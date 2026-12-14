import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { DevHubError } from "@devhub/contracts";
import { parseDocument } from "yaml";

export const COMPOSE_NAMES = ["compose.yml", "compose.yaml", "docker-compose.yml", "docker-compose.yaml"];
const FILE_LIMIT = 1024 * 1024;
export const SERVICE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;
const PATH = /^[\p{L}\p{N}._/@ -]+$/u;
const CONFIDENTIAL_INPUT = /(?:^|\/)\.env(?:\.|\/|$)/;

export function within(path: string, root: string): boolean {
  const tail = relative(root, path);
  return tail === "" || (!isAbsolute(tail) && tail !== ".." && !tail.startsWith(`..${sep}`));
}

export function regular(path: string): boolean {
  try { return lstatSync(path).isFile(); } catch { return false; }
}

export function readBounded(path: string): string {
  const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(file);
    if (!info.isFile() || info.size > FILE_LIMIT) throw new DevHubError("Metadata file is not a bounded regular file");
    const buffer = Buffer.alloc(info.size + 1);
    let size = 0;
    while (size < buffer.length) {
      const read = readSync(file, buffer, size, buffer.length - size, null);
      if (!read) break;
      size += read;
    }
    if (size > info.size) throw new DevHubError("Metadata file changed while it was inspected");
    return buffer.subarray(0, size).toString("utf8");
  } finally { closeSync(file); }
}

export function plain(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

/** Container labels and Make recipes are path hints rather than filesystem authority. */
export function composeFile(root: string, value: string, cwd = root): string | undefined {
  const file = resolve(cwd, value);
  const local = relative(root, file);
  if (!within(file, root) || !PATH.test(local) || local.split("/").includes(".git") || CONFIDENTIAL_INPUT.test(local)) return;
  try {
    if (regular(file) && realpathSync(file) === file) return file;
  } catch { /* unavailable file */ }
}

export function composeYaml(text: string): Record<string, unknown> {
  const invalid = (message: string): never => { throw new DevHubError(message); };
  let value: unknown;
  try {
    const doc = parseDocument(text, { uniqueKeys: true, prettyErrors: false, merge: true });
    if (doc.errors.length || doc.warnings.length) invalid("Compose metadata contains unsupported YAML");
    value = doc.toJS({ maxAliasCount: 40 });
  } catch {
    return invalid("Compose metadata contains unsupported YAML or exceeds its alias limit");
  }
  let count = 0;
  const seen = new Set<object>();
  const check = (node: unknown, depth: number) => {
    if (depth > 32 || ++count > 20000) invalid("Compose metadata exceeds safe structural limits");
    if (!node || typeof node !== "object") return;
    if (seen.has(node)) invalid("Compose metadata contains a cyclic structure");
    seen.add(node);
    for (const child of Object.values(node)) check(child, depth + 1);
    seen.delete(node);
  };
  check(value, 0);
  if (!plain(value)) return invalid("Compose metadata must be a YAML mapping");
  return value;
}

/**
 * Read Compose file flags from Makefile recipes and from simple variable assignments such as
 * `COMPOSE := docker compose -f $(LOCAL_DIR)/compose.yaml`. Only plain `NAME := value` variables are
 * expanded; anything else (functions, shell expansions) leaves the path unresolved and needs review.
 */
export function makeComposeFiles(text: string): string[][] {
  const groups: string[][] = [];
  const lines = text.replace(/\\\r?\n/g, " ").split(/\r?\n/);
  const variables = new Map<string, string>();
  for (const line of lines) {
    const assignment = /^([A-Za-z_][A-Za-z0-9_]*)\s*(?::=|::=|\?=|=)\s*(.*)$/.exec(line);
    if (assignment && !variables.has(assignment[1]!)) variables.set(assignment[1]!, assignment[2]!.trim());
  }
  const expand = (value: string) => {
    for (let depth = 0; depth < 5 && /\$[({]/.test(value); depth++) {
      value = value.replace(/\$[({]([A-Za-z_][A-Za-z0-9_]*)[)}]/g, (whole, name: string) => variables.get(name) ?? whole);
    }
    return value;
  };
  for (const line of lines) {
    const assignment = /^[A-Za-z_][A-Za-z0-9_]*\s*(?::=|::=|\?=|=)\s*(.*)$/.exec(line);
    if (!line.startsWith("\t") && !assignment) continue;
    const command = /^\s*[@+\-]*docker(?:\s+compose|\-compose)\s+([^;&|#]+)/.exec(expand(assignment ? assignment[1]! : line));
    if (!command) continue;
    const files: string[] = [];
    for (const flag of command[1]!.matchAll(/(?:^|\s)(?:-f\s+|--file(?:\s+|=))(?:"([^"]+)"|'([^']+)'|(\S+))/g)) {
      const path = flag[1] ?? flag[2] ?? flag[3]!;
      if (!PATH.test(path) || path.startsWith("-") || files.length === 12) { files.length = 0; break; }
      files.push(path);
    }
    if (files.length && !groups.some((previous) => JSON.stringify(previous) === JSON.stringify(files))) groups.push(files);
    if (groups.length === 12) break;
  }
  return groups;
}

function port(value: unknown): number | undefined {
  const number = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  return typeof number === "number" && Number.isInteger(number) && number > 0 && number <= 65535 ? number : undefined;
}

export type PublishedPort = { service: string; published: number; target: number };
export type PortLink = PublishedPort & { status: "confirmed" | "needs_confirmation"; evidence: string[] };

export function publishedPorts(service: string, entries: unknown): PublishedPort[] {
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((entry) => {
    if (plain(entry)) {
      const target = port(entry.target), published = port(entry.published);
      return target && published && (entry.protocol === undefined || entry.protocol === "tcp") ? [{ service, target, published }] : [];
    }
    if (typeof entry !== "string") return [];
    const match = /(?:^|:)(\d+):(\d+)(?:\/tcp)?$/.exec(entry);
    const target = port(match?.[2]), published = port(match?.[1]);
    return target && published ? [{ service, target, published }] : [];
  });
}

export function containerPorts(service: string, entries: unknown): PublishedPort[] {
  if (!plain(entries)) return [];
  return Object.entries(entries).flatMap(([key, bindings]) => {
    const target = port(/^(\d+)\/tcp$/.exec(key)?.[1]);
    if (!target || !Array.isArray(bindings)) return [];
    return bindings.flatMap((binding) => {
      const published = plain(binding) ? port(binding.HostPort) : undefined;
      return published ? [{ service, target, published }] : [];
    });
  });
}
