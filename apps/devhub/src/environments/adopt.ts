import { createHash, randomUUID } from "node:crypto";
import { createReadStream, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { DevHubError, type AdoptionPreview, type CatalogPort, type DataService, type Environment, type Executor, type Project, type Recipe } from "@devhub/contracts";
import { Discovery, type DiscoveryEvidence } from "../discovery";
import { composeFile, composeYaml, plain, readBounded, regular, SERVICE_NAME, within } from "../discovery/compose";
import { gitRun } from "../git";
import { renderCompose } from "./compose";
import { emptyResources, hostExecutor } from "./docker";
import { parseRecipe, recipeError } from "./recipe";

const NAMESPACE = "adopted-recipes";
const CORRECTION_KEYS = ["compose", "routes", "data", "dataClients", "bootstrapServices", "testServices", "steps", "origins"];
const DATA_SERVICES: DataService[] = ["postgres", "redis", "rabbitmq", "meilisearch", "mailpit"];
const SECRET_KEY = /(?:PASSWORD|PASSWD|SECRET|TOKEN|API_KEY|PRIVATE_KEY)(?:_FILE)?$/i;
const CREDENTIAL_URL = /[a-z][a-z0-9+.-]*:\/\/[^/\s@]+:[^/\s@]+@/i;
const PRIVATE_PATH = /(?:^|\/)\.env(?:\.|\/|$)/;
type Options = { catalog: CatalogPort; run: Executor; stateDir: string };
type AdoptionRecord = { createdAt: string; recipe: Recipe };
type Service = Record<string, unknown>;

export function adoptedRecipe(catalog: CatalogPort, project: string): Recipe | undefined {
  const record = catalog.getRecord<AdoptionRecord>(NAMESPACE, project);
  if (!record) return;
  try {
    const registered = catalog.getProject(project);
    if (registered.createdAt === record.createdAt && registered.root === record.recipe.repositories.app?.path) return record.recipe;
  } catch (error) {
    if (!(error instanceof DevHubError) || error.code !== "not_found") throw error;
  }
}

function object(value: unknown, fields: string[], label: string): Record<string, unknown> {
  if (!plain(value) || Object.keys(value).some((key) => !fields.includes(key))) recipeError(`Invalid or unknown field in ${label}`);
  return value;
}

function names(value: unknown, label: string, maximum = 64): string[] {
  if (!Array.isArray(value) || value.length > maximum || !value.every((item) => typeof item === "string" && item.trim() && item.length <= 4096) || new Set(value).size !== value.length) {
    return recipeError(`Invalid ${label}`);
  }
  return value as string[];
}

function readCorrections(path: string | undefined): Record<string, unknown> {
  if (path === undefined) return {};
  const file = resolve(path);
  const info = (() => { try { return lstatSync(file); } catch { return recipeError("Cannot read adoption corrections"); } })();
  if (!info.isFile() || info.nlink !== 1 || info.size > 128 * 1024 || realpathSync(file) !== file || PRIVATE_PATH.test(file)) {
    recipeError("Adoption corrections must be a regular, non-private JSON file up to 128 KiB");
  }
  let value: unknown;
  try { value = JSON.parse(readFileSync(file, "utf8")); } catch { recipeError("Invalid adoption corrections JSON"); }
  return object(value, CORRECTION_KEYS, "adoption corrections");
}

function git(run: Executor, root: string, args: string[]) {
  return gitRun(run, ["-C", root, ...args], { timeoutMs: 10_000, maxOutputBytes: 4096 });
}

async function committedHead(run: Executor, root: string): Promise<string | undefined> {
  try { lstatSync(join(root, ".git")); } catch { return; }
  const [location, commit] = await Promise.all([
    git(run, root, ["rev-parse", "--show-toplevel"]),
    git(run, root, ["rev-parse", "--verify", "HEAD^{commit}"]),
  ]);
  if (location.code === 0 && location.stdout.trim() === root && commit.code === 0 && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit.stdout.trim())) return commit.stdout.trim();
}

