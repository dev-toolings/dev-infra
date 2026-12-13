import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Executor } from "@devhub/contracts";
import { Catalog } from "../catalog";
import { execCommand } from "../runtime/executor";
import { adoptedRecipe, adoptProject } from "./adopt";
import { Environments } from "./index";

const fixtures: (() => void)[] = [];
afterEach(() => { for (const close of fixtures.splice(0)) close(); });

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "devhub-adoption-fixture-"));
  const stateDir = join(root, "state"), repo = join(root, "project"), compose = join(repo, "compose.yml");
  const catalog = new Catalog({ stateDir, infraDir: join(root, "infra") });
  fixtures.push(() => { catalog.close(); rmSync(root, { recursive: true, force: true }); });
  mkdirSync(repo);
  const git = async (...argv: string[]) => {
    const result = await execCommand(["git", "-C", repo, ...argv], { maxOutputBytes: 4096 });
    expect(result.code).toBe(0);
    return result.stdout.trim();
  };
  await git("init");
  writeFileSync(compose, "services:\n  web:\n    image: nginx:1.28\n");
  writeFileSync(join(repo, ".gitignore"), ".env\n");
  await git("add", "compose.yml", ".gitignore");
  await git("-c", "user.name=devhub-fixture", "-c", "user.email=devhub-fixture@example.invalid", "commit", "-m", "compose fixture");
  const secret = "adoption-private-fixture-value";
  writeFileSync(join(repo, ".env"), `DATABASE_URL=postgres://fixture:${secret}@db:5432/dev\n`);
  catalog.addRoot(repo);
  catalog.createProject({ id: "fixture", name: "Fixture", root: repo, components: [{
    id: "compose", name: "Compose", kind: "compose", cwd: repo, dependsOn: [],
    compose: { files: ["compose.yml"], services: ["web"], profiles: [], projectName: "existing" },
  }] });
  const corrections = join(root, "reviewed.json");
  writeFileSync(corrections, JSON.stringify({ routes: [], steps: [{ id: "check", phase: "check", service: "web", argv: ["nginx", "-t"] }] }));
  const commands: string[][] = [], capturedVars: string[] = [];
  let invalidPlan = false;
  const run: Executor = async (argv, options) => {
    commands.push(argv);
    if (argv[0] === "git") return execCommand(argv, options);
    if (argv[1] === "context") return { code: 0, stdout: JSON.stringify([{ Endpoints: { docker: { Host: "unix:///var/run/docker.sock" } } }]), stderr: "" };
    if (argv[1] === "ps") return { code: 0, stdout: "", stderr: "" };
    expect(argv[4]).toBe("compose");
    expect(argv).toContain("config");
    expect(options?.environment).toBe("isolated");
    const path = argv[argv.indexOf("--env-file") + 1]!;
    if (path.endsWith("compose.vars")) capturedVars.push(readFileSync(path, "utf8"));
    if (argv.includes("/dev/null")) {
      if (invalidPlan) return { code: 1, stdout: "", stderr: secret };
      return { code: 0, stdout: readFileSync(argv[argv.indexOf("-f") + 1]!, "utf8"), stderr: "" };
    }
    return { code: 0, stdout: JSON.stringify({ services: { web: { image: "nginx:1.28", networks: { default: {} } } }, networks: { default: {} } }), stderr: "" };
  };
  return { catalog, repo, stateDir, corrections, compose, secret, git, commands, capturedVars, run, invalidate() { invalidPlan = true; } };
}

test("adoption previews evidence and applies reviewed corrections only to the catalog", async () => {
  const f = await fixture();
  const preview = await adoptProject(f, "fixture", { apply: false });
  expect(preview.applied).toBe(false);
  expect(preview.evidence).toContain("compose.yml from conventional Compose filename");
  expect(preview.unresolved).toContain("Confirm HTTP routes in routes, or use an empty array for no route");
  expect(adoptedRecipe(f.catalog, "fixture")).toBeUndefined();
  await expect(adoptProject(f, "fixture", { apply: true })).rejects.toMatchObject({ code: "adoption_unresolved" });
  expect(f.commands.some((args) => args.includes("config") && args.includes("compose"))).toBe(false);

  const applied = await adoptProject(f, "fixture", { corrections: f.corrections, apply: true });
  const saved = adoptedRecipe(f.catalog, "fixture");
  expect(applied.applied).toBe(true);
  expect(saved).toMatchObject({
    repositories: { app: { path: f.repo, ref: await f.git("rev-parse", "HEAD") } },
    compose: { files: [{ repository: "app", path: "compose.yml" }], vars: {}, secretFiles: {} },
    isolation: "dedicated", routes: [], steps: [{ id: "check", phase: "check", service: "web" }],
  });
  expect(JSON.stringify([preview, applied, saved])).not.toContain(f.secret);
  expect(f.capturedVars.length).toBeGreaterThan(0);
  expect(f.capturedVars.join("\n")).not.toContain(f.secret);
  expect(await f.git("status", "--porcelain")).toBe("");
  expect(readdirSync(f.stateDir).some((entry) => entry.startsWith("adoption-"))).toBe(false);
});

