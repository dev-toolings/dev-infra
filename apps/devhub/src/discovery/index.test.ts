import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DevHubError, type Action, type CatalogPort, type ExecResult, type Operation, type OperationClaim, type Project, type ProjectInput, type Root } from "@devhub/contracts";
import { makeComposeFiles } from "./compose";
import { Discovery } from "./index";
import { LISTENERS_COMMAND } from "../platform";

/** What the listener command of this host prints. */
const listening = (...ports: number[]) => ports.map((port) => process.platform === "darwin"
  ? `n127.0.0.1:${port}` : `LISTEN 0 128 127.0.0.1:${port} 0.0.0.0:*`).join("\n");

const dirs: string[] = [];
function fixture() { const root = mkdtempSync(join(tmpdir(), "devhub-discovery-")); dirs.push(root); return root; }
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

class MemoryCatalog implements CatalogPort {
  roots: Root[] = [];
  listDirectories(): never { throw new Error("not used"); }
  projects = new Map<string, Project>();
  records = new Map<string, unknown>();
  failCreate = false;
  listRoots() { return this.roots; }
  addRoot(path: string, label = "") { const root = { id: "root", path: resolve(path), label }; this.roots.push(root); return root; }
  removeRoot(id: string) { this.roots = this.roots.filter((root) => root.id !== id); }
  assertAllowedPath(path: string, mustExist = true) {
    const resolved = resolve(path);
    if (!this.roots.some((root) => resolved === root.path || resolved.startsWith(`${root.path}/`))) throw new DevHubError("Path is outside approved roots", "path_denied", 403);
    if (mustExist && !existsSync(path)) throw new DevHubError("Path does not exist", "path_denied", 404);
    return resolved;
  }
  listProjects() { return [...this.projects.values()]; }
  getProject(id: string) { const project = this.projects.get(id); if (!project) throw new DevHubError("Project not found", "not_found", 404); return project; }
  createProject(input: ProjectInput) { if (this.failCreate) throw new DevHubError("Injected catalog collision", "conflict", 409); if (this.projects.has(input.id)) throw new DevHubError("Project collision", "conflict", 409); const project = { ...structuredClone(input), createdAt: new Date().toISOString() }; this.projects.set(input.id, project); return project; }
  saveProject(input: ProjectInput) { return this.createProject(input); }
  removeProject(id: string) { this.projects.delete(id); }
  claimOperation(_projectId: string, _action: Action, _componentIds: string[]): OperationClaim { throw new Error("unused"); }
  updateOperation(_id: string, _patch: Partial<Pick<Operation, "state" | "error">>): Operation { throw new Error("unused"); }
  getOperation(_id: string): Operation { throw new Error("unused"); }
  listOperations(_projectId?: string): Operation[] { return []; }
  recoverOperations() {}
  putRecord<T>(namespace: string, id: string, value: T) { this.records.set(`${namespace}:${id}`, structuredClone(value)); }
  updateRecord<T>(namespace: string, id: string, update: (current: T | undefined) => T) { const key = `${namespace}:${id}`; const value = update(this.records.get(key) as T | undefined); this.records.set(key, structuredClone(value)); return value; }
  getRecord<T>(namespace: string, id: string) { const value = this.records.get(`${namespace}:${id}`); return value === undefined ? undefined : structuredClone(value) as T; }
  deleteRecord(namespace: string, id: string) { this.records.delete(`${namespace}:${id}`); }
  listRecords<T>(namespace: string) { return [...this.records].filter(([key]) => key.startsWith(`${namespace}:`)).map(([, value]) => structuredClone(value) as T); }
  close() {}
}

function response(stdout = "", code = 0): ExecResult { return { code, stdout, stderr: "" }; }
function viteFixture(root: string) {
  const project = join(root, "shop"); mkdirSync(project);
  writeFileSync(join(project, "package.json"), JSON.stringify({ scripts: { dev: "vite" }, devDependencies: { vite: "^6" } }));
  return project;
}

