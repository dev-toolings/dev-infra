import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, readdirSync, statSync, unlinkSync, rmdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { CHECKOUT_DIR } from "../paths";
import { DevHubError, type CatalogPort, type Component, type Detection, type DiscoveryPort, type Executor, type PlannedFile, type Preset, type Project, type ProjectInput, type SetupInput, type SetupPlan } from "@devhub/contracts";
import { COMPOSE_NAMES, SERVICE_NAME, composeFile, composeYaml, containerPorts, makeComposeFiles, plain, publishedPorts, readBounded, regular, within, type PortLink, type PublishedPort } from "./compose";
import { classifyManifests, parseMakeTargets } from "./manifests";
import { envFileKeys } from "../guard";

const PLAN_NS = "discovery-plans";
const PLAN_LIMIT = 100;
const PLAN_TTL_MS = 60 * 60_000;
const SKIP = new Set([".git", ".hg", ".svn", ".idea", ".vscode", "node_modules", "vendor", "build", "dist", "target", "coverage", ".next", ".cache", ".venv"]);
const MAKE_NAMES = ["GNUmakefile", "makefile", "Makefile"];
const PRESETS: Preset[] = [
  { id: "symfony-docker", name: "Symfony in Docker", description: "Adopt a detected Symfony project and its existing Docker configuration." },
  { id: "laravel-docker", name: "Laravel in Docker", description: "Adopt a detected Laravel project and its existing Docker configuration." },
  { id: "node-docker", name: "Node backend with native frontend", description: "Adopt detected Node and Vite components with existing runtime configuration." },
  { id: "compose-existing", name: "Existing Compose", description: "Adopt services from an existing Compose project." },
  { id: "native", name: "Native", description: "Adopt a project with known local development commands." },
  { id: "custom", name: "Custom", description: "Inspect and adopt supported existing project metadata." },
];
type Snapshot = { path: string; hash: string };
type StoredPlan = { plan: SetupPlan; snapshots: Snapshot[]; inputsHash: string; state: "ready" | "running" | "complete" | "failed"; owner?: string; claimToken?: string; project?: Project };
type ComposeData = { files: string[]; services: string[]; profiles: string[]; ports: PublishedPort[] };
type ContainerEvidence = { labels: Record<string, unknown>; ports: PublishedPort[] };
type ProjectMetadata = { stacks: string[]; compose?: ComposeData; makeTargets: string[]; components: Component[]; evidence: string[]; warnings: string[] };
export type DiscoveryEvidence = Detection & { evidence: string[]; portLinks: PortLink[] };
type ScanContext = { entries: number; warnings: string[]; detections: Detection[]; depth: number };