test("a rejected final Compose plan leaves the catalog, Git worktrees and Docker untouched", async () => {
  const f = await fixture();
  f.invalidate();
  await expect(adoptProject(f, "fixture", { corrections: f.corrections, apply: true })).rejects.toThrow("Final Compose model could not be revalidated");
  expect(adoptedRecipe(f.catalog, "fixture")).toBeUndefined();
  expect(f.commands.some((command) => command.includes("worktree") || command.includes("network"))).toBe(false);
  expect(await f.git("status", "--porcelain")).toBe("");
  expect(readdirSync(f.stateDir).some((entry) => entry.startsWith("adoption-"))).toBe(false);
});

test("adoption refuses staged and unstaged Compose input changes before rendering", async () => {
  const f = await fixture();
  writeFileSync(f.compose, "services:\n  web:\n    image: nginx:1.29\n");
  await f.git("add", "compose.yml");
  await expect(adoptProject(f, "fixture", { corrections: f.corrections, apply: true })).rejects.toThrow("differs from the approved Git commit");
  expect(adoptedRecipe(f.catalog, "fixture")).toBeUndefined();
  expect(f.capturedVars).toEqual([]);
});

test("adoption rejects a private env_file and literal corrections before calling Compose", async () => {
  const f = await fixture();
  writeFileSync(f.compose, "services:\n  web:\n    image: nginx:1.28\n    env_file: .env\n");
  await f.git("add", "compose.yml");
  await f.git("-c", "user.name=devhub-fixture", "-c", "user.email=devhub-fixture@example.invalid", "commit", "-m", "private env reference fixture");
  await expect(adoptProject(f, "fixture", { corrections: f.corrections, apply: true })).rejects.toThrow("references a private file");
  expect(f.capturedVars).toEqual([]);
  writeFileSync(f.corrections, JSON.stringify({ routes: [], compose: { vars: { DATABASE_URL: f.secret } } }));
  await expect(adoptProject(f, "fixture", { corrections: f.corrections, apply: true })).rejects.toThrow("unknown field");
  expect(adoptedRecipe(f.catalog, "fixture")).toBeUndefined();
});

test("approved data, steps and profiles are usable for a mission, and a file recipe takes precedence", async () => {
  const f = await fixture();
  const previous = process.env.DEVHUB_RECIPE_DIR;
  const dir = join(f.stateDir, "local-recipes");
  process.env.DEVHUB_RECIPE_DIR = dir;
  try {
    const environments = new Environments({ ...f, infraDir: join(f.stateDir, "..", "infra") });
    writeFileSync(f.corrections, JSON.stringify({
      routes: [], steps: [{ id: "suite", phase: "test", service: "web", argv: ["nginx", "-t"] }],
      testServices: ["web"], data: { postgres: "postgres:17-alpine", redis: "redis:7-alpine" }, dataClients: ["web"],
    }));
    expect((await environments.adopt("fixture", { apply: true, corrections: f.corrections })).applied).toBe(true);
    const input = { project: "fixture", feature: "work", mission: "T-1" };
    const plan = await environments.plan({ ...input, profile: "tests" });
    expect(plan).toMatchObject({ isolation: "dedicated", data: ["postgres", "redis"], services: ["web"], databaseMode: "private" });
    expect(JSON.stringify(plan).includes(f.secret)).toBe(false);
    expect(environments.list()).toEqual([]);
    mkdirSync(dir);
    writeFileSync(join(dir, "fixture.json"), JSON.stringify({
      version: 1, repositories: { app: { path: f.repo, ref: "HEAD" } },
      compose: { repository: "app", files: [{ repository: "app", path: "compose.yml" }], services: ["manual"] },
    }));
    expect((await environments.plan(input)).services).toEqual(["manual"]);
    await expect(environments.adopt("fixture", { apply: true, corrections: f.corrections })).rejects.toMatchObject({ code: "recipe_conflict" });
    expect((await f.git("status", "--porcelain")).trim()).toBe("");
  } finally {
    if (previous === undefined) delete process.env.DEVHUB_RECIPE_DIR;
    else process.env.DEVHUB_RECIPE_DIR = previous;
  }
});