test("preview refuses an uppercase --id before anything is planned", async () => {
  const root = fixture(); const path = viteFixture(root); const catalog = new MemoryCatalog(); catalog.addRoot(root);
  const discovery = new Discovery({ catalog, run: async () => response("") });
  await expect(discovery.preview({ path, name: "Shop", id: "Shop", preset: "native" })).rejects.toThrow("lowercase");
});

test("preview is side effect free and apply registers a Vite component with strict port", async () => {
  const root = fixture(); const path = viteFixture(root); const catalog = new MemoryCatalog(); catalog.addRoot(root);
  const run = async (argv: string[]) => { expect(argv).toEqual(LISTENERS_COMMAND); return response(""); };
  const discovery = new Discovery({ catalog, run });
  const plan = await discovery.preview({ path, name: "Shop", preset: "native" });
  expect(plan.files).toEqual([]);
  expect(catalog.listProjects()).toHaveLength(0);
  expect(readFileSync(join(path, "package.json"), "utf8")).toContain("vite");
  expect(plan.project.components[0]?.argv).toEqual(["bun", "run", "dev", "--", "--port", "5173", "--strictPort"]);
  const project = await discovery.apply(plan.id);
  expect(project.id).toBe("shop");
  expect(project.components[0]?.url).toBe("http://127.0.0.1:5173");
});

test("apply rechecks listener conflicts before registration", async () => {
  const root = fixture(); const path = viteFixture(root); const catalog = new MemoryCatalog(); catalog.addRoot(root);
  let occupied = false;
  const discovery = new Discovery({ catalog, run: async () => response(occupied ? listening(5173) : "") });
  const plan = await discovery.preview({ path, name: "Shop", preset: "native" }); occupied = true;
  await expect(discovery.apply(plan.id)).rejects.toMatchObject({ code: "port_conflict" });
  expect(catalog.listProjects()).toHaveLength(0);
});

test("scan skips symlinks and dot/dependency subtrees and rejects paths outside approved roots", async () => {
  const root = fixture(); const path = viteFixture(root); const elsewhere = fixture();
  mkdirSync(join(root, "shop", "node_modules")); writeFileSync(join(root, "shop", "node_modules", "package.json"), "{}");
  symlinkSync(elsewhere, join(root, "linked"));
  const catalog = new MemoryCatalog(); catalog.addRoot(root);
  const discovery = new Discovery({ catalog, run: async () => response("") });
  const found = await discovery.scan(root);
  expect(found.map((item) => item.path)).toContain(path);
  expect(found.some((item) => item.path.includes("linked"))).toBe(false);
  await expect(discovery.inspect(elsewhere)).rejects.toMatchObject({ code: "path_denied" });
});

test("monorepo preview groups a Compose PHP backend and native Vite frontend", async () => {
  const root = fixture();
  const backend = join(root, "backend"); const frontend = join(root, "frontend");
  mkdirSync(backend); mkdirSync(frontend);
  writeFileSync(join(root, ".git"), "gitdir: ../shared.git/worktrees/devhub-fixture\n");
  writeFileSync(join(backend, "composer.json"), JSON.stringify({ require: { "symfony/framework-bundle": "^7" } }));
  writeFileSync(join(backend, "compose.yml"), "services:\n  php:\n    image: php:8.3\n");
  writeFileSync(join(frontend, "package.json"), JSON.stringify({ scripts: { dev: "vite" }, devDependencies: { vite: "^6" } }));
  const catalog = new MemoryCatalog(); catalog.addRoot(root);
  const discovery = new Discovery({ catalog, run: async (argv) => {
    if (argv[0] === "docker" && argv[1] === "context") return response(JSON.stringify([{ Endpoints: { docker: { Host: "unix:///var/run/docker.sock" } } }]));
    if (argv[0] === "docker" && argv[1] === "ps") return response("");
    if (argv[0] === LISTENERS_COMMAND[0]) return response("");
    throw new Error(`Unexpected inspection command: ${argv.join(" ")}`);
  } });
  const detection = await discovery.inspect(root);
  expect(detection.git).toBe("worktree");
  expect(detection.stacks).toContain("symfony");
  expect(detection.stacks).toContain("vite");
  const plan = await discovery.preview({ path: root, name: "Monorepo", preset: "symfony-docker", composeProjectName: "monorepo" });
  expect(plan.project.components.map((component) => [component.kind, component.cwd])).toEqual([["compose", backend], ["native", frontend]]);
});