/** Git object IDs prove a regular input matches the approved commit, including staged or ignored changes. */
async function committedPath(run: Executor, root: string, sha: string, path: string, requireFile = false): Promise<void> {
  const local = relative(root, path);
  if (!within(path, root) || PRIVATE_PATH.test(local) || local.split("/").includes(".git") || realpathSync(path) !== path) {
    recipeError("Compose input path is outside the approved checkout or references a private file");
  }
  const info = lstatSync(path);
  if (!info.isFile() && (!info.isDirectory() || requireFile)) recipeError("Compose input must be a regular checkout file or directory");
  if (!local) return;
  const object = await git(run, root, ["rev-parse", "--verify", `${sha}:${local}`]);
  if (object.code !== 0 || !/^[a-f0-9]{40,64}$/.test(object.stdout.trim())) recipeError("Compose input is absent from the approved Git commit");
  if (info.isFile()) {
    const digest = createHash(sha.length === 40 ? "sha1" : "sha256").update(`blob ${info.size}\0`);
    for await (const chunk of createReadStream(path)) digest.update(chunk);
    if (digest.digest("hex") !== object.stdout.trim()) recipeError("Compose input differs from the approved Git commit");
  }
}

function registeredCompose(root: string, project: Project): { files: string[]; profiles: string[]; services: string[] }[] {
  return project.components.flatMap((component) => {
    const entry = component.compose;
    if (!entry || entry.managed || !entry.files.length) return [];
    const files = entry.files.map((file) => relative(root, resolve(component.cwd, file)));
    if (files.some((file) => !composeFile(root, file))) return [];
    return [{ files, profiles: entry.profiles, services: entry.services }];
  });
}

function selectedFiles(root: string, discovered: DiscoveryEvidence, registered: ReturnType<typeof registeredCompose>): string[][] {
  const found = discovered.components.flatMap((component) => component.compose ? [component.compose.files.map((file) => relative(root, resolve(component.cwd, file)))] : []);
  return [...new Map([...registered.map(({ files }) => files), ...found].map((files) => [JSON.stringify(files), files])).values()];
}

function composition(root: string, files: string[]): {
  services: Map<string, Service>; documents: Record<string, unknown>[];
} {
  const services = new Map<string, Service>(), documents: Record<string, unknown>[] = [];
  for (const local of files) {
    if (isAbsolute(local) || local.split("/").some((part) => !part || part === "." || part === "..")) recipeError("Compose files must be checkout-relative paths");
    const file = composeFile(root, local);
    if (!file) return recipeError("A selected Compose file is unavailable inside the registered checkout");
    const document = composeYaml(readBounded(file));
    documents.push(document);
    if (document.include !== undefined || (document.services !== undefined && !plain(document.services))) recipeError("Adoption requires local Compose service declarations");
    for (const [service, value] of Object.entries(document.services ?? {})) {
      if (!SERVICE_NAME.test(service) || !plain(value)) recipeError("Invalid Compose service declaration");
      services.set(service, { ...services.get(service), ...value });
    }
  }
  return { services, documents };
}

function dataKind(image: string): DataService | undefined {
  const tail = image.split("@")[0]!.split("/").at(-1)?.split(":")[0];
  return DATA_SERVICES.find((service) => tail === service);
}

function pinnedImage(image: string): boolean {
  return /^(?:[a-z0-9]+(?:[.-][a-z0-9]+)*(?::\d+)?\/)*(?:[a-z0-9]+(?:[._-][a-z0-9]+)*)(?::v?\d[\w.-]*)?(?:@sha256:[a-f0-9]{64})?$/.test(image) &&
    /(?::v?\d[\w.-]*|@sha256:[a-f0-9]{64})$/.test(image);
}

function privateValue(entries: unknown): boolean {
  const variables = Array.isArray(entries)
    ? entries.flatMap((entry) => typeof entry === "string" && entry.includes("=") ? [[entry.slice(0, entry.indexOf("=")), entry.slice(entry.indexOf("=") + 1)]] : [])
    : plain(entries) ? Object.entries(entries) : [];
  return variables.some(([key, value]) => typeof key === "string" &&
    (typeof value === "string" && CREDENTIAL_URL.test(value) ||
      SECRET_KEY.test(key) && value !== undefined && value !== null && value !== "" &&
      !(typeof value === "string" && /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(value))));
}

function inferredRoute(project: Project, detection: DiscoveryEvidence, services: string[]): Recipe["routes"] {
  const matching = new Set<string>();
  const routes = new Map<string, Recipe["routes"][number]>();
  for (const component of project.components) {
    if (!component.compose || !component.url) continue;
    let url: URL;
    try { url = new URL(component.url); } catch { continue; }
    if (!["http:", "https:"].includes(url.protocol) || !/^(?:localhost|127(?:\.\d+){3}|\[::1\])$/.test(url.hostname) ||
      url.pathname !== "/" || url.username || url.password) continue;
    const published = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    const found = detection.portLinks.filter((entry) => entry.published === published && entry.status === "confirmed" && services.includes(entry.service));
    if (found.length !== 1) continue;
    const port = found[0]!;
    const previous = routes.get("/");
    if (previous && (previous.service !== port.service || previous.port !== port.target)) matching.add(previous.service);
    routes.set("/", { path: "/", service: port.service, port: port.target });
  }
  return matching.size ? [] : [...routes.values()];
}

