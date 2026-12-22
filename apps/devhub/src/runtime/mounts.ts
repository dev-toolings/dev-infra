import { lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { CHECKOUT_DIR } from "../paths";
import { DevHubError } from "@devhub/contracts";

/** Subset of `docker compose config --format json` used by the mount policy. */
export type ComposeModel = {
  services?: Record<string, { volumes?: Array<string | { type?: string; source?: string; read_only?: boolean }>; env_file?: unknown } | undefined>;
  volumes?: Record<string, { name?: string; external?: boolean; driver_opts?: Record<string, unknown> } | null>;
};

const within = (path: string, root: string) => { const rel = relative(root, path); return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`)); };
const refuse = (message: string) => new DevHubError(message, "unsafe_compose", 403);
/** Where a symlink points, one step at a time. macOS cannot resolve a path that ends on a socket (EOPNOTSUPP). */
function linkTarget(path: string): string | undefined {
  try { return lstatSync(path).isSymbolicLink() ? resolve(realpathSync(dirname(path)), readlinkSync(path)) : undefined; } catch { return undefined; }
}
/** Resolve symlinks of the longest existing prefix so aliases of protected paths are caught. */
function canonicalHostPath(path: string, links = 40): string {
  const absolute = resolve(path);
  let prefix = absolute; const rest: string[] = [];
  while (true) {
    try { return join(realpathSync(prefix), ...rest); } catch {
      const target = links > 0 ? linkTarget(prefix) : undefined;
      if (target) return canonicalHostPath(join(target, ...rest), links - 1);
      const parent = resolve(prefix, "..");
      if (parent === prefix) return absolute;
      rest.unshift(prefix.slice(parent.length + (parent.endsWith(sep) ? 0 : 1))); prefix = parent;
    }
  }
}
/** Same file under another name: a hard link, or another case on a case-insensitive disk. */
function sameFile(a: string, b: string): boolean {
  try { const left = statSync(a), right = statSync(b); return left.dev === right.dev && left.ino === right.ino; } catch { return false; }
}
export function sharedVolumeName(name: string): boolean {
  return /^(?:dev-infra|devhub|devhub-infra)_/.test(name) || /(?:^|_)infra_(?:postgres|mysql|mariadb|redis|meili|mailpit|rabbitmq)(?:_[a-z0-9_]+)?_data$/.test(name);
}
export function protectedHostPaths(stateDir: string): string[] {
  // Docker storage roots back every named volume, including the shared infra volumes, so they are protected as a whole.
  const home = resolve(process.env.HOME || homedir());
  return ["/var/run/docker.sock", "/run/docker.sock", join(home, ".orbstack/run/docker.sock"), join(home, ".docker/run/docker.sock"), "/var/lib/docker", "/var/lib/containerd", join(home, ".local/share/docker"), CHECKOUT_DIR, stateDir, process.env.DEVHUB_DIR, join(resolve(process.env.HOME || homedir()), ".local/share/devhub")]
    .filter((x): x is string => !!x).flatMap((p) => [...new Set([resolve(p), join(canonicalHostPath(dirname(p)), basename(p)), canonicalHostPath(p)])]);
}
/**
 * Project code is trusted, but shared DevHub data, the Docker socket and DevHub state must never be
 * mounted into project containers, whether by bind mount, symlink alias, external volume or a
 * local-driver volume whose device points at a protected host path.
 */
/** The start script of a managed stack: the one DevHub file a container may see, and only read-only. */
export const managedEntry = (stateDir: string, projectId: string) => join(stateDir, "imports", projectId, "build", "entry.sh");

export function assertSharedDataUntouched(model: ComposeModel, services: string[], stateDir: string, entry?: string): void {
  const protectedPaths = protectedHostPaths(stateDir);
  const hostPathProtected = (path: string) => { const real = canonicalHostPath(path); return protectedPaths.some((p) => within(real, p) || within(p, real) || sameFile(real, p)); };
  for (const [key, volume] of Object.entries(model.volumes ?? {})) {
    const name = typeof volume?.name === "string" ? volume.name : key;
    if (sharedVolumeName(name)) throw refuse("Project Compose files cannot use shared DevHub volumes");
    const device = volume?.driver_opts?.device;
    if (device !== undefined && (typeof device !== "string" || !isAbsolute(device) || hostPathProtected(device))) throw refuse("Project volumes cannot bind the Docker socket or DevHub data");
  }
  for (const service of services) for (const mount of model.services?.[service]?.volumes ?? []) {
    const source = typeof mount === "string" ? mount.split(":")[0]! : typeof mount?.source === "string" ? mount.source : "";
    const type = typeof mount === "string" ? (source.startsWith("/") || source.startsWith(".") ? "bind" : "volume") : mount?.type;
    if (type === "volume" && source && sharedVolumeName(model.volumes?.[source]?.name ?? source)) throw refuse("Project Compose files cannot use shared DevHub volumes");
    const readOnly = typeof mount === "string" ? mount.endsWith(":ro") : mount?.read_only === true;
    if (type === "bind" && isAbsolute(source) && !(source === entry && readOnly) && hostPathProtected(source)) throw refuse("Project Compose files cannot mount the Docker socket or DevHub data");
  }
}