test.each([
  { workspaces: ["apps/*/*"], toolchain: "Bun" },
  { workspaces: { packages: ["apps/*/*"] }, toolchain: "npm" },
])("walks declared $toolchain workspaces and recognizes Next.js", async ({ workspaces }) => {
  const root = fixture(), app = join(root, "apps", "product", "next");
  mkdirSync(app, { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ workspaces }));
  writeFileSync(join(app, "package.json"), JSON.stringify({ dependencies: { next: "16.2.0" }, scripts: { dev: "next dev" } }));
  const catalog = new MemoryCatalog(); catalog.addRoot(root);
  const discovery = new Discovery({ catalog, run: async (argv) => {
    if (argv[1] === "context") return response(JSON.stringify([{ Endpoints: { docker: { Host: "unix:///var/run/docker.sock" } } }]));
    expect(argv[1]).toBe("ps");
    return response();
  } });
  const detected = await discovery.inspect(root);
  expect(detected.stacks).toContain("nextjs");
  expect(detected.evidence).toContain("apps/product/next from package.json workspaces");
  expect(detected.components).toContainEqual(expect.objectContaining({ cwd: app, argv: ["bun", "run", "dev", "--", "--port", "${PORT}"] }));
});

test("finds Makefile Compose inputs and bounded aliases without exposing private env values", async () => {
  const root = fixture(), config = join(root, "docker", "local");
  mkdirSync(config, { recursive: true });
  writeFileSync(join(root, "Makefile"), "up:\n\tdocker compose \\\n\t  -f docker/local/workspace.yml --file=docker/local/override.yml up\n");
  const file = join(config, "workspace.yml");
  writeFileSync(file, 'x-app: &app\n  image: example/app:1\n  ports: ["127.0.0.1:8082:8080"]\nservices:\n  web:\n    <<: *app\n');
  writeFileSync(join(config, "override.yml"), "services:\n  web:\n    restart: unless-stopped\n");
  writeFileSync(join(root, ".env"), "DATABASE_URL=postgres://fixture:discovery-private@db:5432/dev\n");
  const catalog = new MemoryCatalog(); catalog.addRoot(root);
  const discovery = new Discovery({ catalog, run: async (argv) => {
    if (argv[1] === "context") return response(JSON.stringify([{ Endpoints: { docker: { Host: "unix:///var/run/docker.sock" } } }]));
    if (argv[1] === "ps") return response();
    expect(argv[0]).toBe(LISTENERS_COMMAND[0]);
    return response(listening(8082));
  } });
  const detected = await discovery.inspect(root);
  expect(detected.composeFiles).toEqual(["docker/local/workspace.yml", "docker/local/override.yml"]);
  expect(detected.evidence).toContain("docker/local/workspace.yml from Makefile");
  expect(detected.portLinks).toEqual([{
    service: "web", target: 8080, published: 8082, status: "needs_confirmation",
    evidence: ["Compose port declaration", "Local TCP listener"],
  }]);
  expect(JSON.stringify(detected)).not.toContain("discovery-private");
  writeFileSync(file, " ".repeat(1024 * 1024 + 1));
  await expect(discovery.inspect(root)).rejects.toThrow("bounded regular file");
});

