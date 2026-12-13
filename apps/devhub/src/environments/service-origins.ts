import { DevHubError } from "@devhub/contracts";
import type { Environment, Recipe } from "@devhub/contracts";

/** The domain alias of a feature preview; the ID keeps features with the same name apart. */
export const previewHost = (env: Pick<Environment, "id" | "slug">, domain: string) => `${env.slug}-${env.id.slice(3, 11)}.${domain}`;

/** The HTTP port of the DevHub proxy that serves feature aliases. */
export function featureProxyPort(): number {
  const port = Number(process.env.DEVHUB_FEATURE_PROXY_PORT ?? 80);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new DevHubError("Invalid feature proxy port", "proxy_unavailable", 409);
  return port;
}

export function routeHostname(env: Pick<Environment, "slug" | "id">, recipe: Recipe, label: string): string {
  return `${label}-${env.slug}-${env.id.slice(3, 11)}.${recipe.previewDomain ?? "localhost"}`;
}

export function routeOrigin(env: Pick<Environment, "slug" | "id">, recipe: Recipe, label: string): string {
  const port = featureProxyPort();
  return `http://${routeHostname(env, recipe, label)}${port === 80 ? "" : `:${port}`}`;
}
