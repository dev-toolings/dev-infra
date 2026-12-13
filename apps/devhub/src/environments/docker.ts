import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isIPv4 } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { DevHubError, type ExecOptions, type Executor, type ExecResult } from "@devhub/contracts";
import { LOCAL_DOCKER_HOST } from "../runtime/executor";
import type { Environment, EnvironmentResources, Preview, Recipe } from "@devhub/contracts";
import { renderRoutedSite, renderSites } from "../proxy";
import { featureProxyPort, previewHost, routeHostname, routeOrigin } from "./service-origins";

export { featureProxyPort, previewHost } from "./service-origins";

export const featureLabel = "com.devhub.feature";
export const gateway = "devhub-preview";
const projectLabel = "com.docker.compose.project";
const localDockerHost = LOCAL_DOCKER_HOST;
const owner = '{{index .Labels "' + featureLabel + '"}}';
const project = '{{index .Labels "' + projectLabel + '"}}';
const containerFormat = '{{.Id}}\t{{.Name}}\t{{index .Config.Labels "com.docker.compose.service"}}\t{{.State.Status}}\t{{with index .State "Health"}}{{.Status}}{{end}}\t{{.Image}}\t{{index .Config.Labels "' + featureLabel + '"}}\t{{index .Config.Labels "' + projectLabel + '"}}';
const inspectedResources = new WeakMap<EnvironmentResources, { network: Set<string>; volume: Set<string> }>();
const featureRemoval = Symbol("featureRemoval");
type FeatureExecOptions = ExecOptions & { [featureRemoval]?: EnvironmentResources };

export function allowsVerifiedFeatureRemoval(kind: "network" | "volume", targets: string[], options?: FeatureExecOptions): boolean {
  const resources = options?.[featureRemoval];
  const verified = resources && inspectedResources.get(resources)?.[kind];
  return !!verified && targets.length > 0 && targets.every((target) => verified.has(target));
}

const lines = (value: string) => value.split(/\r?\n/).filter(Boolean);
export const emptyResources = (): EnvironmentResources => ({ containers: [], volumes: [], networks: [], images: [] });

const loopback = "127.0.0.1" as const;
const privateSubnet = /^(?:10\.|172\.(?:1[6-9]|2[0-9]|3[01])\.|192\.168\.)/;
const nativeServices = (recipe?: Recipe) => new Set(recipe?.native?.map(({ service }) => service));

function nativeEndpoint(env: Environment, service: string): { host: string; port: number } {
  const host = env.nativeBinds?.[service] ?? loopback;
  const port = env.nativePorts?.[service];
  if (!isIPv4(host) || (host !== loopback && !privateSubnet.test(host)) || port === undefined || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new DevHubError(`Native service ${service} has no verified preview address`, "preview_port", 409);
  }
  return { host, port };
}

/** Docker operations execute against the local Ubuntu Engine, even when the caller has another context selected. */
export function hostExecutor(run: Executor): Executor {
  return (argv, options) => argv[0] === "docker"
    ? run(["docker", "--config", join(homedir(), ".docker"), "--host=" + localDockerHost, ...argv.slice(1)], { ...options, environment: "isolated" })
    : run(argv, options);
}

export class FeatureDocker {
  constructor(private readonly run: Executor, private readonly infraDir: string) {}

  private async docker(args: string[], code: string, message: string, timeoutMs = 30_000, removal?: EnvironmentResources): Promise<string> {
    const options: FeatureExecOptions = { timeoutMs, maxOutputBytes: 2_097_152, [featureRemoval]: removal };
    const result = await this.run(["docker", ...args], options);
    if (result.code !== 0) throw new DevHubError(message, code, 409);
    return result.stdout;
  }

  compose(env: Environment, directory: string, args: string[], timeoutMs = 120_000): Promise<ExecResult> {
    return this.run(["docker", "compose", "--ansi", "never", "-p", env.composeProject, "--project-directory", directory,
      "--env-file", "/dev/null", "-f", join(directory, "compose.json"), ...args], { timeoutMs, maxOutputBytes: 2_097_152 });
  }

