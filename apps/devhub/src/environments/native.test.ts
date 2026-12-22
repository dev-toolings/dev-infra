import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { Environment, Executor, Recipe } from "@devhub/contracts";
import { emptyResources } from "./docker";
import { featureLock } from "./lock";
import { ipv4Addresses, MissionNative } from "./native";
import { parseRecipe } from "./recipe";
import { routeOrigin } from "./service-origins";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const restore of cleanup.splice(0).reverse()) restore(); });

function fixture(ports = [14001, 14001, 14002, 14003]) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "devhub-mission-native-")));
  cleanup.push(() => rmSync(root, { force: true, recursive: true }));
  const stateDir = join(root, "state"), userRuntime = join(root, "user-runtime");
  mkdirSync(userRuntime, { mode: 0o700 });
  const oldRuntime = process.env.XDG_RUNTIME_DIR, oldBus = process.env.DBUS_SESSION_BUS_ADDRESS;
  process.env.XDG_RUNTIME_DIR = userRuntime;
  delete process.env.DBUS_SESSION_BUS_ADDRESS;
  cleanup.push(() => {
    if (oldRuntime === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = oldRuntime;
    if (oldBus === undefined) delete process.env.DBUS_SESSION_BUS_ADDRESS; else process.env.DBUS_SESSION_BUS_ADDRESS = oldBus;
  });
  const units = new Map<string, { path: string; active: boolean }>();
  const calls: string[][] = [], probes: unknown[][] = [];
  const bridge = {
    Name: "bridge", Driver: "bridge", Scope: "local", Options: { "com.docker.network.bridge.name": "docker0" },
    IPAM: { Config: [{ Gateway: "172.20.0.1" }] },
  };
  const run: Executor = async (argv) => {
    calls.push(argv);
    const success = (stdout = "") => ({ code: 0, stdout, stderr: "" });
    if (argv[0] === "docker") return success(JSON.stringify(bridge));
    const [, , action, name] = argv;
    if (argv[0] !== "systemctl" || argv[1] !== "--user") throw new Error("Unexpected native fixture command");
    const unit = units.get(name!);
    if (action === "show" && argv.includes("--property=ActiveState,SubState")) return success(`ActiveState=${unit?.active ? "active" : "inactive"}\n`);
    if (action === "show") return success(`LoadState=${unit ? "loaded" : "not-found"}\nFragmentPath=${unit?.path ?? ""}\nDropInPaths=\n`);
    if (action === "link") {
      const path = argv.at(-1)!;
      units.set(basename(path), { path, active: false });
    } else if (action === "start" || action === "stop") {
      if (!unit) throw new Error("Attempt to control an unknown fixture unit");
      unit.active = action === "start";
    } else if (action === "disable") {
      const removed = units.get(argv.at(-1)!);
      if (!removed || removed.active) throw new Error("Attempt to unlink a fixture unit before stopping it");
      units.delete(argv.at(-1)!);
    } else if (action !== "daemon-reload") throw new Error("Unexpected fixture systemd action");
    return success();
  };
  const native = new MissionNative({ run, stateDir, platform: "linux", allocatePort: async () => ports.shift() ?? 0,
    interfaceAddresses: (name) => name === "docker0" ? ["172.20.0.1"] : [],
    probe: async (...args) => { probes.push(args); return true; } });
  const recipe = parseRecipe({
    version: 1, repositories: { app: { path: root, ref: "main" } },
    compose: { repository: "app", files: [{ repository: "app", path: "compose.yml" }], services: ["api"] },
    resources: { cpus: 0.5, memoryMiB: 384, pids: 120 },
    routes: [{ path: "/", port: 8080, service: "api", host: "api" }, { path: "/", port: 3000, service: "web", host: "web" }],
    native: [{ service: "web", repository: "app", cwd: "web", healthPath: "/health", portVariable: "WEB_PORT",
      argv: ["./serve", "--strictPort", "--host={devhub.bind}", "--port", "{devhub.port}"] }],
    origins: { web: { API_URL: "api" } },
  });
  function environment(digit: string): Environment {
    const path = join(root, `checkout-${digit}`);
    mkdirSync(join(path, "web"), { recursive: true });
    writeFileSync(join(path, "web", "serve"), "#!/bin/false\n", { mode: 0o700 });
    const id = `ef-${digit.repeat(32)}`;
    return { id, project: "fixture", feature: "feature", slug: "feature", host: "localhost", composeProject: id,
      provider: "docker-compose", desired: "running", observed: "starting", createdAt: "2026-01-01", activeAt: "2026-01-01",
      idleMinutes: 10, resources: emptyResources(), bootstrap: {}, repos: [{ name: "app", path, source: root, ref: "main",
        sha: "a".repeat(40), branch: "main", attach: false, prepared: true }] };
  }
  return { root, stateDir, native, environment, recipe, calls, units, probes, bridge };
}

test("reserves different loopback ports across overlapping allocations and holds stopped reservations", async () => {
  const f = fixture();
  const a = f.environment("1"), b = f.environment("2"), c = f.environment("3");
  const saved: Environment[] = [];
  const reserve = (env: Environment) => featureLock(join(f.root, "locks"), "native-ports", async () => {
    await f.native.reserve(env, f.recipe, saved);
    saved.push(env);
  }, 5);
  await Promise.all([reserve(a), reserve(b)]);
  expect(new Set([a.nativePorts?.web, b.nativePorts?.web])).toEqual(new Set([14001, 14002]));
  expect(a.nativeBinds).toEqual({ web: "127.0.0.1" });
  expect(b.nativeBinds).toEqual({ web: "127.0.0.1" });
  a.observed = "stopped";
  await reserve(c);
  expect(c.nativePorts).toEqual({ web: 14003 });
  expect(f.calls).toEqual([]);
});

