import { isIPv4 } from "node:net";
import { DevHubError } from "@devhub/contracts";
import type { Environment, Recipe } from "@devhub/contracts";

export function privateAddress(ip: unknown): ip is string {
  if (typeof ip !== "string" || !isIPv4(ip)) return false;
  const [a, b = 0] = ip.split(".").map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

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

/** Splits an `origins` value: a route host label, optionally followed by a path (`mercure/.well-known/mercure`). */
export function originTarget(value: string): { label: string; path: string } {
  const slash = value.indexOf("/");
  return slash < 0 ? { label: value, path: "" } : { label: value.slice(0, slash), path: value.slice(slash) };
}

/** The URL an `origins` value gives a service: the route origin, then the optional path. */
export function originUrl(env: Pick<Environment, "slug" | "id">, recipe: Recipe, value: string): string {
  const { label, path } = originTarget(value);
  return routeOrigin(env, recipe, label) + path;
}