async function validateRenderedPlan(options: Options, root: string, sha: string, project: string, recipe: Recipe, documents: Record<string, unknown>[]): Promise<void> {
  const required = new Set(recipe.compose.files.map(({ path }) => resolve(root, path)));
  for (const document of documents) {
    if (!plain(document.services)) continue;
    for (const service of Object.values(document.services)) {
      if (!plain(service)) continue;
      const inputs = service.env_file === undefined ? [] : [service.env_file].flat();
      for (const entry of inputs) {
        const path = plain(entry) ? entry.path : entry;
        if (typeof path !== "string" || !path || /[$\0\n\r]/.test(path) || isAbsolute(path)) recipeError("Compose env_file requires a committed checkout-relative path without interpolation");
        required.add(resolve(root, path));
      }
    }
  }
  for (const path of required) await committedPath(options.run, root, sha, path, true);

  const scratch = mkdtempSync(join(realpathSync(options.stateDir), "adoption-"));
  const id = "adopt-" + randomUUID();
  const env: Environment = {
    id, project, feature: "adoption", slug: "adoption", composeProject: id,
    provider: "docker-compose", host: "local", desired: "stopped", observed: "stopped", idleMinutes: recipe.idleMinutes,
    createdAt: new Date().toISOString(), activeAt: new Date().toISOString(), bootstrap: {}, resources: emptyResources(),
    repos: [{ name: "app", source: root, path: root, sha, ref: sha, branch: "", attach: false, prepared: true }],
  };
  try {
    await renderCompose(hostExecutor(options.run), recipe, env, scratch);
    const model = JSON.parse(readFileSync(join(scratch, "compose.json"), "utf8")) as {
      services: Record<string, { build?: { context: string; dockerfile?: string }; volumes?: { type: string; source?: string }[] }>;
      secrets?: Record<string, { file: string }>; configs?: Record<string, { file: string }>;
    };
    const paths = new Set<string>();
    for (const service of Object.values(model.services)) {
      if (service.build) {
        const context = service.build.context.replaceAll("$$", "$");
        const dockerfile = resolve(context, (service.build.dockerfile ?? "Dockerfile").replaceAll("$$", "$"));
        paths.add(context);
        paths.add(dockerfile);
        for (const ignore of [join(context, ".dockerignore"), dockerfile + ".dockerignore"]) if (regular(ignore)) paths.add(ignore);
      }
      for (const volume of service.volumes ?? []) {
        const path = volume.source?.replaceAll("$$", "$");
        if (volume.type === "bind" && path && path !== join(scratch, "Caddyfile")) paths.add(path);
      }
    }
    for (const entry of [...Object.values(model.secrets ?? {}), ...Object.values(model.configs ?? {})]) paths.add(entry.file.replaceAll("$$", "$"));
    for (const path of paths) await committedPath(options.run, root, sha, path);
    if (await committedHead(options.run, root) !== sha) recipeError("Project commit changed during adoption validation");
    for (const path of required) await committedPath(options.run, root, sha, path, true);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export async function adoptProject(options: Options, project: string, request: { apply: boolean; corrections?: string }): Promise<AdoptionPreview> {
  const registered = options.catalog.getProject(project);
  const root = options.catalog.assertAllowedPath(registered.root, true);
  const corrections = readCorrections(request.corrections);
  const compose = object(corrections.compose ?? {}, ["files", "profiles", "services"], "adoption Compose corrections");
  const preview: AdoptionPreview = { project, applied: false, evidence: ["Registered DevHub project"], unresolved: [] };
  const discovery = new Discovery({ catalog: options.catalog, run: options.run });
  const detection = await discovery.inspectFeatureInputs(root).catch((error: unknown): DiscoveryEvidence | undefined => {
    if (error instanceof DevHubError && error.code === "invalid") {
      preview.evidence.push("Local metadata could not be parsed; explicit Compose file selection is required");
      return;
    }
    throw error;
  });
  const sha = await committedHead(options.run, root);
  if (sha) preview.evidence.push(`Git commit ${sha}`);
  else preview.unresolved.push("Confirm a committed Git checkout at the registered project root");
  if (detection) {
    preview.evidence.push(...detection.evidence, ...detection.warnings);
    for (const link of detection.portLinks) preview.evidence.push(`${link.service}: TCP ${link.published} to ${link.target} (${link.evidence.join(", ")}; ${link.status === "confirmed" ? "confirmed" : "needs confirmation"})`);
  }

  const existing = registeredCompose(root, registered);
  const candidates = detection ? selectedFiles(root, detection, existing) : existing.map(({ files }) => files);
  const files = compose.files === undefined ? candidates[0] ?? [] : names(compose.files, "Compose files", 12);
  if (!files.length || compose.files === undefined && (candidates.length > 1 || !detection || detection.warnings.some((warning) => warning.includes("Compose file sources disagree")))) {
    preview.unresolved.push("Confirm the ordered Compose files in compose.files");
  }
  const { services, documents } = composition(root, files);
  const registeredSelection = existing.find((entry) => JSON.stringify(entry.files) === JSON.stringify(files));
  const knownProfiles = new Set([...services.values()].flatMap((service) => Array.isArray(service.profiles) ? service.profiles : []));
  const profiles = compose.profiles === undefined ? registeredSelection?.profiles ?? [] : names(compose.profiles, "Compose profiles");
  if (knownProfiles.size && compose.profiles === undefined && !registeredSelection) preview.unresolved.push("Confirm the enabled Compose profiles in compose.profiles");
  const enabled = [...services].filter(([, service]) => !Array.isArray(service.profiles) || !service.profiles.length || service.profiles.some((profile) => profiles.includes(profile))).map(([name]) => name);
  const selected = compose.services === undefined ? registeredSelection?.services.length ? registeredSelection.services : enabled : names(compose.services, "Compose services");
  if (!selected.length) preview.unresolved.push("Confirm one or more Compose services in compose.services");
  if (selected.some((name) => !services.has(name)) || profiles.some((name) => !knownProfiles.has(name))) recipeError("Adoption references an unknown service or profile");

  const guessedRoutes = detection ? inferredRoute(registered, detection, selected) : [];
  if (guessedRoutes.length) preview.evidence.push("Registered HTTP endpoint matches the observed container binding");
  if (corrections.routes === undefined && !guessedRoutes.length) preview.unresolved.push("Confirm HTTP routes in routes, or use an empty array for no route");
  for (const [name, service] of services) {
    if (!selected.includes(name)) continue;
    if (privateValue(service.environment) || plain(service.build) && privateValue(service.build.args)) {
      preview.unresolved.push(`Replace inline credentials in the selected Compose definition for ${name} with private runtime references`);
    }
    if (typeof service.image !== "string") continue;
    const kind = dataKind(service.image);
    if (!kind) continue;
    if (pinnedImage(service.image)) preview.evidence.push(`${name} supplies isolated ${kind} using a versioned Compose image`);
    else preview.unresolved.push(`Choose a Compose definition with a versioned image for ${name}`);
  }
  const enhancement = Object.fromEntries(["data", "dataClients", "bootstrapServices", "testServices", "origins"].flatMap((key) =>
    corrections[key] !== undefined && (key !== "data" || !plain(corrections[key]) || Object.keys(corrections[key]).length) ? [[key, corrections[key]]] : []));
  const draft = {
    version: 1 as const, ...(sha ? { repositories: { app: { path: root, ref: sha } } } : {}),
    compose: { repository: "app", files: files.map((path) => ({ repository: "app", path })), services: selected, profiles, vars: {}, secretFiles: {} },
    routes: corrections.routes ?? guessedRoutes, steps: corrections.steps ?? [], isolation: "dedicated" as const, ...enhancement,
  };
  const recipe = sha && files.length ? parseRecipe(draft) : undefined;
  preview.recipe = recipe ?? draft as Partial<Recipe>;
  if (!request.apply) return preview;
  if (preview.unresolved.length || !recipe || !sha) throw new DevHubError(`Adoption needs reviewed corrections: ${preview.unresolved.join("; ")}`, "adoption_unresolved", 409);

  await validateRenderedPlan(options, root, sha, project, recipe, documents);
  const current = options.catalog.getProject(project);
  if (current.root !== registered.root || current.createdAt !== registered.createdAt) throw new DevHubError("Registered project changed during adoption validation", "adoption_conflict", 409);
  const saved = JSON.parse(JSON.stringify(recipe)) as Recipe;
  options.catalog.putRecord<AdoptionRecord>(NAMESPACE, project, { createdAt: current.createdAt, recipe: saved });
  return { ...preview, applied: true };
}