function fail(message: string, code = "invalid", status = 400): never { throw new DevHubError(message, code, status); }
function hash(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function safeError(error: unknown): string { return error instanceof DevHubError ? error.message : "Metadata could not be read safely"; }
function safeName(value: string): string { return value.trim().replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64) || "project"; }
function parseJson(text: string): unknown { try { return JSON.parse(text); } catch { return undefined; } }
// Same rule as NEW_ID in src/catalog/index.ts: refused at the preview, not only at --apply.
function validProjectId(id: string): boolean { return /^[a-z0-9][a-z0-9_-]{0,63}$/.test(id); }
function portFromUrl(value: string | undefined): number | undefined {
  if (!value) return undefined;
  try { const url = new URL(value); const n = Number(url.port || (url.protocol === "https:" ? 443 : 80)); return Number.isInteger(n) && n > 0 && n <= 65535 ? n : undefined; } catch { return undefined; }
}
function projectPorts(catalog: CatalogPort): Set<number> {
  const result = new Set<number>();
  const reserved = catalog.getRecord<number[]>("system", "reserved-ports");
  if (Array.isArray(reserved)) for (const value of reserved) if (Number.isInteger(value) && value > 0 && value < 65536) result.add(value);
  for (const project of catalog.listProjects()) for (const component of project.components) { const p = portFromUrl(component.url); if (p) result.add(p); }
  return result;
}
function processOwner(): string {
  try {
    const statText = readFileSync("/proc/self/stat", "utf8");
    const close = statText.lastIndexOf(")");
    const fields = statText.slice(close + 2).trim().split(/\s+/);
    const startTime = fields[19];
    const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    const namespace = statSync("/proc/self/ns/pid").ino.toString();
    if (close < 0 || !startTime || !/^\d+$/.test(startTime) || !/^[\da-f-]{36}$/i.test(bootId) || !/^\d+$/.test(namespace)) throw new Error();
    return `${process.pid}:${startTime}:${bootId}:${namespace}`;
  } catch { fail("Cannot establish a stable local process identity", "process_identity_unavailable", 503); }
}
function fingerprint(path: string): string {
  const st = lstatSync(path);
  if (st.isSymbolicLink()) return "symlink";
  return st.isDirectory() ? hash(gitKind(dirname(path))) : st.isFile() ? hash(readFileSync(path).toString("base64")) : "other";
}
function parseEnvControls(path: string): void {
  if (!regular(path)) return;
  for (const key of envFileKeys(readBounded(path))) {
    if (key.startsWith("COMPOSE_") && !["COMPOSE_PROJECT_NAME", "COMPOSE_PROFILES"].includes(key)) fail("Project .env contains an unsupported Compose control setting", "unsafe_environment", 409);
  }
}
function validateCommand(argv: string[]): void {
  const exact = (value: string[]) => argv.length === value.length && argv.every((x, i) => x === value[i]);
  if (exact(["docker", "context", "inspect", "--format", "json"]) || exact(["docker", "ps", "-a", "--format", "{{json .}}"] ) || exact(["ss", "-H", "-ltn"])) return;
  if (argv.length >= 3 && argv.length <= 502 && argv[0] === "docker" && argv[1] === "inspect" && argv.slice(2).every((id) => /^[a-fA-F0-9]{12,64}$/.test(id))) return;
  fail("Discovery attempted an unsupported inspection command", "unsafe_command", 403);
}
async function runReadOnly(run: Executor, argv: string[], cwd?: string) {
  validateCommand(argv);
  return run(argv, { cwd, timeoutMs: 5000, maxOutputBytes: 1024 * 1024 });
}
function composeFilesAt(dir: string): string[] {
  return COMPOSE_NAMES.flatMap((name) => composeFile(dir, name) ?? []);
}
function parseCompose(dir: string, files: string[], readControls: boolean): ComposeData | undefined {
  if (!files.length) return undefined;
  if (readControls) parseEnvControls(join(dir, ".env"));
  const services: string[] = []; const profiles = new Set<string>();
  const ports: PublishedPort[] = [];
  for (const file of files) {
    const data = composeYaml(readBounded(file));
    if (data.services === undefined) continue;
    if (!plain(data.services)) fail("Compose services metadata is invalid", "invalid", 400);
    for (const [name, raw] of Object.entries(data.services)) {
      if (!SERVICE_NAME.test(name) || !plain(raw)) continue;
      if (!services.includes(name)) services.push(name);
      if (Array.isArray(raw.profiles)) for (const profile of raw.profiles) if (typeof profile === "string" && SERVICE_NAME.test(profile)) profiles.add(profile);
      ports.push(...publishedPorts(name, raw.ports));
    }
  }
  if (!services.length) fail("Compose defines no supported services", "invalid", 400);
  return { files, services, profiles: [...profiles].sort(), ports };
}
function gitKind(dir: string): Detection["git"] {
  const dot = join(dir, ".git");
  try {
    const st = lstatSync(dot);
    if (st.isSymbolicLink()) return "none";
    if (st.isDirectory()) return "repository";
    if (!st.isFile() || st.size > 4096) return "none";
    const pointer = readFileSync(dot, "utf8");
    const match = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(pointer);
    if (!match || !/^(?:\.\.\/)+[^\0]+\/worktrees\/[^/]+$/.test(match[1]!)) return "none";
    // A worktree pointer is sufficient classification evidence. Never follow it.
    return "worktree";
  } catch { return "none"; }
}
function candidateDirectories(root: string, depth: number, ctx: ScanContext): string[] {
  const found: string[] = [];
  const visit = (dir: string, level: number) => {
    if (ctx.entries >= 5000) { if (!ctx.warnings.includes("Scan stopped at 5000 directory entries")) ctx.warnings.push("Scan stopped at 5000 directory entries"); return; }
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { ctx.warnings.push("Some approved paths could not be read"); return; }
    for (const ent of entries) {
      if (++ctx.entries > 5000) { if (!ctx.warnings.includes("Scan stopped at 5000 directory entries")) ctx.warnings.push("Scan stopped at 5000 directory entries"); return; }
      if (ent.isSymbolicLink() || SKIP.has(ent.name) || ent.name.startsWith(".")) continue;
      if (!ent.isDirectory()) continue;
      const child = join(dir, ent.name);
      if (isProtected(child)) continue;
      if (level < depth) visit(child, level + 1);
    }
    if (found.length < 100 && (gitKind(dir) !== "none" || ["package.json", "composer.json", "pyproject.toml", "go.mod", ...MAKE_NAMES].some((f) => regular(join(dir, f))) || composeFilesAt(dir).length)) found.push(dir);
  };
  visit(root, 0);
  if (found.length === 100) ctx.warnings.push("Scan stopped at 100 project detections");
  return found;
}
function isProtected(path: string): boolean {
  const configuredState = process.env.XDG_STATE_HOME && isAbsolute(process.env.XDG_STATE_HOME)
    ? join(process.env.XDG_STATE_HOME, "devhub") : join(homedir(), ".local", "state", "devhub");
  const candidates = [CHECKOUT_DIR, join(homedir(), ".local", "share", "devhub"), process.env.DEVHUB_DIR, configuredState].filter((x): x is string => Boolean(x));
  const target = resolve(path);
  return candidates.some((candidate) => { const protectedPath = resolve(candidate); return target === protectedPath || within(target, protectedPath); });
}
function projectMetadata(dir: string, labeled: string[][] = [], readControls = true): ProjectMetadata {
  let pkg: unknown, composer: unknown;
  if (regular(join(dir, "package.json"))) pkg = parseJson(readBounded(join(dir, "package.json")));
  if (regular(join(dir, "composer.json"))) composer = parseJson(readBounded(join(dir, "composer.json")));
  const stacks = classifyManifests(pkg, composer);
  for (const file of ["pyproject.toml", "go.mod"]) if (regular(join(dir, file))) stacks.push(file === "go.mod" ? "go" : "python");
  const makeName = MAKE_NAMES.find((name) => regular(join(dir, name)));
  const make = makeName ? readBounded(join(dir, makeName)) : "";
  const makeTargets = parseMakeTargets(make).targets;
  const alternatives = [...labeled.map((files) => ({ files, source: "container configuration label" }))];
  const warnings: string[] = [];
  for (const hints of makeComposeFiles(make)) {
    const files = hints.flatMap((path) => composeFile(dir, path) ?? []);
    if (files.length === hints.length) alternatives.push({ files, source: makeName! });
    else warnings.push("Compose file references in the Makefile need confirmation");
  }
  const defaults = composeFilesAt(dir);
  if (defaults.length) alternatives.push({ files: defaults, source: "conventional Compose filename" });
  const preferred = alternatives[0];
  if (preferred && alternatives.some((item) => JSON.stringify(item.files) !== JSON.stringify(preferred.files))) warnings.push("Compose file sources disagree; configuration needs confirmation");
  const compose = parseCompose(dir, preferred?.files ?? [], readControls);
  const evidence = alternatives.flatMap(({ files, source }) => files.map((file) => `${relative(dir, file)} from ${source}`));
  if (stacks.includes("nextjs")) evidence.push("Next.js dependency declared in package.json");
  const components: Component[] = [];
  if (compose) {
    components.push({ id: "compose", name: "Compose", kind: "compose", cwd: dir, compose: { files: compose.files.map((f) => relative(dir, f)), projectName: "", profiles: compose.profiles, services: compose.services }, dependsOn: [] });
  }
  if (plain(pkg)) {
    const scripts = plain(pkg.scripts) ? pkg.scripts : {};
    const scriptNames = Object.keys(scripts);
    const vite = stacks.includes("vite");
    const next = stacks.includes("nextjs");
    const frontend = vite || next;
    const script = frontend && scriptNames.includes("dev") ? "dev" : !vite && scriptNames.includes("start") ? "start" : undefined;
    if (script) components.push({ id: frontend ? "frontend" : "node", name: next ? "Next.js" : vite ? "Frontend" : "Node", kind: "native", cwd: dir, argv: ["bun", "run", script, ...(frontend ? ["--", "--port", "${PORT}"] : []), ...(vite ? ["--strictPort"] : [])], dependsOn: [], ...(frontend ? { url: "http://127.0.0.1:${PORT}" } : {}) });
  }
  return { stacks: [...new Set(stacks)], compose, makeTargets, components, evidence, warnings };
}
function workspaceDirectories(root: string, warnings: string[]): string[] {
  const manifest = join(root, "package.json");
  if (!regular(manifest)) return [];
  const data = parseJson(readBounded(manifest));
  const workspaces = plain(data) ? data.workspaces : undefined;
  const entries = plain(workspaces) ? workspaces.packages : workspaces;
  if (!Array.isArray(entries)) return [];
  const patterns = entries.slice(0, 100).flatMap((entry) => {
    if (typeof entry !== "string" || entry.length > 200 || entry.startsWith("/")) return [];
    const pattern = entry.replace(/^\.\//, "").replace(/\/$/, "");
    if (pattern.split("/").some((part) => !part || part === "." || part === "..")) return [];
    try { return [new Bun.Glob(pattern)]; } catch { return []; }
  });
  if (!patterns.length) return [];
  const directories: string[] = [];
  let visited = 0;
  const visit = (dir: string, depth: number) => {
    if (visited >= 5000 || directories.length >= 100 || depth > 8) return;
    let children;
    try { children = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of children) {
      if (++visited > 5000 || directories.length >= 100) return;
      if (!entry.isDirectory() || entry.name.startsWith(".") || SKIP.has(entry.name)) continue;
      const child = join(dir, entry.name);
      if (isProtected(child)) continue;
      if (regular(join(child, "package.json")) && patterns.some((pattern) => pattern.match(relative(root, child)))) directories.push(child);
      visit(child, depth + 1);
    }
  };
  visit(root, 1);
  if (visited >= 5000 || directories.length >= 100 || entries.length > 100) warnings.push("Workspace scan reached its configured entry limit");
  return directories;
}

function labeledComposition(root: string, { labels }: ContainerEvidence): { dir: string; files: string[] } | undefined {
  const workdir = labels["com.docker.compose.project.working_dir"] ?? root;
  const configured = labels["com.docker.compose.project.config_files"];
  if (typeof workdir !== "string" || !isAbsolute(workdir) || resolve(workdir) !== workdir || !within(workdir, root)) return;
  try { if (realpathSync(workdir) !== workdir || !lstatSync(workdir).isDirectory() || isProtected(workdir)) return; } catch { return; }
  if (typeof configured !== "string") return { dir: workdir, files: [] };
  const hints = configured.split(",").map((file) => file.trim());
  if (hints.length > 12 || hints.some((hint) => !hint)) return;
  const files = hints.flatMap((file) => composeFile(workdir, file) ?? []);
  if (files.length === hints.length) return { dir: workdir, files };
}

function describePorts(declared: PublishedPort[], observed: PublishedPort[], listeners: Set<number>): PortLink[] {
  const links = new Map<string, PortLink>();
  const key = ({ service, target, published }: PublishedPort) => `${service}:${published}:${target}`;
  const declaredKeys = new Set(declared.map(key)), observedKeys = new Set(observed.map(key));
  for (const port of [...declared, ...observed]) {
    const id = key(port);
    if (links.has(id)) continue;
    const inFile = declaredKeys.has(id);
    const inContainer = observedKeys.has(id);
    const alternatives = [...(inContainer ? declared : []), ...(inFile ? observed : [])];
    const disagree = alternatives.some((entry) => {
      const other = key(entry);
      return other !== id && (entry.published === port.published || entry.service === port.service && entry.target === port.target) &&
        (!inFile || !inContainer || !declaredKeys.has(other) || !observedKeys.has(other));
    });
    const evidence = [inFile ? "Compose port declaration" : "", inContainer ? "Docker container TCP binding" : "",
      listeners.has(port.published) ? "Local TCP listener" : ""].filter(Boolean);
    if (disagree) evidence.push("Compose and runtime port evidence needs confirmation");
    links.set(id, { ...port, status: inContainer && !disagree ? "confirmed" : "needs_confirmation", evidence });
  }
  return [...links.values()];
}
function stableInput(input: SetupInput): string { return JSON.stringify({ path: input.path, name: input.name, preset: input.preset, id: input.id, composeProjectName: input.composeProjectName }); }

export class Discovery implements DiscoveryPort {
  constructor(private readonly options: { catalog: CatalogPort; run: Executor }) {}
  private get catalog() { return this.options.catalog; }
  /** Local context check plus one batched inspect of every container's labels. */
  private async containerEvidence(): Promise<ContainerEvidence[]> {
    const context = await runReadOnly(this.options.run, ["docker", "context", "inspect", "--format", "json"]);
    let contexts: unknown;
    try { contexts = JSON.parse(context.stdout); } catch { fail("Docker context evidence is unavailable or malformed", "inspection_unavailable", 503); }
    if (context.code !== 0 || !Array.isArray(contexts) || contexts.length === 0 || !contexts.every((c) => plain(c) && plain(c.Endpoints) && plain(c.Endpoints.docker) && typeof c.Endpoints.docker.Host === "string" && c.Endpoints.docker.Host.startsWith("unix:///"))) fail("Docker context must use a local Unix socket", "unsafe_docker_context", 409);
    const ps = await runReadOnly(this.options.run, ["docker", "ps", "-a", "--format", "{{json .}}"]);
    if (ps.code !== 0) fail("Docker container identity inspection failed", "inspection_unavailable", 503);
    const ids: string[] = [];
    for (const line of ps.stdout.split(/\r?\n/).filter(Boolean)) { const row = parseJson(line); if (plain(row) && typeof row.ID === "string" && /^[a-fA-F0-9]{12,64}$/.test(row.ID)) ids.push(row.ID); }
    if (!ids.length) return [];
    const inspected = await runReadOnly(this.options.run, ["docker", "inspect", ...ids.slice(0, 500)]);
    if (inspected.code !== 0) fail("Docker container identity inspection failed", "inspection_unavailable", 503);
    const body = parseJson(inspected.stdout);
    if (!Array.isArray(body)) fail("Docker container identity inspection failed", "inspection_unavailable", 503);
    return body.flatMap((item) => {
      if (!plain(item) || !plain(item.Config) || !plain(item.Config.Labels)) return [];
      const labels = item.Config.Labels, service = labels["com.docker.compose.service"];
      const ports = typeof service === "string" && SERVICE_NAME.test(service) && plain(item.NetworkSettings) &&
        plain(item.State) && (item.State.Running === true || item.State.Status === "running") ? containerPorts(service, item.NetworkSettings.Ports) : [];
      return [{ labels, ports }];
    });
  }
  private async detect(path: string, labelCache: { value?: Promise<ContainerEvidence[]> } = {}, feature = false, probeLabels = true): Promise<DiscoveryEvidence> {
    const canonical = this.catalog.assertAllowedPath(path, true);
    const dir = realpathSync(canonical);
    const st = lstatSync(dir); if (!st.isDirectory() || st.isSymbolicLink()) fail("Scan path must be a regular approved directory", "invalid", 400);
    const warnings: string[] = [];
    const childEntries = readdirSync(dir, { withFileTypes: true });
    if (childEntries.length > 5000) warnings.push("Child project scan stopped at 5000 directory entries");
    const direct = childEntries.slice(0, 5000).filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && !SKIP.has(entry.name))
      .map((entry) => join(dir, entry.name)).filter((child) => !isProtected(child)).sort();
    const workspaces = workspaceDirectories(dir, warnings);
    const local = new Map([dir, ...new Set([...direct, ...workspaces])].map((path) => [path, projectMetadata(path, [], !feature)]));
    const git = gitKind(dir);
    const localCompose = [...local.values()].some((value) => value.compose);
    let containers: ContainerEvidence[] = [];
    if (localCompose || probeLabels) {
      try { containers = await (labelCache.value ??= this.containerEvidence()); }
      catch (error) {
        if (localCompose && !feature) throw error;
        warnings.push(safeError(error));
      }
    }
    const compositions = containers.flatMap((container) => {
      const selected = labeledComposition(dir, container);
      return selected ? [{ ...selected, container }] : [];
    });
    const directories = new Set([...local.keys(), ...compositions.map((entry) => entry.dir)]);
    const stacks = new Set<string>(), makeTargets = new Set<string>();
    const components: Component[] = [], evidence: string[] = [];
    const declared: PublishedPort[] = [], observed: PublishedPort[] = [];
    for (const path of directories) {
      const matching = compositions.filter((entry) => entry.dir === path);
      const labeledFiles = matching.flatMap((entry) => entry.files.length ? [entry.files] : []);
      const data = (!labeledFiles.length && local.get(path)) || projectMetadata(path, labeledFiles, !feature);
      for (const stack of data.stacks) stacks.add(stack);
      for (const target of data.makeTargets) makeTargets.add(target);
      const prefix = relative(dir, path);
      if (workspaces.includes(path)) evidence.push(`${prefix} from package.json workspaces`);
      evidence.push(...data.evidence.map((item) => prefix ? `${prefix}: ${item}` : item));
      warnings.push(...data.warnings.map((item) => prefix ? `${prefix}: ${item}` : item));
      if (data.compose) declared.push(...data.compose.ports);
      for (const component of data.components) {
        if (component.compose) {
          const identities = new Set<string>();
          for (const { files, container } of matching) {
            const name = container.labels["com.docker.compose.project"];
            if (typeof name !== "string") continue;
            if (["devhub", "dev-infra", "devhub-infra", "dev-shared-net"].includes(name) || name.startsWith("infra-")) fail("Protected DevHub Compose identity cannot be adopted", "unsafe_identity", 409);
            if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(name)) continue;
            identities.add(name);
            if (!files.length || JSON.stringify(files) === JSON.stringify(data.compose?.files)) observed.push(...container.ports);
          }
          if (identities.size === 1) component.compose.projectName = [...identities][0]!;
          else warnings.push(identities.size > 1 ? "Multiple existing Compose identities were found; provide composeProjectName to adopt explicitly" : "No existing Compose identity was confirmed; provide composeProjectName to adopt explicitly");
        }
        if (path === dir) components.push(component);
        else {
          const idPrefix = safeName(prefix).toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[^a-z0-9]+/, "") || "app";
          components.push({ ...component, id: `${idPrefix}-${component.id}`.slice(0, 64), name: `${basename(path)} ${component.name}` });
        }
      }
    }
    let listeners = new Set<number>();
    if (declared.length || observed.length) {
      try { listeners = await this.listeners(); } catch { warnings.push("Local TCP listener inventory is unavailable"); }
    }
    const portLinks = describePorts(declared, observed, listeners);
    if (portLinks.some((link) => link.status === "needs_confirmation")) warnings.push("Some Compose port links need confirmation");
    return {
      path: dir, name: basename(dir), git, stacks: [...stacks], makeTargets: [...makeTargets], components,
      composeFiles: [...new Set(components.flatMap((component) => component.compose?.files.map((file) => relative(dir, resolve(component.cwd, file))) ?? []))],
      warnings: [...new Set(warnings)], evidence: [...new Set(evidence)], portLinks,
    };
  }
  async scan(path: string, depth = 4): Promise<Detection[]> {
    if (!Number.isInteger(depth) || depth < 0 || depth > 8) fail("Scan depth must be between 0 and 8");
    const root = this.catalog.assertAllowedPath(path, true);
    const canonical = realpathSync(root); const st = lstatSync(canonical);
    if (!st.isDirectory() || st.isSymbolicLink()) fail("Scan path must be an approved directory", "invalid", 400);
    if (isProtected(canonical)) fail("Protected DevHub paths cannot be scanned", "path_denied", 403);
    const context: ScanContext = { entries: 0, warnings: [], detections: [], depth };
    const dirs = candidateDirectories(canonical, depth, context);
    const detections: Detection[] = [];
    const labelCache: { value?: Promise<ContainerEvidence[]> } = {};
    for (const dir of dirs.includes(canonical) ? dirs : [...dirs, canonical]) {
      try {
        const detection = await this.detect(dir, labelCache);
        if (dirs.includes(dir) || detection.composeFiles.length) detections.push(detection);
      }
      catch (error) {
        if (!dirs.includes(dir)) continue;
        try {
          const metadata = projectMetadata(dir);
          detections.push({ path: dir, name: basename(dir), git: gitKind(dir), stacks: metadata.stacks, composeFiles: metadata.compose?.files.map((file) => relative(dir, file)) ?? [], makeTargets: metadata.makeTargets, components: metadata.components, warnings: [safeError(error)] });
        } catch { detections.push({ path: dir, name: basename(dir), git: gitKind(dir), stacks: [], composeFiles: [], makeTargets: [], components: [], warnings: [safeError(error)] }); }
      }
    }
    if (context.warnings.length && detections.length) detections[0]!.warnings.push(...context.warnings);
    return detections;
  }
  async inspect(path: string): Promise<DiscoveryEvidence> { return this.detect(path); }
  async inspectFeatureInputs(path: string): Promise<DiscoveryEvidence> { return this.detect(path, {}, true); }
  presets(): Preset[] { return PRESETS.map((preset) => ({ ...preset })); }
  private async listeners(): Promise<Set<number>> {
    const result = await runReadOnly(this.options.run, ["ss", "-H", "-ltn"]);
    if (result.code !== 0) fail("Host listener inventory is unavailable", "inspection_unavailable", 503);
    const ports = new Set<number>();
    for (const match of result.stdout.matchAll(/:(\d+)(?:\s|$)/gm)) { const port = Number(match[1]); if (port > 0 && port < 65536) ports.add(port); }
    return ports;
  }
  async freePort(start: number): Promise<number> {
    const used = new Set([...await this.listeners(), ...projectPorts(this.catalog), 8040, 5175]);
    let port = start;
    while (used.has(port) && port < 65536) port++;
    if (port >= 65536) fail("No available project port", "port_unavailable", 409);
    return port;
  }
  async preview(input: SetupInput): Promise<SetupPlan> {
    if (!input || typeof input !== "object" || !PRESETS.some((p) => p.id === input.preset) || typeof input.name !== "string" || input.name.trim().length < 1 || input.name.length > 128) fail("Invalid setup input");
    const root = this.catalog.assertAllowedPath(input.path, true); const canonical = realpathSync(root);
    if (isProtected(canonical)) fail("Protected DevHub paths cannot be registered", "path_denied", 403);
    const detection = await this.detect(canonical, {}, false, input.preset !== "native");
    const id = input.id ?? safeName(input.name).toLowerCase();
    if (!validProjectId(id)) fail("Project ID must contain only lowercase letters, numbers, underscores, and hyphens");
    try { this.catalog.getProject(id); fail("Project ID is already registered", "conflict", 409); } catch (error) { if (!(error instanceof DevHubError) || error.code !== "not_found") throw error; }
    const preset = input.preset;
    if (preset === "symfony-docker" && !detection.stacks.includes("symfony")) fail("Symfony metadata was not detected", "unsupported_preset", 409);
    if (preset === "laravel-docker" && !detection.stacks.includes("laravel")) fail("Laravel metadata was not detected", "unsupported_preset", 409);
    if (preset === "node-docker" && !detection.stacks.includes("node")) fail("Node metadata was not detected", "unsupported_preset", 409);
    if (["symfony-docker", "laravel-docker", "node-docker", "compose-existing"].includes(preset) && !detection.composeFiles.length) fail("This preset requires an existing Compose configuration; no files were created", "manual_setup_required", 409);
    if (!detection.components.length) fail("No supported existing command or Compose service was found", "manual_setup_required", 409);
    let composeName = input.composeProjectName;
    const composeComponent = detection.components.find((c) => c.kind === "compose");
    if (composeComponent) {
      composeName ??= composeComponent.compose?.projectName;
      if (!composeName) fail("Compose project identity is ambiguous; provide composeProjectName explicitly", "compose_identity_required", 409);
      if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(composeName) || ["devhub", "dev-infra", "devhub-infra", "dev-shared-net"].includes(composeName) || composeName.startsWith("infra-")) fail("Compose project identity is reserved or invalid", "unsafe_identity", 409);
    }
    const files: PlannedFile[] = [];
    const components = detection.components.map((component) => {
      if (component.kind === "compose") return { ...component, compose: { ...component.compose!, projectName: composeName!, files: [...component.compose!.files] } };
      if (component.argv?.includes("${PORT}")) return component;
      return { ...component };
    });
    const listeners = await this.listeners();
    const reserved = projectPorts(this.catalog);
    const used = new Set([...listeners, ...reserved, 8040, 5175]);
    components.forEach((component, index) => {
      if (!component.argv?.includes("${PORT}")) return;
      let port = 5173;
      while (used.has(port) && port < 65536) port++;
      if (port >= 65536) fail("No available port for the frontend", "port_unavailable", 409);
      used.add(port);
      components[index] = { ...component, argv: component.argv!.map((arg) => arg === "${PORT}" ? String(port) : arg), url: `http://127.0.0.1:${port}` };
    });
    const project: ProjectInput = { id, name: input.name.trim(), root: canonical, components };
    const snapshots = this.snapshot(canonical, detection, files);
    const plan: SetupPlan = { id: randomUUID(), project: structuredClone(project), files: structuredClone(files), warnings: [...detection.warnings], createdAt: new Date().toISOString() };
    this.pruneExpiredPlans();
    if (this.catalog.listRecords<StoredPlan>(PLAN_NS).length >= PLAN_LIMIT) fail("Setup plan storage is full; remove old plans through the catalog before creating another", "plan_storage_full", 507);
    const stored: StoredPlan = { plan: structuredClone(plan), snapshots, inputsHash: hash(stableInput({ ...input, path: canonical })), state: "ready" };
    try { this.catalog.putRecord(PLAN_NS, plan.id, stored); }
    catch { fail("Unable to store setup plan in the catalog", "plan_storage_failed", 507); }
    return structuredClone(plan);
  }
  /** Plans are short-lived approvals: anything not being applied expires after an hour. */
  private pruneExpiredPlans(): void {
    const cutoff = Date.now() - PLAN_TTL_MS;
    for (const stored of this.catalog.listRecords<StoredPlan>(PLAN_NS)) {
      const created = Date.parse(stored?.plan?.createdAt ?? "");
      if (stored?.plan?.id && stored.state !== "running" && (!Number.isFinite(created) || created < cutoff)) {
        try { this.catalog.deleteRecord(PLAN_NS, stored.plan.id); } catch { /* a concurrent writer may have removed it */ }
      }
    }
  }
  private snapshot(root: string, detection: Detection, files: PlannedFile[]): Snapshot[] {
    const paths = new Set<string>();
    const add = (p: string) => paths.add(resolve(root, p));
    const directories = new Set([root, ...detection.components.map((component) => component.cwd)]);
    for (const directory of directories) {
      for (const name of [".git", "package.json", "composer.json", "pyproject.toml", "go.mod", "Makefile", "makefile", "GNUmakefile", ".env", ...COMPOSE_NAMES]) {
        const path = join(directory, name);
        if (existsSync(path)) paths.add(resolve(path));
      }
    }
    for (const file of detection.composeFiles) add(file);
    for (const path of files) add(path.path);
    return [...paths].map((path) => ({ path, hash: existsSync(path) ? fingerprint(path) : "absent" }));
  }
  async apply(planId: string): Promise<Project> {
    const stored = this.catalog.getRecord<StoredPlan>(PLAN_NS, planId);
    if (!stored || stored.plan.id !== planId) fail("Setup plan is unknown or expired", "plan_not_found", 404);
    if (stored.state === "complete" && stored.project) return structuredClone(stored.project);
    if (stored.state !== "ready") fail("Setup plan cannot be replayed after an interrupted or failed apply; create a new preview", "plan_unavailable", 409);
    if (!(Date.parse(stored.plan.createdAt) > Date.now() - PLAN_TTL_MS)) { this.markFailed(planId, stored); fail("Setup plan expired; create a new preview", "plan_expired", 409); }
    const owner = processOwner(); const claimToken = randomUUID();
    const claimed = this.catalog.updateRecord<StoredPlan>(PLAN_NS, planId, (current) => {
      if (!current || current.state !== "ready") return current ?? stored;
      return { ...current, state: "running", owner, claimToken };
    });
    if (claimed.state !== "running" || claimed.claimToken !== claimToken) fail("Setup plan is already being applied", "plan_unavailable", 409);
    const current = claimed;
    const root = this.catalog.assertAllowedPath(current.plan.project.root, true);
    for (const file of current.plan.files) {
      const target = resolve(root, file.path);
      if (!within(target, root) || target === root) { this.markFailed(planId, current); fail("Planned file path escapes the approved project root", "unsafe_path", 409); }
      if (existsSync(target)) { this.markFailed(planId, current); fail("A planned file already exists; no files were overwritten", "file_conflict", 409); }
    }
    this.revalidate(current, root);
    const listeners = await this.listeners();
    const reserved = projectPorts(this.catalog);
    for (const component of current.plan.project.components) {
      const port = portFromUrl(component.url);
      if (port && (listeners.has(port) || reserved.has(port))) { this.markFailed(planId, current); fail("A planned project port is no longer available", "port_conflict", 409); }
    }
    let already: Project | undefined;
    try { already = this.catalog.getProject(current.plan.project.id); } catch (error) { if (!(error instanceof DevHubError) || error.code !== "not_found") throw error; }
    if (already) { this.markFailed(planId, current); fail("Project ID is already registered", "conflict", 409); }
    const createdFiles: Array<{ path: string; dev: number; ino: number }> = [];
    const createdDirs: string[] = [];
    try {
      for (const file of current.plan.files) this.createExclusive(root, file, createdFiles, createdDirs);
    } catch (error) {
      this.rollback(createdFiles, createdDirs); this.markFailed(planId, current); throw error;
    }
    let project: Project;
    try { project = this.catalog.createProject(structuredClone(current.plan.project)); }
    catch (error) {
      try {
        const registered = this.catalog.getProject(current.plan.project.id);
        if (registered && registered.id === current.plan.project.id && registered.root === current.plan.project.root
          && registered.name === current.plan.project.name && JSON.stringify(registered.components) === JSON.stringify(current.plan.project.components)) {
          this.markComplete(planId, current, registered); return registered;
        }
      } catch (readError) {
        if (!(readError instanceof DevHubError) || readError.code !== "not_found") {
          this.markUncertain(planId, current);
          fail(`Project registration outcome is uncertain; created files were preserved (${safeError(readError)})`, "registration_uncertain", 503);
        }
      }
      this.rollback(createdFiles, createdDirs); this.markFailed(planId, current); throw error;
    }
    try { this.markComplete(planId, current, project); }
    catch { fail("Project was registered, but plan completion could not be recorded; files were preserved", "registration_uncertain", 503); }
    return structuredClone(project);
  }
  private revalidate(stored: StoredPlan, root: string): void {
    for (const snapshot of stored.snapshots) {
      if (!within(snapshot.path, root)) fail("Setup plan contains a path outside its project root", "stale_plan", 409);
      let actual = "absent";
      try { actual = fingerprint(snapshot.path); if (actual === "symlink") fail("Setup plan path became a symlink", "stale_plan", 409); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      if (actual !== snapshot.hash) fail("Setup plan is stale; metadata changed after preview", "stale_plan", 409);
    }
  }
  private createExclusive(root: string, file: PlannedFile, createdFiles: Array<{ path: string; dev: number; ino: number }>, createdDirs: string[]): void {
    const target = resolve(root, file.path);
    if (!within(target, root) || target === root) fail("Planned file path escapes the approved project root", "unsafe_path", 409);
    this.catalog.assertAllowedPath(target, false);
    let parent = dirname(target); const missing: string[] = [];
    while (!existsSync(parent)) { missing.unshift(parent); parent = dirname(parent); if (!within(parent, root)) fail("Planned directory escapes project root", "unsafe_path", 409); }
    for (let cursor = root; within(cursor, parent); cursor = join(cursor, relative(cursor, parent).split(sep)[0] ?? "")) {
      const st = lstatSync(cursor); if (st.isSymbolicLink() || !st.isDirectory()) fail("Planned path has an unsafe ancestor", "unsafe_path", 409);
      if (cursor === parent) break;
    }
    for (const dir of missing) { mkdirSync(dir); createdDirs.push(dir); }
    let fd: number;
    try { fd = openSync(target, "wx", 0o600); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") fail("A planned file already exists; no files were overwritten", "file_conflict", 409); throw error; }
    try { const st = fstatSync(fd); createdFiles.push({ path: target, dev: st.dev, ino: st.ino }); writeFileSync(fd, file.content, "utf8"); }
    finally { closeSync(fd); }
  }
  private rollback(files: Array<{ path: string; dev: number; ino: number }>, dirs: string[]): void {
    for (const file of [...files].reverse()) try { const st = lstatSync(file.path); if (st.isFile() && !st.isSymbolicLink() && st.dev === file.dev && st.ino === file.ino) unlinkSync(file.path); } catch {}
    for (const dir of [...dirs].reverse()) try { if (lstatSync(dir).isDirectory() && readdirSync(dir).length === 0) rmdirSync(dir); } catch {}
  }
  private markFailed(id: string, stored: StoredPlan): void { try { this.catalog.updateRecord<StoredPlan>(PLAN_NS, id, (current) => ({ ...(current ?? stored), state: "failed" })); } catch {} }
  private markUncertain(id: string, stored: StoredPlan): void { try { this.catalog.updateRecord<StoredPlan>(PLAN_NS, id, (current) => ({ ...(current ?? stored), state: "failed" })); } catch {} }
  private markComplete(id: string, stored: StoredPlan, project: Project): void { this.catalog.updateRecord<StoredPlan>(PLAN_NS, id, (current) => ({ ...(current ?? stored), state: "complete", project: structuredClone(project) })); }
}
