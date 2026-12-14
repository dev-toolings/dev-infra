import { expect, test } from "bun:test";
import { parseRecipe } from "./recipe";

const base = (extra: Record<string, unknown> = {}) => ({
  version: 1, repositories: { app: { path: "/srv/app", ref: "main" } },
  compose: { repository: "app", files: [{ repository: "app", path: "compose.yml" }] }, ...extra,
});

test("isolation defaults to shared and hardened keeps only Docker default capabilities", () => {
  expect(parseRecipe(base())).toMatchObject({ isolation: "shared", capabilities: {}, internet: [] });
  expect(parseRecipe(base({ isolation: "hardened", capabilities: { db: ["CHOWN"] }, internet: ["api"] })))
    .toMatchObject({ isolation: "hardened", capabilities: { db: ["CHOWN"] }, internet: ["api"] });
  expect(() => parseRecipe(base({ isolation: "hardened", capabilities: { db: ["SYS_ADMIN"] } }))).toThrow("Invalid capability");
});

test("only shared isolation uses shared resources, only hardened takes capabilities", () => {
  expect(() => parseRecipe(base({ isolation: "dedicated", shared: { networks: ["dev-shared-net"] } }))).toThrow("Only the shared isolation level");
  expect(parseRecipe(base({ isolation: "dedicated", internet: ["api"] })).internet).toEqual(["api"]);
  expect(() => parseRecipe(base({ isolation: "shared", internet: ["api"] }))).toThrow("dedicated or hardened");
  expect(() => parseRecipe(base({ isolation: "sandbox" }))).toThrow("Invalid isolation");
});

test("dedicated recipes keep their bootstrap selection, clients, budget and private image pins on round trip", () => {
  const fields = { isolation: "dedicated", data: { postgres: "postgres:17-alpine", meilisearch: "getmeili/meilisearch:v1.22" },
    dataClients: ["api"], bootstrapServices: ["postgres"], testServices: ["api"],
    resources: { cpus: 1.5, memoryMiB: 512, pids: 120, budget: { cpus: 4, memoryMiB: 2048 } } };
  const recipe = parseRecipe(base(fields));
  expect(recipe).toMatchObject(fields);
  expect(parseRecipe(JSON.parse(JSON.stringify(recipe)))).toEqual(recipe);
  for (const bad of [{ data: { postgres: "postgres:latest" } }, { data: { postgres: "postgres" } }, { data: { mysql: "mysql:8" } },
    { resources: { pids: 0 } }, { resources: { budget: { cpus: -1 } } }, { bootstrapServices: ["db", "db"] }]) {
    expect(() => parseRecipe(base({ isolation: "dedicated", ...bad }))).toThrow();
  }
});

test("host labels identify separate routes, while origin variables must refer to a declared label", () => {
  const routes = ["api", "web"].map((host) => ({ host, service: host, path: "/", port: 8080 }));
  const origins = { web: { API_URL: "api" } };
  expect(parseRecipe(base({ routes, origins }))).toMatchObject({ routes, origins });
  expect(() => parseRecipe(base({ routes: [routes[0], routes[0]] }))).toThrow("unique");
  expect(() => parseRecipe(base({ routes, origins: { web: { API_URL: "missing" } } }))).toThrow("Unknown route host");
  expect(() => parseRecipe(base({ routes: [{ ...routes[0], host: "other.example" }] }))).toThrow("host");
});

test("native recipes reject paths outside the checkout and never run on the hardened profile", () => {
  const service = { service: "web", repository: "app", cwd: "apps/web", argv: ["bun", "dev"] };
  expect(parseRecipe(base({ native: [service] })).native?.[0]?.portVariable).toBe("PORT");
  expect(() => parseRecipe(base({ native: [{ ...service, cwd: "../other" }] }))).toThrow("checkout-relative");
  expect(() => parseRecipe(base({ native: [service], isolation: "hardened" }))).toThrow("Hardened isolation");
});

test("databaseUrlQuery needs private PostgreSQL and a plain query string", () => {
  const base = { version: 1, repositories: { app: { path: "/srv/app", ref: "main" } }, isolation: "dedicated",
    compose: { repository: "app", files: [{ repository: "app", path: "compose.yml" }], services: ["api"] } };
  expect(parseRecipe({ ...base, data: { postgres: "postgres:16-alpine" }, databaseUrlQuery: "serverVersion=16" }).databaseUrlQuery).toBe("serverVersion=16");
  expect(() => parseRecipe({ ...base, databaseUrlQuery: "serverVersion=16" })).toThrow("needs private PostgreSQL");
  expect(() => parseRecipe({ ...base, data: { postgres: "postgres:16-alpine" }, databaseUrlQuery: "a=b#c" })).toThrow();
  expect(parseRecipe({ ...base, data: { postgres: "postgres:16-alpine" } }).databaseUrlQuery).toBeUndefined();
});

test("an origin may append a path to its route URL, without dot segments or other characters", () => {
  const routes = ["api", "mercure"].map((host) => ({ host, service: host, path: "/", port: 8080 }));
  const origins = { api: { MERCURE_PUBLIC_URL: "mercure/.well-known/mercure", WEB: "api" } };
  expect(parseRecipe(base({ routes, origins })).origins).toEqual(origins);
  expect(() => parseRecipe(base({ routes, origins: { api: { HUB: "missing/.well-known/mercure" } } }))).toThrow("Unknown route host");
  expect(() => parseRecipe(base({ routes, origins: { api: { HUB: "mercure/../admin" } } }))).toThrow(". or ..");
  for (const value of ["mercure/hub?x=1", "mercure/a b", "Mercure/hub", "/hub"]) {
    expect(() => parseRecipe(base({ routes, origins: { api: { HUB: value } } }))).toThrow();
  }
});
