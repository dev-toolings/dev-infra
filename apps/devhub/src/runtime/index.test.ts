import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DevHubError, type Component, type Executor, type Follower, type Project } from "@devhub/contracts";
import { overrideContent, overrideFile } from "../security/override";
import { Runtime } from "./index";

const dirs: string[] = [];
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "devhub-runtime-")); dirs.push(root);
  const stateDir = join(root, "state"), app = join(root, "app"); mkdirSync(stateDir); mkdirSync(app);
  writeFileSync(join(app, "compose.yml"), "services:\n  web:\n    image: nginx\n");
  const component: Component = { id: "web", name: "Web", kind: "compose", cwd: app, compose: { files: ["compose.yml"], projectName: "sample", profiles: ["local"], services: ["web"] }, dependsOn: [] };
  const project: Project = { id: "sample", name: "Sample", root, components: [component], createdAt: "2026-01-01T00:00:00.000Z" };
  const context = JSON.stringify([{ Endpoints: { docker: { Host: "unix:///var/run/docker.sock" } } }]);
  const ps = JSON.stringify([{ ID: "0123456789abcdef", State: "running", Labels: { "com.docker.compose.project": "sample", "com.docker.compose.service": "web", "com.docker.compose.project.working_dir": app, "com.docker.compose.project.config_files": join(app, "compose.yml") } }]);
  const calls: Array<{ argv: string[]; options?: Parameters<Executor>[1] }> = [];
  const run: Executor = async (argv, options) => {
    calls.push({ argv, options });
    if (argv[1] === "context") return { code: 0, stdout: context, stderr: "" };
    if (argv.includes("ps")) return { code: 0, stdout: ps, stderr: "" };
    if (argv.includes("config")) return { code: 0, stdout: JSON.stringify({ services: { web: {} } }), stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const runtime = new Runtime({ run, stateDir, assertAllowedPath: (path) => path });
  return { root, app, project, component, calls, runtime, run };
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("Runtime Compose adapter", () => {
  test("starts selected services with the fixed bounded argv sequence", async () => {
    const f = fixture(); await f.runtime.start(f.project, f.component);
    const base = ["docker", "compose", "-p", "sample", `--project-directory=${f.app}`, `--file=${join(f.app, "compose.yml")}`, "--profile=local"];
    expect(f.calls.map((call) => call.argv)).toEqual([
      ["docker", "context", "inspect", "--format", "json"],
      [...base, "ps", "-a", "--format", "json"],
      [...base, "config", "--format", "json", "--no-env-resolution", "web"],
      [...base, "up", "-d", "--no-deps", "web"],
    ]);
    expect(f.calls[0]?.options).toEqual({ timeoutMs: 10_000, maxOutputBytes: 4 * 1024 * 1024 });
    expect(f.calls[3]?.options).toEqual({ timeoutMs: 900_000, maxOutputBytes: 8 * 1024 * 1024 });
  });
  test("stops only the explicit selected services", async () => {
    const f = fixture(); await f.runtime.stop(f.project, f.component);
    expect(f.calls.at(-1)?.argv.slice(-2)).toEqual(["stop", "web"]);
    expect(f.calls.at(-1)?.options).toEqual({ timeoutMs: 30_000, maxOutputBytes: 4 * 1024 * 1024 });
  });
  test("reads bounded logs from selected owned containers", async () => {
    const f = fixture();
    f.run = async (argv, options) => {
      if (argv[1] === "context") return { code: 0, stdout: JSON.stringify([{ Endpoints: { docker: { Host: "unix:///var/run/docker.sock" } } }]), stderr: "" };
      if (argv.includes("ps")) return { code: 0, stdout: JSON.stringify([{ ID: "0123456789abcdef", State: "running", Labels: { "com.docker.compose.project": "sample", "com.docker.compose.service": "web", "com.docker.compose.project.working_dir": f.app, "com.docker.compose.project.config_files": join(f.app, "compose.yml") } }]), stderr: "" };
      if (argv[1] === "logs") { expect(argv).toEqual(["docker", "logs", "--timestamps", "--tail", "25", "0123456789abcdef"]); expect(options).toEqual({ timeoutMs: 10_000, maxOutputBytes: 4 * 1024 * 1024 }); return { code: 0, stdout: "2026-01-01T00:00:00Z hello\n", stderr: "" }; }
      return { code: 0, stdout: "", stderr: "" };
    };
    const runtime = new Runtime({ run: f.run, stateDir: join(f.root, "state"), assertAllowedPath: (path) => path });
    const logs = await runtime.logs(f.project, f.component, 25);
    expect(logs).toMatchObject([{ projectId: "sample", componentId: "web", message: "hello" }]);
    expect(logs[0]?.sourceId?.startsWith("2026-01-01T00:00:00Z:")).toBe(true);
  });
  test("from a time, reads the oldest lines since then, and falls back to the tail when the backlog is too large", async () => {
    const f = fixture();
    const reads: string[][] = [];
    let overflow = false, burst = false;
    f.run = async (argv) => {
      if (argv[1] === "context") return { code: 0, stdout: JSON.stringify([{ Endpoints: { docker: { Host: "unix:///var/run/docker.sock" } } }]), stderr: "" };
      if (argv.includes("ps")) return { code: 0, stdout: JSON.stringify([{ ID: "0123456789abcdef", State: "running", Labels: { "com.docker.compose.project": "sample", "com.docker.compose.service": "web", "com.docker.compose.project.working_dir": f.app, "com.docker.compose.project.config_files": join(f.app, "compose.yml") } }]), stderr: "" };
      if (argv[1] === "logs") {
        reads.push(argv);
        if (overflow && argv.includes("--since")) throw new DevHubError("Command output exceeded its limit", "output_limit", 502);
        const lines = burst ? ["2026-01-01T00:00:01Z a", "2026-01-01T00:00:01Z b", "2026-01-01T00:00:01Z c", "2026-01-01T00:00:02Z d"] : ["2026-01-01T00:00:01Z one", "2026-01-01T00:00:02Z two", "2026-01-01T00:00:03Z three"];
        const tail = argv.indexOf("--tail");
        return { code: 0, stdout: `${(tail < 0 ? lines : lines.slice(-Number(argv[tail + 1]))).join("\n")}\n`, stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    const runtime = new Runtime({ run: f.run, stateDir: join(f.root, "state"), assertAllowedPath: (path) => path });
    const since = await runtime.logs(f.project, f.component, 2, "2026-01-01T00:00:01Z");
    expect(reads.at(-1)).toEqual(["docker", "logs", "--timestamps", "--since", "2026-01-01T00:00:01Z", "0123456789abcdef"]);
    expect(since.map((entry) => entry.message)).toEqual(["one", "two"]);
    overflow = true;
    const tail = await runtime.logs(f.project, f.component, 2, "2026-01-01T00:00:01Z");
    expect(reads.at(-1)).toEqual(["docker", "logs", "--timestamps", "--tail", "2", "0123456789abcdef"]);
    expect(tail.map((entry) => entry.message)).toEqual(["two", "three"]);
    await expect(runtime.logs(f.project, f.component, 2, "yesterday")).rejects.toThrow("Invalid log time");
    // More lines at `since` than one read holds: the tail keeps the source moving instead of the same batch forever.
    overflow = false; burst = true;
    const moving = await runtime.logs(f.project, f.component, 2, "2026-01-01T00:00:01Z");
    expect(moving.map((entry) => entry.message)).toEqual(["d"]);
  });
  test("associates owned containers and leaves unmatched containers observed only", async () => {
    const f = fixture();
    const records = [
      { ID: "0123456789abcdef", Names: "/owned", Image: "nginx:latest", State: "running", Labels: { "com.docker.compose.project": "sample", "com.docker.compose.service": "web", "com.docker.compose.project.working_dir": f.app, "com.docker.compose.project.config_files": join(f.app, "compose.yml") } },
      { ID: "abcdef0123456789", Names: "/other", Image: "redis:latest", State: "exited", Labels: {} },
    ];
    const runtime = new Runtime({ run: async (argv) => {
      if (argv[1] === "context") return { code: 0, stdout: JSON.stringify([{ Endpoints: { docker: { Host: "unix:///var/run/docker.sock" } } }]), stderr: "" };
      if (argv[1] === "ps") return { code: 0, stdout: records.map((record) => JSON.stringify(record)).join("\n"), stderr: "" };
      if (argv[1] === "inspect") { expect(argv.slice(2)).toEqual(["0123456789abcdef", "abcdef0123456789"]); return { code: 0, stdout: JSON.stringify([{ Id: "0123456789abcdef", Image: "sha256:" + "a".repeat(64), State: { Status: "running" }, Config: { Image: "nginx:latest" } }, { Id: "abcdef0123456789", Image: "sha256:" + "b".repeat(64), State: { Status: "exited" }, Config: { Image: "redis:latest", Labels: { "com.docker.compose.project": "infra-db", "com.docker.compose.project.working_dir": "/outside/roots" } } }]), stderr: "" }; }
      return { code: 0, stdout: JSON.stringify({ ID: "0123456789abcdef", MemUsage: "2MiB / 1GiB", CPUPerc: "1.2%" }), stderr: "" };
    }, stateDir: join(f.root, "state"), assertAllowedPath: (path) => path });
    const inventory = await runtime.inventory([f.project]);
    expect(inventory[0]).toMatchObject({ id: "0123456789abcdef", projectId: "sample", componentId: "web", memoryBytes: 2 * 1024 * 1024, cpuPercent: 1.2 });
    expect(inventory[0]?.imageId).toBe("sha256:" + "a".repeat(64));
    expect(inventory[1]).toMatchObject({ id: "abcdef0123456789", name: "other", composeProject: "infra-db" });
    expect(inventory[1]?.projectId).toBeUndefined(); expect(inventory[1]?.componentId).toBeUndefined();
  });
  test("does not stop containers whose ownership labels do not match", async () => {
    const f = fixture();
    f.run = async (argv) => {
      if (argv[1] === "context") return { code: 0, stdout: JSON.stringify([{ Endpoints: { docker: { Host: "unix:///var/run/docker.sock" } } }]), stderr: "" };
      if (argv.includes("ps")) return { code: 0, stdout: JSON.stringify([{ ID: "0123456789abcdef", State: "running", Labels: { "com.docker.compose.project": "devhub", "com.docker.compose.service": "web" } }]), stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };
    const runtime = new Runtime({ run: f.run, stateDir: join(f.root, "state"), assertAllowedPath: (path) => path });
    await expect(runtime.stop(f.project, f.component)).rejects.toThrow("unmatched container");
    expect(f.calls.some(({ argv }) => argv.includes("stop"))).toBe(false);
  });
  test("rejects remote Docker contexts before Compose mutation", async () => {
    const f = fixture();
    const runtime = new Runtime({ run: async (argv) => argv[1] === "context" ? { code: 0, stdout: JSON.stringify([{ Endpoints: { docker: { Host: "ssh://remote" } } }]), stderr: "" } : { code: 0, stdout: "", stderr: "" }, stateDir: join(f.root, "state"), assertAllowedPath: (path) => path });
    await expect(runtime.start(f.project, f.component)).rejects.toThrow("local Unix socket");
    expect(f.calls).toHaveLength(0);
  });
  test("rejects forbidden Compose controls before any Executor call", async () => {
    const f = fixture(); writeFileSync(join(f.app, ".env"), "# COMPOSE_FILE is only a comment\nAPP_PORT=8080\nCOMPOSE_REMOVE_ORPHANS=1\n");
    const runtime = new Runtime({ run: async () => { throw new Error("must not run"); }, stateDir: join(f.root, "state"), assertAllowedPath: (path) => path });
    await expect(runtime.start(f.project, f.component)).rejects.toThrow("COMPOSE_REMOVE_ORPHANS");
  });
  test("rejects Compose controls in component env files before any Executor call", async () => {
    const f = fixture(); writeFileSync(join(f.app, "app.env"), "APP_PORT=8080\nCOMPOSE_REMOVE_ORPHANS=1\n");
    const component = { ...f.component, envFiles: ["app.env"] }, project = { ...f.project, components: [component] };
    const runtime = new Runtime({ run: async () => { throw new Error("must not run"); }, stateDir: join(f.root, "state"), assertAllowedPath: (path) => path });
    await expect(runtime.start(project, component)).rejects.toThrow("Compose app.env setting COMPOSE_REMOVE_ORPHANS is not allowed");
    await expect(runtime.stop(project, component)).rejects.toThrow("COMPOSE_REMOVE_ORPHANS");
  });
  test("rejects Compose controls written in the YAML-style dotenv form", async () => {
    const f = fixture(); writeFileSync(join(f.app, ".env"), "COMPOSE_REMOVE_ORPHANS: 1\n");
    const runtime = new Runtime({ run: async () => { throw new Error("must not run"); }, stateDir: join(f.root, "state"), assertAllowedPath: (path) => path });
    await expect(runtime.start(f.project, f.component)).rejects.toThrow("COMPOSE_REMOVE_ORPHANS");
  });
  test("still passes a component env file without Compose controls to Compose", async () => {
    const f = fixture(); writeFileSync(join(f.app, "app.env"), "APP_PORT=8080\nCOMPOSE_PROFILES=local\n");
    const component = { ...f.component, envFiles: ["app.env"] }, project = { ...f.project, components: [component] };
    await f.runtime.start(project, component);
    expect(f.calls.at(-1)?.argv).toContain(`--env-file=${join(f.app, "app.env")}`);
  });
  test("refuses recursive remote includes before making any Docker call", async () => {
    const f = fixture();
    writeFileSync(join(f.app, "compose.yml"), "include:\n  - path: nested.yml\nservices:\n  web:\n    image: nginx\n");
    writeFileSync(join(f.app, "nested.yml"), "include:\n  - https://example.invalid/compose.yml\n");
    await expect(f.runtime.start(f.project, f.component)).rejects.toThrow("Remote or unresolved Compose include");
    expect(f.calls).toHaveLength(0);
  });
});

describe("Runtime Compose readiness", () => {
  // Real `docker compose ps --format json` rows: one JSON object per line, Health "" without a healthcheck.
  const checkReplicas = (replicas: Array<{ State: string; Health: string; labels?: Record<string, string> }>) => {
    const f = fixture();
    const rows = replicas.map((replica, index) => JSON.stringify({ ID: `0123456789abcde${index}`, ...replica, Labels: { ...replica.labels, "com.docker.compose.project": "sample", "com.docker.compose.service": "web", "com.docker.compose.project.working_dir": f.app, "com.docker.compose.project.config_files": join(f.app, "compose.yml") } }));
    const run: Executor = async (argv, options) => argv.includes("ps") ? { code: 0, stdout: rows.join("\n"), stderr: "" } : f.run(argv, options);
    return new Runtime({ run, stateDir: join(f.root, "state"), assertAllowedPath: (path) => path }).check(f.project, f.component);
  };
  test("a container still in its healthcheck start window is not ready yet", async () => {
    expect(await checkReplicas([{ State: "running", Health: "starting" }])).toMatchObject({ state: "starting", ready: false });
  });
  test("a leftover compose run container does not make the service unhealthy", async () => {
    expect(await checkReplicas([{ State: "running", Health: "" }, { State: "exited", Health: "", labels: { "com.docker.compose.oneoff": "True" } }])).toMatchObject({ state: "running", ready: true });
  });
  test("an active compose run container does not count as a running service", async () => {
    expect(await checkReplicas([{ State: "running", Health: "", labels: { "com.docker.compose.oneoff": "True" } }])).toMatchObject({ state: "stopped", ready: false });
  });
  test("a container failing its healthcheck reports unhealthy", async () => {
    expect(await checkReplicas([{ State: "running", Health: "unhealthy" }])).toMatchObject({ state: "unhealthy", ready: false });
  });
  test("a healthy container is ready", async () => {
    expect(await checkReplicas([{ State: "running", Health: "healthy" }])).toMatchObject({ state: "running", ready: true });
  });
  test("a container without a healthcheck stays ready while running", async () => {
    const status = await checkReplicas([{ State: "running", Health: "" }]);
    expect(status).toEqual({ componentId: "web", state: "running", ready: true });
  });
  test("a stopped container stays stopped without a detail", async () => {
    const status = await checkReplicas([{ State: "exited", Health: "" }]);
    expect(status).toEqual({ componentId: "web", state: "stopped", ready: false });
  });
  test("every replica of a selected service must pass", async () => {
    const healthy = { State: "running", Health: "healthy" };
    expect(await checkReplicas([healthy, { State: "running", Health: "starting" }])).toMatchObject({ state: "starting", ready: false });
    expect(await checkReplicas([healthy, { State: "running", Health: "unhealthy" }])).toMatchObject({ state: "unhealthy", ready: false });
    expect(await checkReplicas([healthy, { State: "exited", Health: "" }])).toMatchObject({ state: "unhealthy", ready: false });
    expect(await checkReplicas([{ State: "running", Health: "starting" }, { State: "running", Health: "unhealthy" }])).toMatchObject({ state: "unhealthy", ready: false });
    expect(await checkReplicas([healthy, healthy])).toMatchObject({ state: "running", ready: true });
  });
});

test("generated native unit puts start limits in Unit before Service", async () => {
  const f = fixture();
  const previousRuntime = process.env.XDG_RUNTIME_DIR, previousBus = process.env.DBUS_SESSION_BUS_ADDRESS;
  const userRuntime = join(f.root, "user-runtime"); mkdirSync(userRuntime, { mode: 0o700 }); chmodSync(userRuntime, 0o700);
  process.env.XDG_RUNTIME_DIR = userRuntime; delete process.env.DBUS_SESSION_BUS_ADDRESS;
  try {
    const native: Component = { id: "native", name: "Native", kind: "native", cwd: f.app, argv: ["example"], dependsOn: [] };
    const runtime = new Runtime({ run: async () => ({ code: 0, stdout: "LoadState=not-found\nFragmentPath=\nDropInPaths=\n", stderr: "" }), resolveExecutable: () => "/usr/bin/example", platform: "linux", stateDir: join(f.root, "state"), assertAllowedPath: (path) => path });
    await runtime.start({ ...f.project, components: [native] }, native);
    const unitPath = join(f.root, "state", "units", `devhub-${(await import("node:crypto")).createHash("sha256").update("sample\0native").digest("hex").slice(0, 20)}.service`);
    const unit = readFileSync(unitPath, "utf8");
    expect(unit).toContain("[Unit]\nDescription=Native\nStartLimitIntervalSec=60s\nStartLimitBurst=3\n[Service]\n");
  } finally {
    if (previousRuntime === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = previousRuntime;
    if (previousBus === undefined) delete process.env.DBUS_SESSION_BUS_ADDRESS; else process.env.DBUS_SESSION_BUS_ADDRESS = previousBus;
  }
});

test("native components are refused on macOS without running a command", async () => {
  const f = fixture();
  const native: Component = { id: "native", name: "Native", kind: "native", cwd: f.app, argv: ["example"], dependsOn: [] };
  const project = { ...f.project, components: [native] };
  const runtime = new Runtime({ run: async () => { throw new Error("must not run"); }, stateDir: join(f.root, "state"), assertAllowedPath: (path) => path, platform: "darwin" });
  for (const action of [() => runtime.start(project, native), () => runtime.stop(project, native), () => runtime.check(project, native), () => runtime.logs(project, native)]) {
    await expect(action()).rejects.toMatchObject({ code: "native_unsupported" });
  }
});

test("unit escaping protects quotes, percent, and backslash, and rejects newline values", async () => {
  const f = fixture();
  const previousRuntime = process.env.XDG_RUNTIME_DIR, previousBus = process.env.DBUS_SESSION_BUS_ADDRESS;
  const userRuntime = join(f.root, "user-runtime"); mkdirSync(userRuntime, { mode: 0o700 }); chmodSync(userRuntime, 0o700);
  process.env.XDG_RUNTIME_DIR = userRuntime; delete process.env.DBUS_SESSION_BUS_ADDRESS;
  try {
    const native: Component = { id: "native", name: '100% "app"', kind: "native", cwd: f.app, argv: ["example", "a\\b", 'say "hi"', "100%"], dependsOn: [] };
    const calls: string[][] = [];
    const runtime = new Runtime({ run: async (argv) => { calls.push(argv); return { code: 0, stdout: argv.includes("show") ? "LoadState=not-found\nFragmentPath=\nDropInPaths=\n" : "", stderr: "" }; }, resolveExecutable: () => "/usr/bin/example", platform: "linux", stateDir: join(f.root, "state"), assertAllowedPath: (path) => path });
    await runtime.start({ ...f.project, components: [native] }, native);
    const unitPath = join(f.root, "state", "units", `devhub-${(await import("node:crypto")).createHash("sha256").update("sample\0native").digest("hex").slice(0, 20)}.service`);
    const unit = readFileSync(unitPath, "utf8");
    expect(unit).toContain('Description=100%% "app"');
    expect(unit).toContain('ExecStart="/usr/bin/example" "a\\\\b" "say \\"hi\\"" "100%%"');
    expect(calls.some((argv) => argv[0] === "systemctl" && argv.includes("--user"))).toBe(true);
    const bad: Component = { ...native, argv: ["example", "bad\narg"] };
    const rejecting = new Runtime({ run: async () => ({ code: 0, stdout: "", stderr: "" }), resolveExecutable: () => "/usr/bin/example", platform: "linux", stateDir: join(f.root, "state2"), assertAllowedPath: (path) => path });
    await expect(rejecting.start({ ...f.project, components: [bad] }, bad)).rejects.toThrow("Newlines and NUL");
  } finally {
    if (previousRuntime === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = previousRuntime;
    if (previousBus === undefined) delete process.env.DBUS_SESSION_BUS_ADDRESS; else process.env.DBUS_SESSION_BUS_ADDRESS = previousBus;
  }
});

test("comma-joined Compose labels keep multi-file config paths intact", async () => {
  const f = fixture();
  writeFileSync(join(f.app, "compose.override.yml"), "services:\n  web:\n    environment:\n      A: b\n");
  const component: Component = { ...f.component, compose: { ...f.component.compose!, files: ["compose.yml", "compose.override.yml"] } };
  const files = `${join(f.app, "compose.yml")},${join(f.app, "compose.override.yml")}`;
  const runtime = new Runtime({ run: async (argv) => {
    if (argv[1] === "context") return { code: 0, stdout: JSON.stringify([{ Endpoints: { docker: { Host: "unix:///var/run/docker.sock" } } }]), stderr: "" };
    if (argv.includes("ps")) return { code: 0, stdout: JSON.stringify({ ID: "0123456789abcdef", State: "running", Labels: `com.docker.compose.project=sample,com.docker.compose.project.config_files=${files},com.docker.compose.project.working_dir=${f.app},com.docker.compose.service=web` }), stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  }, stateDir: join(f.root, "state"), assertAllowedPath: (path) => path });
  expect(await runtime.check({ ...f.project, components: [component] }, component)).toMatchObject({ state: "running", ready: true });
});

test("start refuses shared DevHub volumes and the Docker socket, and passes env files to Compose", async () => {
  for (const [model, message] of [
    [{ services: { web: { volumes: [{ type: "volume", source: "pg" }] } }, volumes: { pg: { name: "dev-infra_infra_postgres_data", external: true } } }, "shared DevHub volumes"],
    [{ services: { web: { volumes: [{ type: "bind", source: "/var/run/docker.sock" }] } } }, "Docker socket"],
  ] as const) {
    const f = fixture();
    writeFileSync(join(f.app, "app.env"), "APP_ENV=dev\n");
    const component: Component = { ...f.component, envFiles: ["app.env"] };
    const seen: string[][] = [];
    const runtime = new Runtime({ run: async (argv) => {
      seen.push(argv);
      if (argv[1] === "context") return { code: 0, stdout: JSON.stringify([{ Endpoints: { docker: { Host: "unix:///var/run/docker.sock" } } }]), stderr: "" };
      if (argv.includes("ps")) return { code: 0, stdout: "[]", stderr: "" };
      if (argv.includes("config")) return { code: 0, stdout: JSON.stringify(model), stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    }, stateDir: join(f.root, "state"), assertAllowedPath: (path) => path });
    await expect(runtime.start({ ...f.project, components: [component] }, component)).rejects.toThrow(message);
    expect(seen.some((argv) => argv.includes("up"))).toBe(false);
    expect(seen.find((argv) => argv.includes("config"))).toContain(`--env-file=${join(f.app, "app.env")}`);
  }
});

test("a restart keeps the override its containers were activated with", async () => {
  const f = fixture(), stateDir = join(f.root, "state");
  const scope = { stateDir, projectId: f.project.id, componentId: f.component.id, service: "web" }, image = `sha256:${"a".repeat(64)}`, override = overrideFile(scope, image);
  mkdirSync(dirname(override)); writeFileSync(override, overrideContent("web", image));
  const stale = overrideFile(scope, `sha256:${"b".repeat(64)}`); writeFileSync(stale, overrideContent("web", `sha256:${"b".repeat(64)}`));
  const row = JSON.stringify({ ID: "0123456789abcdef", State: "running", Labels: { "com.docker.compose.project": "sample", "com.docker.compose.service": "web", "com.docker.compose.project.working_dir": f.component.cwd, "com.docker.compose.project.config_files": `${join(f.component.cwd, "compose.yml")},${override}` } });
  const calls: string[][] = [];
  const run: Executor = async (argv, options) => { calls.push(argv); return argv.includes("ps") ? { code: 0, stdout: row, stderr: "" } : f.run(argv, options); };
  await new Runtime({ run, stateDir, assertAllowedPath: (path) => path }).start(f.project, f.component);
  const up = calls.find((argv) => argv.includes("up"))!;
  expect(up).toContain(`--file=${override}`);
  expect(up.join(" ")).not.toContain(stale);
});

test("followContainer reads any local container by exact ID and parses timestamps", async () => {
  const f = fixture(), calls: string[][] = [], lines: unknown[] = [], id = "a".repeat(64);
  const follow: Follower = (argv, onLine) => {
    calls.push(argv);
    onLine("2026-11-03T22:00:00.123456789Z hello world", "stdout");
    onLine("Error response from daemon: gone", "stderr");
    return { stop() {}, done: Promise.resolve(0) };
  };
  const runtime = new Runtime({ run: f.run, follow, stateDir: join(f.root, "state"), assertAllowedPath: (path) => path });
  await runtime.followContainer(id, undefined, (line) => lines.push(line));
  await runtime.followContainer(id, "2026-11-03T22:00:00.123456789Z", () => {});
  expect(calls).toEqual([
    ["docker", "logs", "--follow", "--timestamps", "--tail", "300", id],
    ["docker", "logs", "--follow", "--timestamps", "--since", "2026-11-03T22:00:00.123456789Z", id],
  ]);
  expect(lines[0]).toEqual({ time: "2026-11-03T22:00:00.123456789Z", stream: "stdout", message: "hello world" });
  expect(lines[1]).toMatchObject({ stream: "stderr", message: "Error response from daemon: gone" });
  await expect(runtime.followContainer("--help", undefined, () => {})).rejects.toThrow("Invalid container log request");
  await expect(runtime.followContainer(id, "yesterday; rm", () => {})).rejects.toThrow("Invalid container log request");
  expect(calls.length).toBe(2);
});
