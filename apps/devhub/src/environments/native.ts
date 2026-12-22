import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, lstatSync, readFileSync, realpathSync, statSync, unlinkSync } from "node:fs";
import { createServer, Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { DevHubError, type Component, type Environment, type Executor, type NativeService, type Project, type Recipe } from "@devhub/contracts";
import { Runtime } from "../runtime";
import { assertNativeSupported } from "../platform";
import { hostExecutor } from "./docker";
import { inside, recipeError } from "./recipe";
import { originTarget, originUrl, privateAddress } from "./service-origins";

const LOOPBACK = "127.0.0.1";
const BIND_VARIABLE = "DEVHUB_NATIVE_BIND";
const ENV = "/usr/bin/env";
const TOOL_LIMITS = { timeoutMs: 15_000, maxOutputBytes: 64 * 1024 };
const PROBE_TIMEOUT = 3_000;
const FEATURE_ID = /^ef-[a-f0-9]{32}$/;
const ABSENT_UNIT = "LoadState=not-found";
const hash = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 20);
const validPort = (port: unknown): port is number => typeof port === "number" && Number.isInteger(port) && port > 1023 && port <= 65535;
/** Reads the IPv4 addresses of `ip -4 -o addr show` output. */
export const ipv4Addresses = (output: string): string[] => [...output.matchAll(/\binet (\d{1,3}(?:\.\d{1,3}){3})\//g)].map((match) => match[1]!);
const interfaceAddresses = (name: string) => {
  const listed = (networkInterfaces()[name] ?? []).filter(({ family }) => family === "IPv4").map(({ address }) => address);
  if (listed.length) return listed;
  // A bridge without an attached container has no carrier, and Bun then leaves it out of networkInterfaces().
  const result = spawnSync("ip", ["-4", "-o", "addr", "show", "dev", name], { encoding: "utf8", timeout: 5_000 });
  return result.status === 0 ? ipv4Addresses(result.stdout) : [];
};

function canonicalDirectory(path: string): string {
  try {
    if (isAbsolute(path) && realpathSync(path) === path && lstatSync(path).isDirectory()) return path;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  throw new DevHubError("Native service requires a canonical directory", "unsafe_path", 403);
}

function executable(command: string, cwd: string, root: string): string {
  const fail = () => new DevHubError("Native executable must be on PATH or executable inside its checkout", "runtime_executable", 400);
  if (isAbsolute(command)) throw fail();
  if (!command.includes("/")) {
    const found = Bun.which(command);
    if (found && isAbsolute(found) && !found.includes("=")) return found;
    throw fail();
  }
  const path = resolve(cwd, command);
  if (!inside(root, path)) throw fail();
  try {
    const real = realpathSync(path);
    if (!inside(root, real) || real.includes("=") || !statSync(real).isFile()) throw fail();
    accessSync(real, constants.X_OK);
    return real;
  } catch { throw fail(); }
}

function callbackTargets(recipe: Recipe): Set<string> {
  const native = new Set(recipe.native?.map(({ service }) => service));
  const targets = new Set<string>();
  for (const client of recipe.hostAccess ?? []) {
    if (native.has(client)) continue;
    for (const { label } of Object.values(recipe.origins?.[client] ?? {}).map(originTarget)) {
      const services = new Set(recipe.routes.filter((route) => route.host === label).map(({ service }) => service));
      const target = [...services].find((service) => native.has(service));
      if (!target) continue;
      if (services.size > 1) recipeError(`Native callback origin ${label} must name a single service`);
      if (recipe.isolation === "dedicated" && !recipe.internet.includes(client)) {
        recipeError(`Native callback client ${client} requires an internet exception to reach Docker's host bridge`);
      }
      targets.add(target);
    }
  }
  return targets;
}

function allocatePort(host: string): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const socket = createServer();
    socket.once("error", reject);
    socket.listen({ host, port: 0, exclusive: true }, () => {
      const address = socket.address();
      socket.close((error) => {
        if (error || !address || typeof address === "string") reject(error ?? new Error("Missing socket address"));
        else resolvePort(address.port);
      });
    });
  });
}

async function probe(host: string, port: number, healthPath?: string): Promise<boolean> {
  if (healthPath) {
    try {
      const response = await fetch(`http://${host}:${port}${healthPath}`, {
        signal: AbortSignal.timeout(PROBE_TIMEOUT), redirect: "manual", proxy: false,
      });
      await response.body?.cancel();
      return response.ok;
    } catch { return false; }
  }
  return new Promise((resolveReady) => {
    const socket = new Socket();
    const done = (ready: boolean) => { socket.destroy(); resolveReady(ready); };
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.setTimeout(PROBE_TIMEOUT, () => done(false));
    socket.connect({ host, port });
  });
}

