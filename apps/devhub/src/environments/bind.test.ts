import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Catalog } from "../catalog";
import { CHECKOUT_DIR } from "../paths";
import { execCommand } from "../runtime/executor";
import { Environments } from "./index";
import { readRecipe } from "./recipe";

const template = join(CHECKOUT_DIR, "data/examples/adminer.v1.json");
let root: string, app: string, recipes: string, catalog: Catalog, environments: Environments;
const previous = process.env.DEVHUB_RECIPE_DIR;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "devhub-bind-"));
  app = join(root, "shop");
  recipes = join(root, "recipes");
  process.env.DEVHUB_RECIPE_DIR = recipes;
  mkdirSync(app);
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", ...args],
      { cwd: app, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
    if (result.exitCode) throw new Error(result.stderr.toString());
  };
  git("init", "--initial-branch=main");
  writeFileSync(join(app, "compose.yml"), "services: {}\n");
  git("add", "compose.yml");
  git("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "compose");
  const stateDir = join(root, "state"), infraDir = join(root, "infra");
  catalog = new Catalog({ stateDir, infraDir });
  catalog.addRoot(app);
  environments = new Environments({ catalog, run: execCommand, stateDir, infraDir });
});

afterEach(() => {
  if (previous === undefined) delete process.env.DEVHUB_RECIPE_DIR;
  else process.env.DEVHUB_RECIPE_DIR = previous;
  catalog.close();
  rmSync(root, { recursive: true, force: true });
});

test("preview maps only the local checkout, apply creates a private v1 recipe exactly once", async () => {
  const preview = await environments.bindRecipe("shop", template, { app }, false);
  expect(preview.repositories).toMatchObject([{ name: "app", path: app, ref: "HEAD" }]);
  expect(preview.repositories[0]!.sha).toMatch(/^[a-f0-9]{40,64}$/);
  expect(JSON.stringify(preview)).not.toContain("argv");
  expect(existsSync(recipes)).toBe(false);
  const result = await environments.bindRecipe("shop", template, { app }, true);
  expect(result).toEqual({ ...preview, applied: true });
  expect(statSync(result.path).mode & 0o777).toBe(0o600);
  expect(readRecipe(recipes, "shop").repositories.app!.path).toBe(app);
  const stored = readFileSync(result.path, "utf8");
  await expect(environments.bindRecipe("shop", template, { app }, true)).rejects.toMatchObject({ code: "recipe_conflict" });
  expect(readFileSync(result.path, "utf8")).toBe(stored);
  expect(environments.list()).toEqual([]);
});

test("binding rejects missing, unknown or unapproved repositories without publishing a recipe", async () => {
  for (const paths of [{}, { app, extra: app }, { app: root }]) {
    await expect(environments.bindRecipe("shop", template, paths as Record<string, string>, true)).rejects.toThrow();
  }
  expect(existsSync(recipes)).toBe(false);
});

test("binding checks the committed ref and file, even when an untracked file exists", async () => {
  const file = join(root, "template.json");
  const data = JSON.parse(readFileSync(template, "utf8"));
  data.repositories.app.ref = "missing";
  writeFileSync(file, JSON.stringify(data));
  await expect(environments.bindRecipe("shop", file, { app }, true)).rejects.toThrow("Cannot resolve");
  data.repositories.app.ref = "main";
  data.compose.files[0].path = "untracked.yml";
  writeFileSync(join(app, "untracked.yml"), "services: {}");
  writeFileSync(file, JSON.stringify(data));
  await expect(environments.bindRecipe("shop", file, { app }, true)).rejects.toThrow("Missing Compose file");
  expect(existsSync(recipes)).toBe(false);
});

test("the handoff refuses shared resources, machine-specific inputs and untestable recipes", async () => {
  const file = join(root, "template.json");
  const data = JSON.parse(readFileSync(template, "utf8"));
  for (const extra of [{ isolation: "shared" }, { internet: ["app"] }, { steps: [] }, { routes: [] },
    { compose: { ...data.compose, vars: { VALUE: "not-portable" } } },
    { compose: { ...data.compose, services: ["db"] } }]) {
    writeFileSync(file, JSON.stringify({ ...data, ...extra }));
    await expect(environments.bindRecipe("shop", file, { app }, true)).rejects.toMatchObject({ code: "invalid_recipe" });
  }
  expect(existsSync(recipes)).toBe(false);
});
