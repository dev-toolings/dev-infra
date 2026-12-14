import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execCommand } from "../runtime/executor";
import { Catalog } from "../catalog";
import type { Executor } from "@devhub/contracts";
import { emptyResources } from "./docker";
import { Environments } from "./index";
import { featureLock } from "./lock";
import type { Environment, Recipe } from "@devhub/contracts";

const id = "ef-0123456789abcdef0123456789abcdef";
const composeProject = `devhub-${id}`;
const activeAt = "2026-01-01T00:00:00.000Z";

function fixture(run: Executor, overrides: Partial<Environment> = {}) {
  const root = mkdtempSync(join(tmpdir(), "devhub-env-lifecycle-"));
  const stateDir = join(root, "state"), infraDir = join(root, "infra");
  const catalog = new Catalog({ stateDir, infraDir });
  const recipe: Recipe = {
    version: 1, repositories: {},
    compose: { repository: "app", files: [], profiles: [], services: ["api"], vars: {}, secretFiles: {} },
    routes: [], steps: [], shared: { networks: [], volumes: [] }, isolation: "shared", capabilities: {}, internet: [],
    resources: { cpus: 1, memoryMiB: 512 }, idleMinutes: 30, localFiles: [],
  };
  const hash = (input: string) => createHash("sha256").update(input).digest("hex");
  const entry = {
    id, composeProject, project: "demo", feature: "checkout", slug: "checkout", host: "local", provider: "docker-compose",
    activeAt, createdAt: activeAt, idleMinutes: 30, desired: "running", observed: "ready", repos: [], bootstrap: {},
    resources: emptyResources(), recipe, worktreeRoot: join(root, "worktrees"), copied: [], checksPassed: true,
    keyHash: hash("checkout-1"), requestHash: hash(JSON.stringify({ project: "demo", feature: "checkout", refs: {}, branches: {}, build: false })),
    ...overrides,
  };
  catalog.putRecord("feature_environments", id, entry);
  const environments = new Environments({ catalog, run, stateDir, infraDir });
  return { catalog, entry, environments, stateDir, close() { catalog.close(); rmSync(root, { recursive: true, force: true }); } };
}

test.each([
  { name: "keeps DEBUG=1 visible in operation logs and exec output", variable: "DEBUG=1", output: "debug level 1 enabled", expected: "debug level 1 enabled" },
  { name: "withholds streams containing a three-character DB_PASS", variable: "DB_PASS=7zQ", output: "prefix7zQsuffix", expected: "[redacted]" },
  { name: "redacts long env_file values under ordinary names", variable: "DISPLAY_NAME=app.v2", output: "version app.v2, fallback app-v2", expected: "version [redacted], fallback app-v2" },
  { name: "redacts env_file values overridden by Compose", variable: "DISPLAY_NAME=public-value", fileVariable: '\n# Fixture\nexport DISPLAY_NAME="private-value"', environment: { DISPLAY_NAME: "public-value" }, output: "private-value and public-value", expected: "[redacted] and [redacted]" },
  { name: "redacts long DB_PASS values", variable: "DB_PASS=fixture-db-value", output: "db fixture-db-value", expected: "db [redacted]" },
])("$name", async ({ variable, fileVariable = variable, environment, output, expected }) => {
  const fileSecret = "fixture-mounted-value";
  const f = fixture(async (argv) => {
    const [command, action] = argv.slice(4);
    if (command === "ps") return { code: 0, stdout: "container-1\n", stderr: "" };
    if (command === "container" && action === "inspect") {
      const stdout = argv.includes("{{json .Config.Env}}")
        ? JSON.stringify([variable])
        : `container-1\t/api\tapi\trunning\t\tsha256:image\t${id}\t${composeProject}\n`;
      return { code: 0, stdout, stderr: "" };
    }
    if (command === "exec") return { code: 0, stdout: `file ${fileSecret}\n`, stderr: output };
    return { code: 0, stdout: "", stderr: "" };
  }, { configuration: { fingerprint: "fixture", services: ["api"], volumes: [], networks: [], images: [], serviceImages: {} } });

  try {
    const model = join(f.stateDir, "feature-environments", id);
    mkdirSync(model, { recursive: true });
    const envFile = join(model, "service.env"), secretFile = join(model, "service-secret");
    writeFileSync(envFile, fileVariable + "\n");
    writeFileSync(secretFile, fileSecret + "\n");
    writeFileSync(join(model, "compose.json"), JSON.stringify({ services: { api: { env_file: [{ path: envFile }], environment } } }));
    f.entry.recipe.compose.secretFiles.SERVICE_SECRET = secretFile;
    f.entry.recipe.steps.push({ id: "smoke", phase: "test", service: "api", argv: ["show-fixture-values"] });
    f.catalog.putRecord("feature_environments", id, f.entry);

    expect((await f.environments.test(id)).operation?.state).toBe("succeeded");
    const log = readFileSync(join(model, "operations.log"), "utf8");
    const result = await f.environments.exec(id, "api", ["show-fixture-values"]);
    expect(result.stdout).toBe("file [redacted]\n");
    expect(result.stderr).toBe(expected);
    expect(log).toContain(`file [redacted]\n\n${expected}\n`);
    expect(log).not.toContain(fileSecret);
    if (output !== expected) expect(log).not.toContain(variable.slice(variable.indexOf("=") + 1));
  } finally { f.close(); }
});