test("injects the reserved bind, port, and mission API origin into a limited checkout service", async () => {
  const f = fixture();
  const env = f.environment("1");
  await f.native.reserve(env, f.recipe, []);
  await f.native.start(env, f.recipe);
  const [unit] = f.units.values();
  const source = readFileSync(unit!.path, "utf8");
  expect(source).toContain(`WorkingDirectory=${join(env.repos[0]!.path, "web")}\n`);
  expect(source).toContain('"DEVHUB_NATIVE_BIND=127.0.0.1" "WEB_PORT=14001"');
  expect(source).toContain(`"API_URL=${routeOrigin(env, f.recipe, "api")}"`);
  expect(source).toContain('"--strictPort" "--host=127.0.0.1" "--port" "14001"');
  expect(source).toContain("KillMode=control-group");
  expect(source).toContain("MemoryMax=384M\nTasksMax=120\nCPUQuota=50%");
  expect(await f.native.ready(env, f.recipe)).toBe(true);
  expect(f.probes).toEqual([["127.0.0.1", 14001, "/health"]]);
  await f.native.stop(env, f.recipe);
  expect(await f.native.ready(env, f.recipe)).toBe(false);
  expect(f.probes).toHaveLength(1);
});

test("requires a declared callback and a reachable private Docker bridge", async () => {
  const f = fixture([14001, 14002]);
  const env = f.environment("1");
  const recipe: Recipe = { ...f.recipe, isolation: "dedicated", hostAccess: ["api"],
    origins: { ...f.recipe.origins, api: { FRONT_URL: "web" } } };
  await expect(f.native.reserve(env, recipe, [])).rejects.toThrow("Native callback client api requires an internet exception");
  expect(env.nativePorts).toBeUndefined();
  expect(f.calls).toEqual([]);
  recipe.internet = ["api"];
  f.bridge.IPAM.Config[0]!.Gateway = "192.168.10.1";
  await expect(f.native.reserve(env, recipe, [])).rejects.toMatchObject({ code: "native_callback_unavailable" });
  f.bridge.IPAM.Config[0]!.Gateway = "172.20.0.1";
  await f.native.reserve(env, recipe, []);
  expect(env.nativeBinds).toEqual({ web: "172.20.0.1" });
  expect(f.calls[0]).toContain("--host=unix:///var/run/docker.sock");
  await f.native.start(env, recipe);
  const [unit] = f.units.values();
  expect(readFileSync(unit!.path, "utf8")).toContain('"--host=172.20.0.1"');
  expect(await f.native.ready(env, recipe)).toBe(true);
  expect(f.probes).toEqual([["172.20.0.1", 14001, "/health"]]);
});

test("targets each mission only, supports restart, and destroys after a checkout disappears", async () => {
  const f = fixture();
  const a = f.environment("1"), b = f.environment("2");
  await f.native.reserve(a, f.recipe, []);
  await f.native.reserve(b, f.recipe, [a]);
  await f.native.start(a, f.recipe);
  await f.native.start(b, f.recipe);
  const [first, second] = f.units.keys();
  expect(first).not.toBe(second);
  await f.native.stop(a, f.recipe);
  expect(f.units.get(first!)?.active).toBe(false);
  expect(f.units.get(second!)?.active).toBe(true);
  await f.native.start(a, f.recipe);
  const path = f.units.get(first!)!.path;
  expect(f.units.get(first!)?.active).toBe(true);
  rmSync(a.repos[0]!.path, { recursive: true });
  await f.native.destroy(a, f.recipe);
  await f.native.destroy(a, f.recipe);
  expect(f.units.get(first!)).toBeUndefined();
  expect(f.units.get(second!)?.active).toBe(true);
  expect(existsSync(path)).toBe(false);
});

test("refuses a checkout-escaping executable or a unit claimed by another owner", async () => {
  const f = fixture();
  const env = f.environment("1");
  const exe = join(env.repos[0]!.path, "web", "serve");
  rmSync(exe);
  symlinkSync("/usr/bin/env", exe);
  await f.native.reserve(env, f.recipe, []);
  await expect(f.native.start(env, f.recipe)).rejects.toMatchObject({ code: "runtime_executable" });
  expect(f.calls).toEqual([]);
  rmSync(exe);
  writeFileSync(exe, "#!/bin/false\n", { mode: 0o700 });
  await f.native.start(env, f.recipe);
  const [unit] = f.units.values();
  unit!.path = join(f.root, "foreign.service");
  await expect(f.native.destroy(env, f.recipe)).rejects.toMatchObject({ code: "runtime_ownership" });
  expect(f.calls.some((argv) => argv[2] === "stop" || argv[2] === "disable")).toBe(false);
  expect(unit!.active).toBe(true);
});

test("finds the bridge gateway of a docker0 link without carrier, which Bun leaves out of networkInterfaces", () => {
  const output = "4: docker0    inet 172.17.0.1/16 brd 172.17.255.255 scope global docker0\\       valid_lft forever preferred_lft forever\n";
  expect(ipv4Addresses(output)).toEqual(["172.17.0.1"]);
  expect(ipv4Addresses("")).toEqual([]);
});

test("a native service receives an origin path after the mission route URL", async () => {
  const f = fixture();
  const env = f.environment("1");
  const recipe: Recipe = { ...f.recipe, origins: { web: { API_URL: "api/api/v1" } } };
  await f.native.reserve(env, recipe, []);
  await f.native.start(env, recipe);
  const [unit] = f.units.values();
  expect(readFileSync(unit!.path, "utf8")).toContain(`"API_URL=${routeOrigin(env, recipe, "api")}/api/v1"`);
});
