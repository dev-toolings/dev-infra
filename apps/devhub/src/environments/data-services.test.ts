import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Recipe } from "@devhub/contracts";
import { privateDataSecrets, removePrivateData, renderPrivateData } from "./data-services";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "devhub-private-data-")));
  roots.push(root);
  const recipe = { isolation: "dedicated", data: { postgres: "postgres:17-alpine", redis: "redis:7" } } as Recipe;
  return { root, recipe };
}

test("retries keep the credentials while different feature directories get distinct credentials", () => {
  const first = fixture(), second = fixture();
  const a = renderPrivateData(first.recipe, first.root), b = renderPrivateData(second.recipe, second.root);
  expect(a.files).toHaveLength(2);
  expect(a.files.every((path) => (statSync(path).mode & 0o777) === 0o600)).toBe(true);
  expect(statSync(join(first.root, "private-data")).mode & 0o777).toBe(0o700);
  expect(privateDataSecrets(first.root).every((value) => !privateDataSecrets(second.root).includes(value))).toBe(true);
  expect(renderPrivateData(first.recipe, first.root).links.DATABASE_URL === a.links.DATABASE_URL).toBe(true);
  expect(a.links.DATABASE_URL !== b.links.DATABASE_URL).toBe(true);
  removePrivateData(first.root);
  removePrivateData(first.root);
  expect(existsSync(join(first.root, "private-data"))).toBe(false);
  expect(privateDataSecrets(second.root)).toHaveLength(2);
});

test("private data requires isolated, explicitly versioned images", () => {
  const { root, recipe } = fixture();
  expect(() => renderPrivateData({ ...recipe, isolation: "shared" }, root)).toThrow("require dedicated or hardened isolation");
  for (const image of ["redis", "redis:latest", "redis:7 latest", "redis:edge"]) {
    expect(() => renderPrivateData({ ...recipe, data: { redis: image } }, root)).toThrow("requires a versioned image");
  }
  expect(existsSync(join(root, "private-data"))).toBe(false);
});

test("a recipe query such as Doctrine's serverVersion reaches DATABASE_URL and DB_URL only when asked", () => {
  const plain = fixture(), doctrine = fixture();
  doctrine.recipe.databaseUrlQuery = "serverVersion=17&charset=utf8";
  const without = renderPrivateData(plain.recipe, plain.root).links, withQuery = renderPrivateData(doctrine.recipe, doctrine.root).links;
  expect(without.DATABASE_URL).toMatch(/@postgres:5432\/devhub$/);
  expect(withQuery.DATABASE_URL).toMatch(/@postgres:5432\/devhub\?serverVersion=17&charset=utf8$/);
  expect(withQuery.DB_URL).toBe(withQuery.DATABASE_URL);
  expect(withQuery.REDIS_URL).not.toContain("serverVersion");
});