type Options = {
  run: Executor;
  stateDir: string;
  platform?: NodeJS.Platform;
  allocatePort?: typeof allocatePort;
  interfaceAddresses?: typeof interfaceAddresses;
  probe?: typeof probe;
};

/** Callers hold the environment lock and explicitly authorize the recipe before launching native services. */
export class MissionNative {
  private readonly runtime: Runtime;
  private readonly docker: Executor;
  private readonly port: typeof allocatePort;
  private readonly addresses: typeof interfaceAddresses;
  private readonly probe: typeof probe;

  constructor(private readonly options: Options) {
    this.runtime = new Runtime({ ...options, assertAllowedPath: canonicalDirectory });
    this.docker = hostExecutor(options.run);
    this.port = options.allocatePort ?? allocatePort;
    this.addresses = options.interfaceAddresses ?? interfaceAddresses;
    this.probe = options.probe ?? probe;
  }

  private async bridgeHost(): Promise<string> {
    const fail = () => new DevHubError("Native callbacks require a local Docker bridge with a private IPv4 gateway on its host interface", "native_callback_unavailable", 409);
    const result = await this.docker(["docker", "network", "inspect", "bridge", "--format", "{{json .}}"], TOOL_LIMITS);
    if (result.code !== 0) throw fail();
    try {
      const network = JSON.parse(result.stdout);
      const name = network.Options?.["com.docker.network.bridge.name"];
      const ips = network.IPAM?.Config?.flatMap((entry: { Gateway?: unknown }) => privateAddress(entry.Gateway) ? [entry.Gateway] : []);
      if (network.Name !== "bridge" || network.Driver !== "bridge" || network.Scope !== "local" ||
          typeof name !== "string" || !/^[a-zA-Z0-9._-]{1,15}$/.test(name) ||
          ips?.length !== 1 || !this.addresses(name).includes(ips[0])) throw fail();
      return ips[0];
    } catch { throw fail(); }
  }

  /** The caller holds the shared allocation lock until this reservation is persisted. */
  async reserve(env: Environment, recipe: Recipe, existing: Environment[]): Promise<void> {
    if (!recipe.native?.length) return;
    assertNativeSupported(this.options.platform);
    if (recipe.isolation === "hardened") recipeError("Hardened isolation forbids native services");
    const callbacks = callbackTargets(recipe);
    const bridge = callbacks.size ? await this.bridgeHost() : LOOPBACK;
    const ports: Array<[string, number]> = [];
    const binds: Array<[string, string]> = [];
    const used = new Set(existing.filter((record) => record.id !== env.id && record.observed !== "destroyed")
      .flatMap((record) => [...Object.values(record.nativePorts ?? {}), record.preview?.port]));
    for (const { service } of recipe.native) {
      const bind = callbacks.has(service) ? bridge : LOOPBACK;
      let port = env.nativePorts?.[service];
      if (port !== undefined && (!validPort(port) || used.has(port) || env.nativeBinds?.[service] !== bind)) {
        throw new DevHubError("Stored native bind or port conflicts with the mission reservation", "native_port_conflict", 409);
      }
      if (port === undefined) {
        try {
          for (let attempt = 0; attempt < 64; attempt++) {
            const candidate = await this.port(bind);
            if (validPort(candidate) && !used.has(candidate)) { port = candidate; break; }
          }
        } catch { /* Report only the bounded allocation failure. */ }
        if (port === undefined) throw new DevHubError("Could not reserve a native TCP port", "native_port_unavailable", 409);
      }
      used.add(port);
      ports.push([service, port]);
      binds.push([service, bind]);
    }
    env.nativePorts = Object.fromEntries(ports);
    env.nativeBinds = Object.fromEntries(binds);
  }

  private binding(env: Environment, name: string) {
    const host = env.nativeBinds?.[name], port = env.nativePorts?.[name];
    if ((host !== LOOPBACK && !privateAddress(host)) || !validPort(port)) {
      throw new DevHubError("Native service requires a valid reserved address and port", "native_port_unavailable", 409);
    }
    return { host, port };
  }

  private target(env: Environment, item: NativeService, root: string, cwd = root) {
    if (!FEATURE_ID.test(env.id)) throw new DevHubError("Invalid native mission identity", "invalid_id", 400);
    const component: Component = { id: `n-${hash(item.service)}`, name: `DevHub mission ${env.feature} / ${item.service}`, kind: "native", cwd, argv: [ENV], dependsOn: [] };
    const project: Project = { id: `mission-${env.id}`, name: env.feature, root, components: [component], createdAt: env.createdAt };
    return { project, component };
  }