  async inspect(env: Environment): Promise<EnvironmentResources> {
    const expected = env.configuration;
    const projectFilter = "label=" + projectLabel + "=" + env.composeProject;
    const featureFilter = "label=" + featureLabel + "=" + env.id;
    const ids = lines(await this.docker(["ps", "-aq", "--filter", projectFilter], "docker_info", "Could not list feature containers"));
    const result = emptyResources();
    if (ids.length) {
      const output = await this.docker(["container", "inspect", "--format", containerFormat, ...ids], "docker_info", "Could not inspect feature containers");
      for (const line of lines(output)) {
        const [id, name, service, state, health, imageId, ownedBy, composeProject] = line.split("\t");
        if (!id || !name || !service || !state || !imageId || ownedBy !== env.id || composeProject !== env.composeProject || !expected?.services.includes(service)) {
          throw new DevHubError("A container in this Compose project could not be verified as owned by the feature", "ownership_conflict", 409);
        }
        result.containers.push({ id, name: name.replace(/^\//, ""), service, state, ...(health ? { health } : {}), imageId });
      }
    }
    const volumeNames = new Set(lines(await this.docker(["volume", "ls", "--format", "{{.Name}}"], "docker_info", "Could not list Docker volumes")));
    for (const name of expected?.volumes ?? []) {
      if (!volumeNames.has(name)) continue;
      const labels = (await this.docker(["volume", "inspect", "--format", owner + "\t" + project, name], "docker_info", "Could not inspect feature volume")).trim();
      if (labels !== env.id + "\t" + env.composeProject) throw new DevHubError(`Volume ${name} does not belong to this feature`, "ownership_conflict", 409);
      result.volumes.push({ name });
    }
    const networks = new Set(lines(await this.docker(["network", "ls", "--format", "{{.Name}}"], "docker_info", "Could not list Docker networks")));
    for (const name of expected?.networks ?? []) {
      if (!networks.has(name)) continue;
      const [id, ownedBy, composeProject] = (await this.docker(["network", "inspect", "--format", "{{.Id}}\t" + owner + "\t" + project, name], "docker_info", "Could not inspect feature network")).trim().split("\t");
      if (!id || ownedBy !== env.id || composeProject !== env.composeProject) throw new DevHubError(`Network ${name} does not belong to this feature`, "ownership_conflict", 409);
      result.networks.push({ id, name });
    }
    const labeledNetworks = lines(await this.docker(["network", "ls", "--filter", featureFilter, "--format", "{{.Name}}"], "docker_info", "Could not list owned networks"));
    const labeledVolumes = lines(await this.docker(["volume", "ls", "--filter", featureFilter, "--format", "{{.Name}}"], "docker_info", "Could not list owned volumes"));
    if (labeledNetworks.some((name) => !result.networks.some((entry) => entry.name === name)) || labeledVolumes.some((name) => !result.volumes.some((entry) => entry.name === name))) {
      throw new DevHubError("Docker reported a labeled resource outside the recorded configuration", "ownership_conflict", 409);
    }
    for (const reference of expected?.images ?? []) {
      const info = await this.run(["docker", "image", "inspect", "--format", '{{.Id}}\t{{index .Config.Labels "' + featureLabel + '"}}', reference], { timeoutMs: 10_000 });
      if (info.code === 0) {
        const [id, ownedBy] = info.stdout.trim().split("\t");
        if (!id || ownedBy !== env.id) throw new DevHubError(`Image ${reference} does not belong to this feature`, "ownership_conflict", 409);
        result.images.push({ reference, id });
      }
    }
    // Keep the verified targets tied to this inspection. Remove networks by ID so an identically named replacement is never selected.
    inspectedResources.set(result, {
      network: new Set(result.networks.filter(({ id, name }) => /^[a-f0-9]{64}$/.test(id) && /^devhub-(?:net|ingress|publish|egress)-[a-f0-9]{20}$/.test(name)).map(({ id }) => id)),
      volume: new Set(result.volumes.filter(({ name }) => /^devhub-vol-[a-f0-9]{24}$/.test(name)).map(({ name }) => name)),
    });
    return result;
  }

  async ensureImages(env: Environment, directory: string, build: boolean): Promise<void> {
    const config = env.configuration!;
    // Inspect the private model for image-declared volumes to disallow untracked anonymous data.
    const model = JSON.parse(readFileSync(join(directory, "compose.json"), "utf8")) as {
      services: Record<string, { volumes?: { target: string }[]; tmpfs?: string[] }>;
    };
    for (const image of new Set(Object.values(config.serviceImages))) {
      if (config.images.includes(image)) continue;
      const inspect = await this.run(["docker", "image", "inspect", "--format", "{{.Id}}", image], { timeoutMs: 10_000 });
      if (inspect.code !== 0) await this.docker(["pull", image], "image_pull", `Could not pull image ${image}`, 600_000);
    }
    if (config.images.length && (build || env.resources.images.length !== config.images.length)) {
      const result = await this.compose(env, directory, ["build"], 600_000);
      if (result.code !== 0) throw new DevHubError("Feature image build failed", "build_failed", 409);
    }
    for (const [service, reference] of Object.entries(config.serviceImages)) {
      const targets = JSON.parse(await this.docker(["image", "inspect", "--format", "{{json .Config.Volumes}}", reference],
        "image_inspect", `Could not inspect image volumes for service ${service}`)) as Record<string, unknown> | null;
      const definition = model.services[service]!;
      const mounts = new Set([...(definition.volumes ?? []).map((item) => item.target), ...(definition.tmpfs ?? []).map((item) => item.split(":")[0])]);
      if (Object.keys(targets ?? {}).some((target) => !mounts.has(target))) {
        throw new DevHubError(`Service ${service} uses an image with anonymous data volumes. Declare a named volume, a feature bind, or a tmpfs for each image volume.`, "anonymous_volume", 409);
      }
    }
  }

  async stop(resources: EnvironmentResources): Promise<void> {
    const ids = resources.containers.filter(({ state }) => state === "running" || state === "restarting").map(({ id }) => id);
    if (ids.length) await this.docker(["stop", "--time", "10", ...ids], "docker_stop", "Could not stop verified feature containers", 120_000);
  }

  async remove(resources: EnvironmentResources, purgeData: boolean): Promise<void> {
    if (resources.containers.length) await this.docker(["rm", ...resources.containers.map(({ id }) => id)], "docker_remove", "Could not remove verified feature containers", 120_000);
    if (resources.networks.length) await this.docker(["network", "rm", ...resources.networks.map(({ id }) => id)], "docker_remove", "Could not remove verified feature networks", 60_000, resources);
    if (purgeData && resources.volumes.length) await this.docker(["volume", "rm", ...resources.volumes.map(({ name }) => name)], "docker_remove", "Could not purge verified feature volumes", 60_000, resources);
  }

  async endpoint(env: Environment, recipe?: Recipe): Promise<Preview | undefined> {
    const proxy = env.resources.containers.find((container) => container.service === gateway && container.state === "running");
    if (!proxy) {
      const routes = recipe?.routes ?? [];
      const primary = routes.find(({ host }) => recipe?.previewDomain ? !host : !!host) ?? routes[0];
      const native = nativeServices(recipe);
      if (!primary || routes.some(({ service }) => !native.has(service))) return undefined;
      const { host, port } = nativeEndpoint(env, primary.service);
      if (host !== loopback && !primary.host && !recipe?.previewDomain) throw new DevHubError("A native preview on the Docker bridge needs a proxy alias for its loopback tunnel", "proxy_unavailable", 409);
      return { url: `http://${host}:${port}`, port, tunnel: { remoteHost: loopback, remotePort: host === loopback ? port : featureProxyPort() } };
    }
    const output = await this.docker(["port", proxy.id, "8080/tcp"], "preview_port", "Could not inspect the assigned preview port");
    const match = /^127\.0\.0\.1:(\d+)\s*$/.exec(output);
    const port = Number(match?.[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new DevHubError("The preview did not receive a single loopback publication", "preview_port", 409);
    return { url: `http://127.0.0.1:${port}`, port, tunnel: { remoteHost: "127.0.0.1", remotePort: port } };
  }

  async health(recipe: Recipe, preview?: Preview, env?: Environment): Promise<boolean> {
    const native = nativeServices(recipe);
    const routes = recipe.routes.filter(({ service }) => !native.has(service));
    if (!routes.length) return true;
    if (!preview) return false;
    const origin = `http://${preview.tunnel.remoteHost}:${preview.tunnel.remotePort}`;
    const results = await Promise.all(routes.map(async (route) => {
      if (route.host && !env) return false;
      try {
        const headers = route.host && env ? { Host: routeHostname(env, recipe, route.host) } : undefined;
        const response = await fetch(origin + (route.healthPath ?? route.path), { headers, signal: AbortSignal.timeout(3000), redirect: "manual" });
        await response.body?.cancel();
        return response.ok;
      } catch { return false; }
    }));
    return results.every(Boolean);
  }

  async syncDomain(env: Environment, recipe: Recipe, directory: string, preview?: Preview): Promise<string | undefined> {
    const labels = [...new Set(recipe.routes.flatMap(({ host }) => host ? [host] : []))];
    const unnamed = recipe.routes.filter(({ host }) => !host);
    const legacy = recipe.previewDomain && (unnamed.length || !labels.length) ? previewHost(env, recipe.previewDomain) : undefined;
    if (preview && !legacy && !labels.length) return undefined;
    const file = join(this.infraDir, "data", "caddy", "sites", env.id + ".caddy");
    const pending = join(directory, "proxy-reload-pending");
    if (!preview && !existsSync(file) && !existsSync(pending)) return undefined;
    const mounts = await this.run(["docker", "inspect", "--format", '{{.State.Status}}\t{{range .Mounts}}{{if eq .Destination "/etc/caddy"}}{{.Source}}{{end}}{{end}}', "infra-caddy"], { timeoutMs: 5000 });
    const expected = "running\t" + join(this.infraDir, "data", "caddy");
    // The .localhost alias of a DevHub project feature is optional, like the project's own: Caddy reads it when the proxy starts.
    const running = mounts.code === 0 && mounts.stdout.trim() === expected;
    if (preview && !recipe.generated && !running) throw new DevHubError("Start the DevHub proxy profile on this Ubuntu host before enabling domain aliases", "proxy_unavailable", 409);
    let url: string | undefined;
    let urls: Record<string, string> | undefined;
    let changed = true;
    if (preview) {
      const port = featureProxyPort();
      const native = nativeServices(recipe);
      const upstream = `${loopback}:${preview.port}`;
      const site = (host: string, routes: Recipe["routes"]) => {
        if (routes.every(({ service }) => !native.has(service))) return renderSites([{ host, upstream }]);
        return renderRoutedSite(host, routes.map(({ path, service }) => {
          if (!native.has(service)) return { path, upstream };
          const target = nativeEndpoint(env, service);
          return { path, upstream: `${target.host}:${target.port}` };
        }));
      };
      const sites = labels.map((label) => site(routeHostname(env, recipe, label), recipe.routes.filter(({ host }) => host === label)));
      if (legacy) sites.unshift(site(legacy, unnamed));
      const next = sites.join("\n");
      urls = labels.length ? Object.fromEntries(labels.map((label) => [label, routeOrigin(env, recipe, label)])) : undefined;
      url = legacy ? `http://${legacy}${port === 80 ? "" : `:${port}`}` : Object.values(urls ?? {})[0];
      changed = !existsSync(file) || readFileSync(file, "utf8") !== next || existsSync(pending);
      if (changed) {
        writeFileSync(pending, "", { mode: 0o600 });
        writeFileSync(file + ".tmp", next, { mode: 0o600 });
        renameSync(file + ".tmp", file);
      }
    } else {
      writeFileSync(pending, "", { mode: 0o600 });
      rmSync(file, { force: true });
    }
    if (changed && running) {
      const reload = await this.run(["docker", "exec", "infra-caddy", "caddy", "reload", "--config", "/etc/caddy/Caddyfile"], { timeoutMs: 30_000 });
      if (reload.code !== 0) throw new DevHubError("Caddy rejected the feature route update", "proxy_reload", 409);
    }
    if (changed) rmSync(pending, { force: true });
    if (preview) {
      if (urls) preview.urls = urls;
      else delete preview.urls;
    }
    return url;
  }

  logs(containerId: string, tail: number): Promise<ExecResult> {
    return this.run(["docker", "logs", "--tail", String(tail), "--timestamps", containerId], { timeoutMs: 15_000, maxOutputBytes: 512_000 });
  }

  async containerEnvironment(containerId: string): Promise<string[]> {
    const output = await this.docker(["container", "inspect", "--format", "{{json .Config.Env}}", containerId], "docker_info", "Could not inspect the feature container environment");
    const variables = JSON.parse(output) ?? [];
    if (!Array.isArray(variables) || variables.some((value) => typeof value !== "string")) throw new DevHubError("Docker returned an invalid container environment", "docker_info", 409);
    return variables;
  }

  exec(containerId: string, argv: string[], timeoutMs: number, cwd?: string): Promise<ExecResult> {
    const seconds = Math.ceil(timeoutMs / 1000);
    return this.run(["docker", "exec", ...(cwd ? ["--workdir", cwd] : []), containerId, "timeout", "-k", "5", String(seconds), ...argv],
      { timeoutMs: timeoutMs + 8000, maxOutputBytes: 512_000 });
  }
}