test("uses Compose labels for nonstandard files and marks runtime port contradictions", async () => {
  const root = fixture(), nested = join(root, "docker", "local", "compose-custom.yml");
  mkdirSync(join(root, "docker", "local"), { recursive: true });
  writeFileSync(nested, 'services:\n  web:\n    image: example/web:1\n    ports: ["8082:8080", "9000:9000"]\n');
  const catalog = new MemoryCatalog(); catalog.addRoot(root);
  const discovery = new Discovery({ catalog, run: async (argv) => {
    if (argv[1] === "context") return response(JSON.stringify([{ Endpoints: { docker: { Host: "unix:///var/run/docker.sock" } } }]));
    if (argv[1] === "ps") return response(JSON.stringify({ ID: "abcdef012345" }));
    if (argv[1] === "inspect") {
      return response(JSON.stringify([{
        Config: { Env: ["API_KEY=container-private-fixture-value"], Labels: {
          "com.docker.compose.project.working_dir": root, "com.docker.compose.project.config_files": nested,
          "com.docker.compose.project": "existing", "com.docker.compose.service": "web",
        } },
        State: { Running: true }, NetworkSettings: { Ports: { "8080/tcp": [{ HostPort: "8382" }], "9000/tcp": [{ HostPort: "9000" }] } },
      }]));
    }
    return response(listening(8382, 9000));
  } });
  const detected = await discovery.inspect(root);
  expect(detected.composeFiles).toEqual(["docker/local/compose-custom.yml"]);
  expect(detected.components[0]?.compose?.projectName).toBe("existing");
  expect(detected.portLinks.find((link) => link.published === 8382)).toMatchObject({ status: "needs_confirmation", evidence: [
    "Docker container TCP binding", "Local TCP listener", "Compose and runtime port evidence needs confirmation",
  ] });
  expect(detected.portLinks.find((link) => link.published === 9000)?.status).toBe("confirmed");
  expect(JSON.stringify(detected)).not.toContain("container-private-fixture-value");
});

test("existing target collisions and stale manifests are refused", async () => {
  const root = fixture(); const path = viteFixture(root); const catalog = new MemoryCatalog(); catalog.addRoot(root);
  const discovery = new Discovery({ catalog, run: async () => response("") });
  const plan = await discovery.preview({ path, name: "Shop", preset: "native" });
  writeFileSync(join(path, "package.json"), "{}\n");
  await expect(discovery.apply(plan.id)).rejects.toMatchObject({ code: "stale_plan" });
  expect(catalog.listProjects()).toHaveLength(0);
});

test("Compose inspection rejects remote Docker contexts before listing containers", async () => {
  const root = fixture(); const path = join(root, "backend"); mkdirSync(path);
  writeFileSync(join(path, "compose.yml"), "services:\n  api:\n    image: example/api\n");
  const catalog = new MemoryCatalog(); catalog.addRoot(root); const calls: string[][] = [];
  const discovery = new Discovery({ catalog, run: async (argv) => { calls.push(argv); return response(JSON.stringify([{ Endpoints: { docker: { Host: "ssh://host" } } }])); } });
  await expect(discovery.inspect(path)).rejects.toMatchObject({ code: "unsafe_docker_context" });
  expect(calls).toEqual([["docker", "context", "inspect", "--format", "json"]]);
});

test("project .env Compose controls are rejected without exposing values", async () => {
  const root = fixture(); const path = join(root, "backend"); mkdirSync(path);
  writeFileSync(join(path, "compose.yml"), "services:\n  api:\n    image: example/api\n");
  writeFileSync(join(path, ".env"), "SECRET=value-that-must-not-leak\nCOMPOSE_FILE=private-compose.yml\n");
  const catalog = new MemoryCatalog(); catalog.addRoot(root);
  const discovery = new Discovery({ catalog, run: async () => response("") });
  await expect(discovery.inspect(path)).rejects.toThrow("unsupported Compose control");
  writeFileSync(join(path, ".env"), "COMPOSE_REMOVE_ORPHANS: 1\n");
  await expect(discovery.inspect(path)).rejects.toThrow("unsupported Compose control");
  const serialized = JSON.stringify(catalog.listRecords("discovery-plans"));
  expect(serialized).not.toContain("value-that-must-not-leak");
});

test("Vite listener scan must succeed and does not guess when unavailable", async () => {
  const root = fixture(); const path = viteFixture(root); const catalog = new MemoryCatalog(); catalog.addRoot(root);
  const discovery = new Discovery({ catalog, run: async () => response("", 2) });
  await expect(discovery.preview({ path, name: "Shop", preset: "native" })).rejects.toMatchObject({ code: "inspection_unavailable" });
});

