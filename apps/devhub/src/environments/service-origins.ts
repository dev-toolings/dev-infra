import type { Environment, Recipe } from "@devhub/contracts";
import { featureProxyPort } from "./docker";

export function routeHostname(env: Pick<Environment, "slug" | "id">, recipe: Recipe, label: string): string {
  return `${label}-${env.slug}-${env.id.slice(3, 11)}.${recipe.previewDomain ?? "localhost"}`;
}

export function routeOrigin(env: Pick<Environment, "slug" | "id">, recipe: Recipe, label: string): string {
  const port = featureProxyPort();
  return `http://${routeHostname(env, recipe, label)}${port === 80 ? "" : `:${port}`}`;
}
