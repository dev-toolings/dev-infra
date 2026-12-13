import { DevHubError, type CreateEnvironment, type Environment, type Recipe } from "@devhub/contracts";
import { recipeError } from "./recipe";

export const missionId = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/;

/** Git-only allocations also work for registered projects without a runtime recipe. */
export function codeRecipe(repositories: Recipe["repositories"], idleMinutes = 1440): Recipe {
  return {
    version: 1, repositories,
    compose: { repository: Object.keys(repositories)[0]!, files: [], profiles: [], services: [], vars: {}, secretFiles: {} },
    routes: [], steps: [], shared: { networks: [], volumes: [] }, isolation: "dedicated", capabilities: {}, internet: [],
    resources: { cpus: 0, memoryMiB: 0 }, idleMinutes, localFiles: [],
  };
}

export function selectProfile(source: Recipe, input: CreateEnvironment): Recipe {
  if (input.profile === "code") {
    if (input.build || input.allowNative) recipeError("Code missions do not start services or build images");
    return codeRecipe(source.repositories, source.idleMinutes);
  }
  let recipe = source;
  if (input.profile === "tests") {
    if (!source.steps.some((step) => step.phase === "test")) recipeError("A tests profile requires a test step");
    const data = Object.keys(source.data ?? {});
    const services = source.testServices ?? [...new Set([...source.steps.map((step) => step.service), ...source.bootstrapServices ?? []])];
    if (source.steps.some((step) => !services.includes(step.service) && !data.includes(step.service))) {
      recipeError("testServices must include every step service and its dependencies");
    }
    const selected = (list: string[] | undefined) => list?.filter((name) => services.includes(name) || data.includes(name));
    const compose = services.filter((name) => !data.includes(name));
    if (!compose.length) recipeError("A tests profile needs an application service for the tests");
    recipe = { ...source, routes: [], previewDomain: undefined, origins: undefined, native: undefined,
      compose: { ...source.compose, services: compose },
      internet: selected(source.internet)!, hostAccess: selected(source.hostAccess),
      dataClients: selected(source.dataClients), bootstrapServices: selected(source.bootstrapServices) };
  }
  if (recipe.native?.length && !input.allowNative) {
    throw new DevHubError("Review native commands and opt in with --allow-native on the operator CLI", "native_approval_required", 403);
  }
  const first = [...new Set([...Object.keys(recipe.data ?? {}), ...recipe.bootstrapServices ?? []])];
  if (first.length) {
    for (const step of recipe.steps) {
      if (["install", "migrate", "seed"].includes(step.phase) && !first.includes(step.service)) {
        recipeError(`Step ${step.id} needs a runner in bootstrapServices before the application starts`);
      }
    }
  }
  if (first.length && recipe.compose.services.length) {
    for (const name of first) {
      if (!recipe.compose.services.includes(name) && !Object.hasOwn(recipe.data ?? {}, name)) {
        recipeError(`Bootstrap service ${name} must be selected by the recipe`);
      }
    }
  }
  return first.length ? { ...recipe, bootstrapServices: first } : recipe;
}

export function handoff(env: Environment) {
  const { id, project, feature, mission, profile, host, observed, desired, operation, observationError, repos, preview, idle, lastCheck } = env;
  return { id, project, feature, mission, profile: profile ?? "application", host, observed, desired,
    operation, observationError, repos, preview, idle, lastCheck,
    retained: { branches: true, externalWorktrees: repos.filter((repo) => repo.external).map((repo) => repo.name),
      volumes: env.resources.volumes.map((volume) => volume.name), database: env.database } };
}