  private configuredTarget(env: Environment, recipe: Recipe, item: NativeService) {
    const repo = env.repos.find(({ name, prepared, removed }) => name === item.repository && prepared && !removed);
    if (!repo) throw new DevHubError("Native service requires a prepared mission checkout", "unsafe_path", 403);
    const root = canonicalDirectory(repo.path);
    const cwd = canonicalDirectory(resolve(root, item.cwd ?? "."));
    if (!inside(root, cwd)) throw new DevHubError("Native working directory must stay in the mission checkout", "unsafe_path", 403);
    const { host, port } = this.binding(env, item.service);
    const { project, component } = this.target(env, item, root, cwd);
    const variable = item.portVariable ?? "PORT";
    const origins = recipe.origins?.[item.service] ?? {};
    if (variable === BIND_VARIABLE || Object.hasOwn(origins, variable) || Object.hasOwn(origins, BIND_VARIABLE)) {
      recipeError("Native origin, bind and port variables must use distinct names");
    }
    const substitutions = Object.entries(origins).map(([name, value]) => `${name}=${originUrl(env, recipe, value)}`);
    const [command, ...args] = item.argv;
    component.argv = [ENV, "--", `${BIND_VARIABLE}=${host}`, `${variable}=${port}`, ...substitutions, executable(command!, cwd, root),
      ...args.map((arg) => arg.replaceAll("{devhub.bind}", host).replaceAll("{devhub.port}", String(port)))];
    component.limits = { cpuPercent: Math.min(recipe.resources.cpus * 100, 100), memoryMb: recipe.resources.memoryMiB, tasks: recipe.resources.pids ?? 512 };
    return { project, component };
  }

  async start(env: Environment, recipe: Recipe): Promise<void> {
    if (!recipe.native?.length) return;
    if (recipe.isolation === "hardened") recipeError("Hardened isolation forbids native services");
    const callbacks = callbackTargets(recipe);
    const bridge = callbacks.size ? await this.bridgeHost() : LOOPBACK;
    const targets = recipe.native.map((item) => {
      const { host } = this.binding(env, item.service);
      if (host !== (callbacks.has(item.service) ? bridge : LOOPBACK)) {
        throw new DevHubError("Native callback bridge changed after allocation. Create a new mission to reserve its current address.", "native_callback_unavailable", 409);
      }
      return this.configuredTarget(env, recipe, item);
    });
    for (const { project, component } of targets) await this.runtime.start(project, component);
  }

  async ready(env: Environment, recipe: Recipe): Promise<boolean> {
    const states = await Promise.all((recipe.native ?? []).map(async (item) => {
      const { project, component } = this.configuredTarget(env, recipe, item);
      const { host, port } = this.binding(env, item.service);
      return (await this.runtime.check(project, component)).ready && await this.probe(host, port, item.healthPath);
    }));
    return states.every(Boolean);
  }

  private async retire(env: Environment, item: NativeService, destroy: boolean): Promise<void> {
    // Runtime.stop only needs the owner identity. It can stop a unit after its checkout disappears.
    const { project, component } = this.target(env, item, process.env.XDG_RUNTIME_DIR ?? "");
    const unit = `devhub-${hash(`${project.id}\0${component.id}`)}.service`;
    const path = resolve(this.options.stateDir, "units", unit);
    const marker = `# DevHub-Owner=${project.id}/${component.id}\n`;
    try {
      if (!lstatSync(path).isFile() || realpathSync(path) !== path || !readFileSync(path, "utf8").startsWith(marker)) {
        throw new DevHubError("Refusing to retire an unowned native mission unit", "runtime_ownership", 403);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    let linked = true;
    try { await this.runtime.stop(project, component); }
    catch (error) {
      if (!(error instanceof DevHubError) || error.code !== "runtime_ownership") throw error;
      // This call follows Runtime.stop's local bus validation. A missing runtime link can follow a reboot.
      const state = await this.options.run(["systemctl", "--user", "show", unit, "--property=LoadState,FragmentPath,DropInPaths"], TOOL_LIMITS);
      const properties = new Set(state.stdout.trim().split("\n"));
      if (!properties.has(ABSENT_UNIT) || !properties.has("FragmentPath=") ||
          (!properties.has("DropInPaths=") && !properties.has("DropInPaths=[]"))) throw error;
      linked = false;
    }
    if (destroy) {
      if (linked) {
        const result = await this.options.run(["systemctl", "--user", "disable", "--runtime", unit], TOOL_LIMITS);
        if (result.code !== 0) throw new DevHubError("Could not unlink the native mission unit", "runtime_stop", 502);
      }
      unlinkSync(path);
    }
  }

  private async retireAll(env: Environment, recipe: Recipe, destroy: boolean): Promise<void> {
    const results = await Promise.allSettled((recipe.native ?? []).map((item) => this.retire(env, item, destroy)));
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }

  stop(env: Environment, recipe: Recipe): Promise<void> { return this.retireAll(env, recipe, false); }
  destroy(env: Environment, recipe: Recipe): Promise<void> { return this.retireAll(env, recipe, true); }
}
