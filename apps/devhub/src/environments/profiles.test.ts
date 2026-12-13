import { test, expect } from "bun:test";
import { selectProfile } from "./profiles";
import { parseRecipe } from "./recipe";

const request = { feature: "fixture", project: "demo" };
const recipe = parseRecipe({
  version: 1, repositories: { app: { path: "/srv/demo", ref: "HEAD" } },
  compose: { repository: "app", files: [{ repository: "app", path: "compose.yml" }], services: ["api", "web", "worker"] },
  isolation: "dedicated", internet: ["web"], steps: [{ id: "suite", phase: "test", service: "api", argv: ["check"] }],
  routes: [{ path: "/", port: 3000, service: "web" }], idleMinutes: 45,
});

test("an omitted profile keeps the application selection and code reserves no runtime", () => {
  expect(selectProfile(recipe, request)).toBe(recipe);
  expect(selectProfile(recipe, { ...request, profile: "code" })).toMatchObject({
    idleMinutes: 45, compose: { services: [] }, routes: [], steps: [], resources: { cpus: 0, memoryMiB: 0 },
  });
  expect(() => selectProfile(recipe, { ...request, profile: "code", build: true })).toThrow("Code missions");
});

test("the tests profile retains only test services and private data, without publishing any origin", () => {
  const selected = selectProfile({ ...recipe, data: { postgres: "postgres:17" } }, { ...request, profile: "tests" });
  expect(selected).toMatchObject({ compose: { services: ["api"] }, bootstrapServices: ["postgres"], internet: [], routes: [] });
  expect(() => selectProfile({ ...recipe, steps: [] }, { ...request, profile: "tests" })).toThrow("test step");
  expect(() => selectProfile({ ...recipe, testServices: ["worker"] }, { ...request, profile: "tests" })).toThrow("every step");
  expect(() => selectProfile({ ...recipe, bootstrapServices: ["missing"] }, request)).toThrow("Bootstrap service");
});

test("starting a recipe with native commands needs operator consent, tests and code omit them", () => {
  const native = [{ service: "front", repository: "app", argv: ["bun", "dev"] }];
  expect(() => selectProfile({ ...recipe, native }, request)).toThrow("allow-native");
  expect(selectProfile({ ...recipe, native }, { ...request, profile: "tests" }).native).toBeUndefined();
  expect(selectProfile({ ...recipe, native }, { ...request, allowNative: true }).native).toEqual(native);
});