test("partial file creation rolls back only files created by this apply after catalog failure", async () => {
  const root = fixture(); const path = viteFixture(root); const catalog = new MemoryCatalog(); catalog.addRoot(root); catalog.failCreate = true;
  const discovery = new Discovery({ catalog, run: async () => response("") });
  const plan = await discovery.preview({ path, name: "Shop", preset: "native" });
  const key = `discovery-plans:${plan.id}`;
  const stored = catalog.records.get(key) as { plan: typeof plan; snapshots: Array<{ path: string; hash: string }> };
  stored.plan.files.push({ path: ".devhub/first.conf", content: "created by plan\n" });
  stored.snapshots.push({ path: join(path, ".devhub", "first.conf"), hash: "absent" });
  catalog.records.set(key, stored);
  await expect(discovery.apply(plan.id)).rejects.toThrow("Injected catalog collision");
  expect(existsSync(join(path, ".devhub"))).toBe(false);
  expect(catalog.listProjects()).toHaveLength(0);
});

test("an existing planned file is refused without modifying it", async () => {
  const root = fixture(); const path = viteFixture(root); const catalog = new MemoryCatalog(); catalog.addRoot(root);
  const discovery = new Discovery({ catalog, run: async () => response("") });
  const plan = await discovery.preview({ path, name: "Shop", preset: "native" });
  const key = `discovery-plans:${plan.id}`;
  const stored = catalog.records.get(key) as { plan: typeof plan; snapshots: Array<{ path: string; hash: string }> };
  stored.plan.files.push({ path: ".devhub/owned.conf", content: "new content\n" });
  stored.snapshots.push({ path: join(path, ".devhub", "owned.conf"), hash: "absent" });
  catalog.records.set(key, stored);
  mkdirSync(join(path, ".devhub")); writeFileSync(join(path, ".devhub", "owned.conf"), "keep me\n");
  await expect(discovery.apply(plan.id)).rejects.toMatchObject({ code: "file_conflict" });
  expect(readFileSync(join(path, ".devhub", "owned.conf"), "utf8")).toBe("keep me\n");
});

test("expired setup plans are reclaimed so previews never exhaust plan storage", async () => {
  const root = fixture(); const path = viteFixture(root); const catalog = new MemoryCatalog(); catalog.addRoot(root);
  const old = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
  for (let index = 0; index < 100; index++) catalog.putRecord("discovery-plans", `old-${index}`, { plan: { id: `old-${index}`, createdAt: old }, state: index === 0 ? "running" : "ready" });
  const discovery = new Discovery({ catalog, run: async () => response("") });
  const plan = await discovery.preview({ path, name: "Shop", preset: "native" });
  const remaining = catalog.listRecords<{ plan: { id: string } }>("discovery-plans").map((item) => item.plan.id);
  expect(remaining.sort()).toEqual(["old-0", plan.id].sort());
});

test("an expired setup plan cannot be applied", async () => {
  const root = fixture(); const path = viteFixture(root); const catalog = new MemoryCatalog(); catalog.addRoot(root);
  const discovery = new Discovery({ catalog, run: async () => response("") });
  const plan = await discovery.preview({ path, name: "Shop", preset: "native" });
  catalog.updateRecord<{ plan: { createdAt: string } }>("discovery-plans", plan.id, (current) => ({ ...current!, plan: { ...current!.plan, createdAt: new Date(Date.now() - 2 * 60 * 60_000).toISOString() } }));
  await expect(discovery.apply(plan.id)).rejects.toMatchObject({ code: "plan_expired" });
  expect(catalog.listProjects()).toHaveLength(0);
});

test("expands simple Makefile variables that name a Compose file in a subfolder", () => {
  const make = "DOCKER_DIR := @docker\nLOCAL_DIR := $(DOCKER_DIR)/local\nCOMPOSE_CMD := docker compose -f $(LOCAL_DIR)/compose.dev.yaml\n"
    + "COMPOSE_DEBUG := $(COMPOSE_CMD) -f $(LOCAL_DIR)/compose.dev.xdebug.yaml\nup:\n\t$(COMPOSE_CMD) up -d\n";
  expect(makeComposeFiles(make)).toEqual([["@docker/local/compose.dev.yaml"], ["@docker/local/compose.dev.yaml", "@docker/local/compose.dev.xdebug.yaml"]]);
  expect(makeComposeFiles("up:\n\tdocker compose -f $(shell pwd)/compose.yml up\n")).toEqual([]);
});