test("exec returns a long line whole while the operation log stays bounded", async () => {
  const line = "y".repeat(20_000);
  const f = fixture(async (argv) => {
    const [command, action] = argv.slice(4);
    if (command === "ps") return { code: 0, stdout: "container-1\n", stderr: "" };
    if (command === "container" && action === "inspect") return { code: 0, stdout: `container-1\t/api\tapi\trunning\t\tsha256:image\t${id}\t${composeProject}\n`, stderr: "" };
    if (command === "exec") return { code: 0, stdout: `${line}\napi_token=fixture-token-value\n`, stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  }, { configuration: { fingerprint: "fixture", services: ["api"], volumes: [], networks: [], images: [], serviceImages: {} } });
  try {
    const model = join(f.stateDir, "feature-environments", id);
    mkdirSync(model, { recursive: true });
    writeFileSync(join(model, "compose.json"), JSON.stringify({ services: { api: {} } }));
    const result = await f.environments.exec(id, "api", ["cat", "big"]);
    expect(result.stdout).toBe(`${line}\napi_token=[redacted]\n`);
  } finally { f.close(); }
});

test("reconcile retries a failed idle stop and records its success", async () => {
  let state = "running", stops = 0;
  const f = fixture(async (argv) => {
    const [command, action] = argv.slice(4);
    let code = 0, stdout = "";
    if (command === "ps") stdout = "container-1\n";
    if (command === "container" && action === "inspect") stdout = `container-1\t/api\tapi\t${state}\t\tsha256:image\t${id}\t${composeProject}\n`;
    if (command === "stop") {
      if (++stops === 1) code = 1;
      else state = "exited";
    }
    return { code, stdout, stderr: "" };
  }, { configuration: { fingerprint: "fixture", services: ["api"], volumes: [], networks: [], images: [], serviceImages: {} } });

  try {
    const time = Date.parse(activeAt) + 31 * 60_000;
    const [failed] = await f.environments.reconcile(time);
    expect(failed).toMatchObject({ desired: "stopped", operation: { action: "stop", state: "failed", error: { code: "docker_stop" } } });
    const [retried] = await f.environments.reconcile(time + 120_000);
    expect(retried).toMatchObject({ desired: "stopped", observed: "stopped", operation: { action: "stop", state: "succeeded" }, resources: { containers: [{ state: "exited" }] } });
    await f.environments.reconcile(time);
    expect(stops).toBe(2);
  } finally { f.close(); }
});

test("reconcile backs off and reports a permanent idle stop failure after three attempts", async () => {
  let stops = 0;
  const f = fixture(async (argv) => {
    const [command, action] = argv.slice(4);
    if (command === "ps") return { code: 0, stdout: "container-1\n", stderr: "" };
    if (command === "container" && action === "inspect") {
      return { code: 0, stdout: `container-1\t/api\tapi\trunning\t\tsha256:image\t${id}\t${composeProject}\n`, stderr: "" };
    }
    if (command === "stop") {
      stops++;
      return { code: 1, stdout: "", stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  }, { configuration: { fingerprint: "fixture", services: ["api"], volumes: [], networks: [], images: [], serviceImages: {} } });

  try {
    const minute = 60_000;
    const time = Date.parse(activeAt) + 31 * minute;
    for (const [elapsed, expectedStops] of [[0, 1], [1, 1], [2, 2], [3, 2], [5, 2], [6, 3], [7, 3], [60, 3]] as const) {
      await f.environments.reconcile(time + elapsed * minute);
      expect(stops).toBe(expectedStops);
    }
    expect(await f.environments.status(id)).toMatchObject({
      desired: "stopped", observed: "error",
      operation: { action: "stop", state: "failed", error: { code: "docker_stop" } },
      observationError: { code: "stop_retry_exhausted" },
    });
    expect((await f.environments.doctor()).checks).toContainEqual({
      name: "stop:" + id, ok: false, detail: "Automatic stop failed after 3 attempts. Retry stop manually.",
    });
  } finally { f.close(); }
});

test("reconcile retries an interrupted third idle stop attempt", async () => {
  let state = "running", stops = 0;
  let interrupted: Environment | undefined;
  const f = fixture(async (argv) => {
    const [command, action] = argv.slice(4);
    if (command === "ps") return { code: 0, stdout: "container-1\n", stderr: "" };
    if (command === "container" && action === "inspect") {
      return { code: 0, stdout: `container-1\t/api\tapi\t${state}\t\tsha256:image\t${id}\t${composeProject}\n`, stderr: "" };
    }
    if (command === "stop") {
      if (stops === 2 && !interrupted) {
        interrupted = f.catalog.getRecord<Environment>("feature_environments", id);
        throw new Error("Simulated interruption before Docker stops the container");
      }
      if (++stops < 3) return { code: 1, stdout: "", stderr: "" };
      state = "exited";
    }
    return { code: 0, stdout: "", stderr: "" };
  }, { configuration: { fingerprint: "fixture", services: ["api"], volumes: [], networks: [], images: [], serviceImages: {} } });

  try {
    const minute = 60_000;
    const time = Date.parse(activeAt) + 31 * minute;
    await f.environments.reconcile(time);
    await f.environments.reconcile(time + 2 * minute);
    await f.environments.reconcile(time + 6 * minute);
    expect(stops).toBe(2);
    expect(interrupted).toMatchObject({ desired: "stopped", operation: { action: "stop", state: "running" } });
    // Restore the last durable record before the stop so the catch path's writes are discarded.
    f.catalog.putRecord("feature_environments", id, interrupted);

    const [retried] = await f.environments.reconcile(time + 6 * minute);
    expect(stops).toBe(3);
    expect(retried).toMatchObject({ observed: "stopped", operation: { state: "succeeded" } });
    expect(retried?.observationError).toBeUndefined();
  } finally { f.close(); }
});

test("create retry reports an interrupted allocation once its environment lock is free", async () => {
  const f = fixture(async () => ({ code: 0, stdout: "", stderr: "" }), { observed: "creating" });
  const input = { project: "demo", feature: "checkout", idempotencyKey: "checkout-1" };
  try {
    await featureLock(join(f.stateDir, "feature-locks"), id, async () => {
      expect(await f.environments.create(input)).toMatchObject({ id, observed: "creating" });
    });
    const interrupted = await f.environments.create(input);
    expect(interrupted).toMatchObject({ id, observed: "error", operation: { action: "create", state: "interrupted", step: "allocation" } });
    expect(f.environments.list()).toEqual([interrupted]);
  } finally { f.close(); }
});

test("a project ID that is no valid recipe ID still looks for a DevHub project", async () => {
  const f = fixture(async () => ({ code: 0, stdout: "", stderr: "" }));
  try {
    await expect(f.environments.create({ project: "my_app", feature: "checkout" })).rejects.toThrow("No recipe or DevHub project named my_app");
  } finally { f.close(); }
});

function serviceInventory(services: string[]) {
  return { fingerprint: "", services, volumes: [], networks: [], images: [], serviceImages: {} };
}

test.each([
  { staged: true, crash: false, expected: ["runner", "migrate", "seed", "all"] },
  { staged: false, crash: false, expected: ["all", "migrate", "seed"] },
  { staged: true, crash: true, expected: ["runner", "migrate", "seed", "all"] },
])("service startup staged=$staged crash=$crash", async ({ staged, crash, expected }) => {
  const events: string[] = [];
  let running: string[] = [];
  const f = fixture(async (argv) => {
    const [command, action] = argv.slice(4);
    let stdout = "";
    if (command === "info") stdout = f.stateDir;
    if (command === "compose" && argv.includes("up")) {
      const first = argv.includes("--no-deps");
      expect(argv.includes("--wait")).toBe(first);
      running = first ? ["runner"] : ["runner", "worker"];
      events.push(first ? argv.at(-1)! : "all");
    }
    if (command === "ps") stdout = running.join("\n");
    if (command === "container" && action === "inspect") stdout = running.map((service) =>
      [service, "/" + service, service, crash && service === "worker" ? "exited" : "running", "", "sha256:image", id, composeProject].join("\t")).join("\n");
    if (command === "exec") events.push(argv.at(-1)!);
    return { code: 0, stdout, stderr: "" };
  }, { configuration: serviceInventory(["runner", "worker"]) });
  const min = process.env.DEVHUB_FEATURE_MIN_FREE_MIB;
  try {
    process.env.DEVHUB_FEATURE_MIN_FREE_MIB = "1";
    mkdirSync(f.entry.worktreeRoot);
    const model = join(f.stateDir, "feature-environments", id);
    mkdirSync(model, { recursive: true });
    writeFileSync(join(model, "compose.json"), JSON.stringify({ services: { runner: {}, worker: {} } }));
    writeFileSync(join(model, "compose.paths.json"), JSON.stringify({ secretFiles: [] }));
    f.entry.recipe.steps = (["migrate", "seed"] as const).map((phase) => ({ id: phase, phase, service: "runner", argv: [phase] }));
    if (staged) f.entry.recipe.bootstrapServices = ["runner"];
    f.catalog.putRecord("feature_environments", id, f.entry);
    const result = await f.environments.start(id);
    expect(events).toEqual([...expected]);
    if (crash) {
      expect(result.operation?.error).toMatchObject({ code: "service_exited" });
      expect(result.operation?.error?.message).toContain("worker");
    } else {
      expect(result.observed).toBe("ready");
      expect((await f.environments.start(id)).observed).toBe("ready");
      expect(events.filter((event) => event === "seed")).toHaveLength(1);
    }
  } finally {
    if (min === undefined) delete process.env.DEVHUB_FEATURE_MIN_FREE_MIB;
    else process.env.DEVHUB_FEATURE_MIN_FREE_MIB = min;
    f.close();
  }
});

test("proxy reload failure still stops feature containers and remains visible to the caller", async () => {
  let stopped = false;
  const f = fixture(async (argv) => {
    const [command, action] = argv.slice(4);
    let stdout = "";
    if (command === "inspect") stdout = "running\t" + join(f.stateDir, "..", "infra", "data", "caddy");
    if (command === "exec" && action === "infra-caddy") return { code: 1, stdout, stderr: "declined" };
    if (command === "ps") stdout = "c1";
    if (command === "container") stdout = ["c1", "/api", "api", stopped ? "exited" : "running", "", "sha256:image", id, composeProject].join("\t");
    if (command === "stop") stopped = true;
    return { code: 0, stdout, stderr: "" };
  }, { configuration: serviceInventory(["api"]) });
  try {
    const sites = join(f.stateDir, "..", "infra", "data", "caddy", "sites");
    mkdirSync(sites, { recursive: true });
    writeFileSync(join(sites, id + ".caddy"), "");
    f.entry.recipe.previewDomain = "dev.example";
    f.catalog.putRecord("feature_environments", id, f.entry);
    expect((await f.environments.stop(id)).operation).toMatchObject({ state: "failed", error: { code: "proxy_reload" } });
    expect(stopped).toBe(true);
  } finally { f.close(); }
});

test("operator resume completes worktree removal after a purge interrupted before the final Git step", async () => {
  const volume = "devhub-vol-" + "a".repeat(24);
  let snapshot: unknown, purges = 0;
  const f = fixture(async (argv, options) => {
    if (argv[0] === "git") {
      if (purges && !snapshot && argv.includes("remove")) {
        snapshot = f.catalog.getRecord("feature_environments", id);
        throw new Error("simulated termination before Git removed the checkout");
      }
      return execCommand(argv, options);
    }
    const [command, action] = argv.slice(4);
    let stdout = "";
    if (command === "volume" && action === "ls" && !purges) stdout = volume;
    if (command === "volume" && action === "inspect") stdout = id + "\t" + composeProject;
    if (command === "volume" && action === "rm") purges++;
    return { code: 0, stdout, stderr: "" };
  }, { configuration: { ...serviceInventory([]), volumes: [volume] } });
  try {
    const source = join(f.stateDir, "..", "repo"), path = join(f.entry.worktreeRoot, id, "app");
    mkdirSync(source);
    f.catalog.addRoot(source);
    const git = (...args: string[]) => {
      const r = Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", ...args], { cwd: source });
      if (r.exitCode) throw new Error("fixture Git setup failed");
      return r.stdout.toString().trim();
    };
    git("init", "--initial-branch=main");
    git("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "base");
    git("worktree", "add", "-b", "trial", path);
    const repo = { name: "app", path, source, ref: "HEAD", sha: git("rev-parse", "HEAD"), branch: "trial", attach: false, prepared: true };
    f.catalog.putRecord("feature_environments", id, { ...f.entry, repos: [repo] });
    expect((await f.environments.destroy(id, { removeWorktrees: true, purgeData: true })).operation?.state).toBe("failed");
    expect(snapshot).toMatchObject({ pendingDestroy: { removeWorktrees: true, purgeData: true } });
    f.catalog.putRecord("feature_environments", id, snapshot);
    expect((await f.environments.status(id)).operation?.state).toBe("interrupted");
    await expect(f.environments.resume(id)).rejects.toMatchObject({ code: "not_resumable" });
    expect(existsSync(path)).toBe(true);
    const result = await f.environments.resume(id, undefined, { allowDestroy: true });
    expect(result).toMatchObject({ observed: "destroyed", operation: { state: "succeeded" } });
    expect(purges).toBe(1);
    expect(existsSync(path)).toBe(false);
    expect(git("rev-parse", "trial")).toBe(repo.sha);
  } finally { f.close(); }
});

test("idle eligibility uses the configured interval, polling leaves it unchanged and a busy feature is skipped", async () => {
  let timer = "inactive";
  const f = fixture(async (argv) => {
    if (argv[0] !== "systemctl") throw new Error("Unexpected runtime access");
    return { code: timer === "active" ? 0 : 3, stdout: timer, stderr: "" };
  }, { provider: "git", profile: "code" });
  try {
    const eligibleAt = "2026-01-01T00:30:00.000Z";
    expect((await f.environments.status(id)).idle).toEqual({ eligibleAt, scheduler: "inactive" });
    timer = "active";
    expect((await f.environments.status(id)).idle).toEqual({ eligibleAt, scheduler: "timer" });
    expect((await f.environments.logs(id))[0]?.service).toBe("operation");
    expect(f.environments.list()[0]?.activeAt).toBe(activeAt);
    const server = new Environments({ catalog: f.catalog, stateDir: f.stateDir, infraDir: join(f.stateDir, "..", "infra"),
      run: async () => { throw new Error("no timer lookup from the server"); }, serverReconciles: true });
    expect(server.list()[0]?.idle).toEqual({ eligibleAt, scheduler: "server" });
    expect((await server.listCurrent())[0]?.idle).toEqual({ eligibleAt, scheduler: "server" });
    const withTimer = new Environments({ catalog: f.catalog, stateDir: f.stateDir, infraDir: join(f.stateDir, "..", "infra"),
      run: async () => ({ code: 0, stdout: "active\n", stderr: "" }), serverReconciles: true });
    expect((await withTimer.listCurrent())[0]?.idle).toEqual({ eligibleAt, scheduler: "timer" });
    expect((await server.reconcile(Date.parse(eligibleAt) - 1))[0]?.desired).toBe("running");
    await featureLock(join(f.stateDir, "feature-locks"), id, async () => {
      expect((await server.reconcile(Date.parse(eligibleAt)))[0]?.desired).toBe("running");
    });
    const [stopped] = await server.reconcile(Date.parse(eligibleAt));
    expect(stopped?.observed).toBe("stopped");
    expect(stopped?.idle?.eligibleAt).toBeUndefined();
    mkdirSync(f.entry.worktreeRoot);
    const restarted = await server.start(id);
    expect(restarted.observed).toBe("ready");
    expect(Date.parse(restarted.idle!.eligibleAt!) - Date.parse(restarted.activeAt)).toBe(30 * 60_000);
    expect(restarted.activeAt).not.toBe(activeAt);
  } finally { f.close(); }
});

test("unknown timer state never promises a stop and the default eligibility is 24 hours", async () => {
  const f = fixture(async () => { throw new Error("systemd unavailable"); }, { provider: "git", profile: "code", idleMinutes: 1440 });
  try {
    expect((await f.environments.status(id)).idle).toEqual({ scheduler: "unknown", eligibleAt: "2026-01-02T00:00:00.000Z" });
  } finally { f.close(); }
});

test("a failed Compose start keeps its last error line in the message and the operation log", async () => {
  const f = fixture(async (argv) => {
    const [command, action] = argv.slice(4);
    if (command === "info") return { code: 0, stdout: f.stateDir, stderr: "" };
    if (command === "compose" && argv.includes("up")) return { code: 1, stdout: "", stderr: "Container started\ncontainer demo-runner-1 has no healthcheck configured\n" };
    if (command === "ps") return { code: 0, stdout: "runner\n", stderr: "" };
    if (command === "container" && action === "inspect") return { code: 0, stdout: ["runner", "/runner", "runner", "running", "", "sha256:image", id, composeProject].join("\t"), stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  }, { configuration: serviceInventory(["runner"]) });
  const min = process.env.DEVHUB_FEATURE_MIN_FREE_MIB;
  try {
    process.env.DEVHUB_FEATURE_MIN_FREE_MIB = "1";
    mkdirSync(f.entry.worktreeRoot);
    const model = join(f.stateDir, "feature-environments", id);
    mkdirSync(model, { recursive: true });
    writeFileSync(join(model, "compose.json"), JSON.stringify({ services: { runner: {} } }));
    writeFileSync(join(model, "compose.paths.json"), JSON.stringify({ secretFiles: [] }));
    f.entry.recipe.bootstrapServices = ["runner"];
    f.catalog.putRecord("feature_environments", id, f.entry);
    const result = await f.environments.start(id);
    expect(result.operation?.error).toMatchObject({ code: "compose_up" });
    expect(result.operation?.error?.message).toContain("has no healthcheck configured");
    expect(readFileSync(join(model, "operations.log"), "utf8")).toContain("container demo-runner-1 has no healthcheck configured");
  } finally {
    if (min === undefined) delete process.env.DEVHUB_FEATURE_MIN_FREE_MIB;
    else process.env.DEVHUB_FEATURE_MIN_FREE_MIB = min;
    f.close();
  }
});

test("resume retries a create that failed while starting its services", async () => {
  let ups = 0;
  const f = fixture(async (argv) => {
    const [command, action] = argv.slice(4);
    if (command === "info") return { code: 0, stdout: f.stateDir, stderr: "" };
    if (command === "compose" && argv.includes("up")) ups++;
    if (command === "ps") return { code: 0, stdout: "runner\n", stderr: "" };
    if (command === "container" && action === "inspect") return { code: 0, stdout: ["runner", "/runner", "runner", "running", "", "sha256:image", id, composeProject].join("\t"), stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  }, { configuration: serviceInventory(["runner"]), observed: "error",
    operation: { id: "failed-create", action: "create", state: "failed", step: "bootstrap-services", startedAt: activeAt, updatedAt: activeAt,
      error: { code: "compose_up", message: "Could not start the isolated Compose project" } } });
  const min = process.env.DEVHUB_FEATURE_MIN_FREE_MIB;
  try {
    process.env.DEVHUB_FEATURE_MIN_FREE_MIB = "1";
    mkdirSync(f.entry.worktreeRoot);
    const model = join(f.stateDir, "feature-environments", id);
    mkdirSync(model, { recursive: true });
    writeFileSync(join(model, "compose.json"), JSON.stringify({ services: { runner: {} } }));
    writeFileSync(join(model, "compose.paths.json"), JSON.stringify({ secretFiles: [] }));
    const result = await f.environments.resume(id);
    expect(ups).toBeGreaterThan(0);
    expect(result.operation?.id).not.toBe("failed-create");
    expect(result.observed).toBe("ready");
  } finally {
    if (min === undefined) delete process.env.DEVHUB_FEATURE_MIN_FREE_MIB;
    else process.env.DEVHUB_FEATURE_MIN_FREE_MIB = min;
    f.close();
  }
});

test("destroy without force removes a worktree whose only extra files are unchanged recipe copies", async () => {
  const f = fixture(async (argv, options) => argv[0] === "git" ? execCommand(argv, options) : { code: 0, stdout: "", stderr: "" },
    { configuration: serviceInventory([]) });
  try {
    const source = join(f.stateDir, "..", "repo"), path = join(f.entry.worktreeRoot, id, "app"), copy = join(f.stateDir, "..", "local.yml");
    mkdirSync(source);
    f.catalog.addRoot(source);
    const git = (...args: string[]) => {
      const r = Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", ...args], { cwd: source });
      if (r.exitCode) throw new Error("fixture Git setup failed");
      return r.stdout.toString().trim();
    };
    git("init", "--initial-branch=main");
    git("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "base");
    git("worktree", "add", "-b", "trial", path);
    writeFileSync(copy, "services: {}\n");
    mkdirSync(join(path, "conf"));
    writeFileSync(join(path, "conf", "local.yml"), "services: {}\n");
    const repo = { name: "app", path, source, ref: "HEAD", sha: git("rev-parse", "HEAD"), branch: "trial", attach: false, prepared: true };
    const recipe = { ...f.entry.recipe, localFiles: [{ repository: "app", source: copy, target: "conf/local.yml" }] };
    f.catalog.putRecord("feature_environments", id, { ...f.entry, recipe, repos: [repo], copied: ["app/conf/local.yml"] });
    expect(await f.environments.destroy(id, { removeWorktrees: true })).toMatchObject({ observed: "destroyed", operation: { state: "succeeded" } });
    expect(existsSync(path)).toBe(false);
    expect(readFileSync(copy, "utf8")).toBe("services: {}\n");
  } finally { f.close(); }
});

test("destroy without force refuses a large ignored directory with the dirty worktree error", async () => {
  const f = fixture(async (argv, options) => argv[0] === "git" ? execCommand(argv, options) : { code: 0, stdout: "", stderr: "" },
    { configuration: serviceInventory([]) });
  try {
    const source = join(f.stateDir, "..", "repo"), path = join(f.entry.worktreeRoot, id, "app");
    mkdirSync(source);
    f.catalog.addRoot(source);
    const git = (...args: string[]) => {
      const r = Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", ...args], { cwd: source });
      if (r.exitCode) throw new Error("fixture Git setup failed");
      return r.stdout.toString().trim();
    };
    git("init", "--initial-branch=main");
    writeFileSync(join(source, ".gitignore"), "vendor/\n");
    git("add", ".gitignore");
    git("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "base");
    git("worktree", "add", "-b", "trial", path);
    // Listed file by file, these names exceed the 1 MiB Git output limit (as composer and bun installs do).
    mkdirSync(join(path, "vendor"));
    for (let i = 0; i < 5_000; i++) writeFileSync(join(path, "vendor", `${String(i).padStart(5, "0")}-${"p".repeat(200)}`), "");
    const repo = { name: "app", path, source, ref: "HEAD", sha: git("rev-parse", "HEAD"), branch: "trial", attach: false, prepared: true };
    f.catalog.putRecord("feature_environments", id, { ...f.entry, repos: [repo] });
    expect(await f.environments.destroy(id, { removeWorktrees: true })).toMatchObject({ operation: { state: "failed", error: { code: "dirty_worktree" } } });
    expect(existsSync(join(path, "vendor"))).toBe(true);
  } finally { f.close(); }
});
