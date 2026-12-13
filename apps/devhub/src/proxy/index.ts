import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Executor, Project } from "@devhub/contracts";

export const proxyHost = (label: string) => `${label.replace(/_/g, "-")}.localhost`;
export type ProxySite = { host: string; upstream: string };
type ProxyRoute = { path: string; upstream: string };

/** A project answers on <id>.localhost; a feature writes its own site (environments/docker.ts syncDomain). */
export function proxySites(projects: Project[]): ProxySite[] {
  return projects.flatMap((project) => {
    const url = project.components.find((component) => component.url)?.url;
    if (!url) return [];
    const { hostname, host } = new URL(url);
    if (hostname !== "127.0.0.1" && hostname !== "localhost") return [];
    return [{ host: proxyHost(project.id), upstream: host }];
  });
}

function renderSite(host: string, lines: string[]): string {
  return [`http://${host} {`, "\tbind 127.0.0.1 ::1", ...lines.map((line) => `\t${line}`), "}", ""].join("\n");
}

export function renderSites(sites: ProxySite[]): string {
  return sites.map(({ host, upstream }) => renderSite(host, [`reverse_proxy ${upstream}`])).join("\n");
}

export function renderRoutedSite(host: string, routes: ProxyRoute[]): string {
  if (routes.length === 1 && routes[0]!.path === "/") return renderSites([{ host, upstream: routes[0]!.upstream }]);
  const paths = routes.filter(({ path }) => path !== "/").sort((a, b) => b.path.length - a.path.length || a.path.localeCompare(b.path));
  const lines = paths.flatMap(({ path, upstream }, index) => {
    const matcher = `@route${index}`;
    const patterns = path.endsWith("/") ? `${path}*` : `${path} ${path}/*`;
    return [`\t${matcher} path ${patterns}`, `\treverse_proxy ${matcher} ${upstream}`];
  });
  const fallback = routes.find(({ path }) => path === "/");
  return renderSite(host, ["route {", ...lines, fallback ? `\treverse_proxy ${fallback.upstream}` : "\trespond 404", "}"]);
}

/** Writes the sites Caddy imports, then reloads it when the proxy profile runs. */
export async function syncProxy(run: Executor, infraDir: string, projects: Project[]): Promise<{ sites: ProxySite[]; reloaded: boolean }> {
  const sites = proxySites(projects);
  writeFileSync(join(infraDir, "data", "caddy", "sites", "devhub.caddy"), renderSites(sites));
  const reload = await run(["docker", "exec", "infra-caddy", "caddy", "reload", "--config", "/etc/caddy/Caddyfile"], { timeoutMs: 30_000, maxOutputBytes: 64_000 });
  return { sites, reloaded: reload.code === 0 };
}
