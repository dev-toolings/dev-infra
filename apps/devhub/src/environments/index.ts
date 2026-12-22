import { chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmdirSync, statfsSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { DevHubError, type CatalogPort, type Executor, type ExecResult } from "@devhub/contracts";
import { gitRun, gitObjectId } from "../git";
import { checkoutRoot, inspectCheckout } from "./checkout";
import { MissionNative } from "./native";
import { adoptedRecipe, adoptProject } from "./adopt";
import { combineRevisions } from "./integration";
import { codeRecipe, missionId, selectProfile } from "./profiles";
import { privateDataSecrets, removePrivateData } from "./data-services";
import { redactLogLine, redactOutput as redactCommandOutput, redactText } from "../operations/logger";
import { emptyResources, FeatureDocker, hostExecutor } from "./docker";
import { featureLock } from "./lock";
import { engineStorage, lockCommand } from "../platform";
import { inside, listRecipes, readRecipe, readRecipeFile, recipeError, recipeId } from "./recipe";
import { renderCompose, verifyComposePaths } from "./compose";
import { prepareProject, projectRecipe, purgeProjectDatabase } from "./project";
import { installFeatureTimer } from "./timer";
import { removalBlockers, unchangedCopies } from "./worktree-changes";
import type { CreateEnvironment, DestroyOptions, Environment, EnvironmentOperation, EnvironmentPlan, EnvironmentRepo, Observed, Recipe } from "@devhub/contracts";

const registry = "feature_environments";
const featureId = /^ef-[a-f0-9]{32}$/;
const secretKey = /(?:PASSWORD|PASSWD|TOKEN|SECRET|API_?KEY|PRIVATE_?KEY|CREDENTIAL)/i;
const envFileSecretKey = /(?:PASS|SECRET|TOKEN|KEY|CREDENTIAL)/i;
const stopAttemptLimit = 3;
const stopRetryDelayMs = 120_000;
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const now = () => new Date().toISOString();
const ordered = <T>(data?: Record<string, T>) => Object.fromEntries(Object.entries(data ?? {}).sort(([a], [b]) => a.localeCompare(b)));
type RecordEntry = Environment & {
  recipe: Recipe; keyHash?: string; requestHash: string; copied: string[]; worktreeRoot: string; checksPassed: boolean;
  stopRetry?: { attempts: number; retryAt: number };
  pendingDestroy?: DestroyOptions;
  buildRequested?: boolean;
};
type OperationAction = EnvironmentOperation["action"];
type Step = Recipe["steps"][number];
type OutputModel = {
  services: Record<string, { environment?: Record<string, unknown>; env_file?: (string | { path: string })[] }>;
  secrets?: Record<string, { file: string }>;
};

function readOutputFile(file: string): string {
  const stat = lstatSync(file);
  if (realpathSync(file) !== file || !stat.isFile() || stat.size > 16 * 1024) throw new Error("Could not verify feature output file");
  return readFileSync(file, "utf8");
}

/** `whole` keeps every line at full length, for command output handed back to the caller; logs stay bounded per line. */
function redactOutput(value: string, secrets: string[], whole = false): string {
  if (!value) return value;
  const literals = [...new Set(secrets.filter(Boolean))];
  // A short secret can occur inside ordinary text. Withhold the affected stream on any match.
  if (literals.some((secret) => secret.length < 4 && value.includes(secret))) return "[redacted]";
  const escaped = literals.filter((secret) => secret.length >= 4).sort((a, b) => b.length - a.length)
    .map((secret) => secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (escaped.length) value = value.replace(new RegExp(escaped.join("|"), "g"), "[redacted]");
  return whole ? redactCommandOutput(value) as string : value.split(/\r?\n/).map(redactLogLine).join("\n");
}

function fail(message: string, code: string, status = 409): never { throw new DevHubError(message, code, status); }
function setting(key: string, fallback: number, maximum: number): number {
  const input = process.env[key];
  if (input === undefined) return fallback;
  if (!/^\d+$/.test(input) || Number(input) < 1 || Number(input) > maximum) fail(`Invalid ${key}`, "invalid_configuration", 400);
  return Number(input);
}
function directory(input: string, create = false): string {
  if (!isAbsolute(input) || resolve(input) !== input || /[\x00-\x1f]/.test(input)) fail("Feature paths must be canonical absolute paths on the Docker host", "unsafe_path", 400);
  if (create && !existsSync(input)) {
    directory(dirname(input), true);
    mkdirSync(input, { recursive: true, mode: 0o700 });
  }
  if (realpathSync(input) !== input || !lstatSync(input).isDirectory()) fail("Feature directories must be real directories without symlinked ancestors", "unsafe_path");
  return input;
}
function composeSupported(version: string): boolean {
  const match = /^v?(\d+)\.(\d+)/.exec(version);
  return !!match && (Number(match[1]) > 2 || Number(match[1]) === 2 && Number(match[2]) >= 30);
}
function inspectError(error: unknown): { code: string; message: string } {
  return error instanceof DevHubError ? { code: error.code, message: redactText(error.message) } : { code: "feature_failed", message: "Feature operation failed. Check the operation step and host permissions." };
}
type Scheduler = NonNullable<Environment["idle"]>["scheduler"];
function publicly(entry: RecordEntry, scheduler: Scheduler): Environment {
  const { recipe, keyHash, requestHash, copied, worktreeRoot, checksPassed, stopRetry, pendingDestroy, buildRequested, ...environment } = entry;
  const eligible = Date.parse(entry.activeAt) + entry.idleMinutes * 60_000;
  return { ...environment, idle: { scheduler, ...(entry.desired === "running" && Number.isFinite(eligible) ? { eligibleAt: new Date(eligible).toISOString() } : {}) } };
}
function stopAttention(entry: RecordEntry): Environment["observationError"] {
  if (entry.desired === "stopped" && entry.stopRetry?.attempts === stopAttemptLimit) {
    return { code: "stop_retry_exhausted", message: `Automatic stop failed after ${stopAttemptLimit} attempts. Retry stop manually.` };
  }
}
function gitPath(directory: string, resolveFrom: string, expected: string): void {
  if (realpathSync(directory) !== expected || !inside(resolveFrom, expected) || expected === resolveFrom) fail("Unverified feature worktree path", "unsafe_path");
}

export class Environments {
  private readonly run: Executor;
  private readonly docker: FeatureDocker;
  private readonly native: MissionNative;
  private readonly locks: string;
  private readonly models: string;

  constructor(private readonly options: { catalog: CatalogPort; run: Executor; stateDir: string; infraDir: string; serverReconciles?: boolean }) {
    this.run = hostExecutor(options.run);
    this.docker = new FeatureDocker(this.run, options.infraDir);
    this.native = new MissionNative({ run: options.run, stateDir: options.stateDir });
    this.locks = join(options.stateDir, "feature-locks");
    this.models = join(options.stateDir, "feature-environments");
  }

  private get recipeDirectory(): string {
    const path = process.env.DEVHUB_RECIPE_DIR ?? join(this.options.stateDir, "recipes");
    if (!isAbsolute(path) || resolve(path) !== path) fail("DEVHUB_RECIPE_DIR must be an absolute directory", "invalid_configuration", 400);
    return existsSync(path) ? directory(path) : path;
  }
  recipes() { return listRecipes(this.recipeDirectory); }
  /** Map a reviewed, self-contained template without creating worktrees or running Compose. */
  async bindRecipe(id: string, template: string, paths: Record<string, string>, apply: boolean) {
    if (!recipeId.test(id)) recipeError("Use a lowercase recipe ID starting with a letter (letters, digits and hyphens, up to 48 characters)");
    const dir = this.recipeDirectory, path = join(dir, id + ".json");
    const conflict = () => fail("A recipe or project already uses this ID. Choose another recipe ID.", "recipe_conflict");
    if (existsSync(path) || this.options.catalog.listProjects().some((project) => project.id === id)) conflict();
    const recipe = readRecipeFile(resolve(template), "template");
    if (recipe.isolation !== "hardened" || recipe.internet.length || recipe.previewDomain) {
      recipeError("Use hardened isolation, local preview routes and no Internet exceptions for a portable recipe");
    }
    if (recipe.localFiles.length || Object.keys(recipe.compose.secretFiles).length || Object.keys(recipe.compose.vars).length) {
      recipeError("Portable recipes cannot import local files, secret files or interpolation variables. Use private data inside the feature.");
    }
    const services = recipe.compose.services;
    if (!recipe.routes.some((route) => route.healthPath) || !recipe.steps.some((step) => step.phase === "test")) {
      recipeError("Provide a preview route with healthPath and a test step");
    }
    for (const { service } of [...recipe.routes, ...recipe.steps]) {
      if (!services.includes(service)) recipeError(`Select ${service} in compose.services before binding its route or step`);
    }
    for (const name of Object.keys(paths)) {
      if (!Object.hasOwn(recipe.repositories, name)) recipeError(`Unknown repository mapping: ${name}`);
    }
    const repositories = [];
    for (const [name, repo] of Object.entries(recipe.repositories)) {
      if (!Object.hasOwn(paths, name)) recipeError(`Missing --repo ${name}=PATH`);
      repo.path = this.options.catalog.assertAllowedPath(resolve(paths[name]!));
      if (inside(repo.path, dir)) recipeError("Put DEVHUB_RECIPE_DIR outside the source checkouts");
      const sha = await this.resolveCheckout(name, repo.path, repo.ref);
      for (const file of recipe.compose.files.filter((item) => item.repository === name)) {
        await this.gitRequired(repo.path, ["rev-parse", "--verify", "--end-of-options", sha + ":" + file.path],
          `Missing Compose file ${file.path} in ${name} at the selected ref`);
      }
      repositories.push({ name, ...repo, sha });
    }
    if (apply) {
      directory(dir, true);
      const json = JSON.stringify(recipe, null, 2) + "\n";
      if (Buffer.byteLength(json) > 128 * 1024) recipeError("Mapped recipe exceeds 128 KiB");
      try { writeFileSync(path, json, { flag: "wx", mode: 0o600 }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") conflict();
        throw error;
      }
    }
    return { id, applied: apply, path, repositories, services, routes: recipe.routes, isolation: recipe.isolation,
      steps: recipe.steps.map(({ id, phase, service }) => ({ id, phase, service })) };
  }
  async adopt(project: string, options: { apply: boolean; corrections?: string }) {
    if (recipeId.test(project) && existsSync(join(this.recipeDirectory, project + ".json"))) {
      fail("A file recipe already takes precedence over this project", "recipe_conflict");
    }
    return adoptProject(this.options, project, options);
  }
  /** An explicit file wins, followed by reviewed adoption and finally managed project defaults. */
  private recipe(name: string, codeOnly = false, privateStores = false): Recipe {
    // A project ID can take forms a recipe ID cannot (my_app): only a valid recipe ID is looked up as a file.
    try { if (recipeId.test(name)) return readRecipe(this.recipeDirectory, name); } catch (error) {
      if (!(error instanceof DevHubError && error.code === "recipe_not_found")) throw error;
    }
    const project = this.options.catalog.listProjects().find((item) => item.id === name);
    if (!project) fail(`No recipe or DevHub project named ${name}`, "recipe_not_found", 404);
    const adopted = adoptedRecipe(this.options.catalog, name);
    if (adopted) return adopted;
    return codeOnly ? codeRecipe({ app: { path: project.root, ref: "HEAD" } }) : projectRecipe(project, this.options.stateDir, privateStores ? this.options.infraDir : undefined);
  }

  private worktreeRoot(create = true): string {
    const root = process.env.DEVHUB_WORKTREE_ROOT ?? join(homedir(), ".local", "share", "devhub-feature-worktrees");
    if ([this.options.stateDir, this.options.infraDir, homedir()].some((path) => inside(root, path)) ||
        [this.options.stateDir, this.options.infraDir].some((path) => inside(path, root))) fail("Feature worktree root overlaps protected DevHub directories", "unsafe_path");
    if (!create && !existsSync(root)) return root;
    const real = directory(root, create);
    const stat = lstatSync(real);
    if (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) fail("The feature worktree root must be owned by this user with mode 0700", "unsafe_path");
    return real;
  }

  private model(entry: Environment): string { return join(this.models, entry.id); }
  private lock<T>(key: string, run: () => T | Promise<T>, wait = 0): Promise<T> {
    return featureLock(this.locks, key, run, wait);
  }
  private entry(id: string): RecordEntry {
    if (!featureId.test(id)) fail("Invalid feature environment ID", "invalid_id", 400);
    return this.options.catalog.getRecord<RecordEntry>(registry, id) ?? fail("Feature environment was not found", "not_found", 404);
  }
  private entries(): RecordEntry[] { return this.options.catalog.listRecords<RecordEntry>(registry); }
  private present(entry: RecordEntry, scheduler: Scheduler = this.options.serverReconciles ? "server" : "unknown"): Environment {
    return publicly(entry, scheduler);
  }
  /** The one-minute user timer stops idle features sooner than the server's 15-minute pass, so it wins when active. */
  private async scheduler(): Promise<Scheduler> {
    try {
      const probe = await this.run(["systemctl", "--user", "is-active", "devhub-feature-reconcile.timer"], { timeoutMs: 3000, maxOutputBytes: 1024 });
      if (probe.code === 0 && probe.stdout.trim() === "active") return "timer";
      if (!this.options.serverReconciles && probe.code !== 0 && ["inactive", "failed"].includes(probe.stdout.trim())) return "inactive";
    } catch { /* Timer state is optional on hosts without systemd. */ }
    return this.options.serverReconciles ? "server" : "unknown";
  }
  list(): Environment[] { return this.entries().map((entry) => this.present(entry)); }
  /** Like list, with the scheduler that will actually stop idle features. */
  async listCurrent(): Promise<Environment[]> {
    const scheduler = await this.scheduler();
    return this.entries().map((entry) => this.present(entry, scheduler));
  }
  private save(entry: RecordEntry): void { this.options.catalog.putRecord(registry, entry.id, JSON.parse(JSON.stringify(entry))); }

  private step(entry: RecordEntry, step: string): void {
    Object.assign(entry.operation!, { step, updatedAt: now() });
    this.save(entry);
    this.recordLog(entry, step);
  }
  private recordLog(entry: RecordEntry, log: string): void {
    try {
      const model = directory(this.model(entry), true);
      const path = join(model, "operations.log");
      const previous = existsSync(path) ? readFileSync(path, "utf8").slice(-96_000) : "";
      // The end of a long output holds the error: keep the tail, not the head.
      const text = this.redact(entry, log);
      const kept = text.length > 16_000 ? `[earlier output omitted]\n${text.slice(-16_000)}` : text;
      writeFileSync(path, previous + `${now()} ${kept}\n`, { mode: 0o600 });
    } catch { /* The durable operation metadata remains available. */ }
  }
  private outputModel(entry: RecordEntry): OutputModel | undefined {
    const path = join(this.model(entry), "compose.json");
    return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
  }
  private outputSecrets(entry: RecordEntry, model: OutputModel | undefined): string[] {
    const files = new Set([
      ...Object.values(entry.recipe.compose.secretFiles),
      ...Object.values(model?.secrets ?? {}).map(({ file }) => file.replaceAll("$$", "$")),
    ]);
    const secrets = privateDataSecrets(this.model(entry));
    for (const file of files) {
      const secret = readOutputFile(file);
      secrets.push(secret.trim() || secret);
    }
    for (const service of Object.values(model?.services ?? {})) {
      for (const [key, stored] of Object.entries(service.environment ?? {})) {
        if (typeof stored === "string" && secretKey.test(key)) {
          secrets.push(stored.replaceAll("$$", "$"));
        }
      }
    }
    return secrets;
  }
  private redact(entry: RecordEntry, value: string): string {
    try { return redactOutput(value, this.outputSecrets(entry, this.outputModel(entry))); }
    catch { return "[redacted]"; }
  }

  private async redactContainerOutput(entry: RecordEntry, container: Environment["resources"]["containers"][number], result: ExecResult): Promise<ExecResult> {
    const { code, stdout, stderr } = result;
    if (!stdout && !stderr) return result;
    try {
      const model = this.outputModel(entry);
      const service = model?.services[container.service];
      if (!service) throw new Error("Could not verify feature service configuration");
      const secrets = this.outputSecrets(entry, model);
      if (service.env_file?.length) {
        const collect = (key: string, value: string) => {
          if (value.length >= 4 || envFileSecretKey.test(key)) secrets.push(value);
        };
        for (const item of service.env_file) {
          const file = (typeof item === "string" ? item : item.path).replaceAll("$$", "$");
          for (const line of readOutputFile(file).split(/\r?\n/)) {
            const match = /^\s*(?:export\s+)?([^\s#=]+)\s*=\s*(.*)$/.exec(line);
            if (!match) continue;
            const [, key, raw] = match;
            collect(key, raw.trim().replace(/^(['"])(.*)\1$/, "$2"));
          }
        }
        // Docker also has the effective values after Compose resolves overrides.
        for (const variable of await this.docker.containerEnvironment(container.id)) {
          const separator = variable.indexOf("=");
          if (separator <= 0) continue;
          collect(variable.slice(0, separator), variable.slice(separator + 1));
        }
      }
      return { code, stdout: redactOutput(stdout, secrets, true), stderr: redactOutput(stderr, secrets, true) };
    } catch {
      return { code, stdout: "", stderr: "Container output withheld because its secrets could not be verified" };
    }
  }

  private hasCapacity(id?: string): void {
    const limit = setting("DEVHUB_FEATURE_MAX_ACTIVE", 5, 100);
    const reserved = this.entries().filter((entry) => entry.id !== id && entry.profile !== "code" && ((entry.desired === "running" && ["creating", "starting", "ready"].includes(entry.observed)) ||
      entry.observed === "stopping" || entry.observed === "destroying" ||
      entry.resources.containers.some((container) => container.state === "running" || container.state === "restarting")));
    if (reserved.length >= limit) fail(`The active feature limit (${limit}) has been reached. Stop a feature before starting another.`, "capacity_active", 503);
  }

  private async assertDisk(worktreeRoot: string): Promise<void> {
    const minimum = setting("DEVHUB_FEATURE_MIN_FREE_MIB", 2048, 1_048_576);
    const docker = await this.run(["docker", "info", "--format", "{{.DockerRootDir}}"], { timeoutMs: 10_000, maxOutputBytes: 16_000 });
    const dockerRoot = docker.stdout.trim();
    if (docker.code !== 0 || !isAbsolute(dockerRoot)) fail("The local Docker Engine is unavailable", "docker_unavailable", 503);
    const targets = new Set([worktreeRoot, this.options.stateDir, engineStorage(dockerRoot)]);
    for (const path of targets) {
      let fs;
      try { fs = statfsSync(path); }
      catch { fail("Could not measure free space on the worktree, state or Docker filesystem", "capacity_disk", 503); }
      if (fs.bavail * fs.bsize < minimum * 1024 * 1024) fail(`The host needs at least ${minimum} MiB free on the worktree, state and Docker filesystems`, "capacity_disk", 503);
    }
  }

  private async buildSlot<T>(operation: () => Promise<T>): Promise<T> {
    const limit = setting("DEVHUB_FEATURE_MAX_BUILDS", 2, 32);
    for (let slot = 0; slot < limit; slot++) {
      let acquired = false;
      try {
        return await this.lock(`build-${slot}`, () => {
          acquired = true;
          return operation();
        });
      } catch (error) {
        if (acquired || !(error instanceof DevHubError) || error.code !== "operation_busy") throw error;
      }
    }
    fail(`The host is already building or bootstrapping ${limit} features. Retry start when a slot is available.`, "capacity_build", 503);
  }

  private async git(path: string, args: string[]): Promise<ExecResult> {
    return gitRun(this.run, ["-C", path, ...args], { timeoutMs: 120_000, maxOutputBytes: 1_048_576 });
  }
  private async gitRequired(path: string, args: string[], error: string): Promise<string> {
    const result = await this.git(path, args);
    if (result.code !== 0) fail(error, "git_failed");
    return result.stdout.trim();
  }

  private async resolveCheckout(name: string, source: string, ref: string): Promise<string> {
    if (await this.gitRequired(source, ["rev-parse", "--show-toplevel"], "Cannot identify source Git checkout") !== source) fail(`Repository ${name} must point to the checkout root`, "invalid_ref");
    if (typeof ref !== "string" || !ref || ref.length > 4096 || /[\0\r\n]/.test(ref)) fail("Invalid Git reference", "invalid_ref", 400);
    const sha = await this.gitRequired(source, ["rev-parse", "--verify", "--end-of-options", ref + "^{commit}"], `Cannot resolve requested commit for repository ${name}. Check the ref, and commit at least once in a new repository.`);
    if (!gitObjectId.test(sha)) fail("Git did not return a commit ID", "git_failed");
    return sha;
  }
  private async checkout(path: string): Promise<string> {
    const allowed = this.options.catalog.assertAllowedPath(resolve(path));
    return this.options.catalog.assertAllowedPath(await checkoutRoot(this.run, allowed));
  }
  private async repositoryIdentity(source: string): Promise<string> {
    return realpathSync(await this.gitRequired(source, ["rev-parse", "--path-format=absolute", "--git-common-dir"], "Cannot identify shared Git directory"));
  }
  /** Infer a unique project, or a local Git-only project for an unregistered checkout. */
  async identify(here: string): Promise<string> {
    const root = await this.checkout(here);
    const common = await this.repositoryIdentity(root);
    const candidates = new Map(this.options.catalog.listProjects().map((project) => [project.id, [project.root]]));
    for (const { id } of this.recipes()) {
      try { candidates.set(id, Object.values(readRecipe(this.recipeDirectory, id).repositories).map((item) => item.path)); }
      catch { /* An incomplete recipe cannot match automatically. */ }
    }
    const matches: string[] = [];
    for (const [id, paths] of candidates) {
      for (const path of paths) {
        try {
          if (common !== await this.repositoryIdentity(this.options.catalog.assertAllowedPath(path))) continue;
          matches.push(id);
          break;
        } catch { /* A missing or unapproved source cannot match automatically. */ }
      }
    }
    if (matches.length > 1) fail("Several recipes match this checkout. Select one with --project.", "ambiguous_project");
    return matches[0] ?? "checkout-" + sha256(common).slice(0, 16);
  }

  private async resolveRepos(id: string, recipe: Recipe, root: string, input: CreateEnvironment, preview = false): Promise<EnvironmentRepo[]> {
    const repos: EnvironmentRepo[] = [], worktrees = { ...input.worktrees };
    const names = Object.keys(recipe.repositories);
    if (worktrees["*"]) {
      const current = worktrees["*"];
      const common = await this.repositoryIdentity(current);
      const match = [];
      for (const [name, repo] of Object.entries(recipe.repositories)) {
        if (common === await this.repositoryIdentity(this.options.catalog.assertAllowedPath(repo.path))) match.push(name);
      }
      if (match.length !== 1 || worktrees[match[0]!]) fail("The current checkout must match exactly one unmapped repository", "checkout_mismatch");
      worktrees[match[0]!] = current;
      delete worktrees["*"];
    }
    for (const key of [...Object.keys(input.refs ?? {}).filter((key) => key !== "*"), ...Object.keys(input.branches ?? {}),
      ...Object.keys(worktrees), ...Object.keys(input.integrate ?? {})]) {
      if (!names.includes(key)) fail("A checkout or revision names an unknown repository", "invalid_ref", 400);
    }
    if (input.newBranch && (Object.keys(input.branches ?? {}).length || Object.keys(worktrees).length)) {
      fail("Choose either a new branch or existing checkouts", "invalid_ref", 400);
    }
    if (Object.keys(worktrees).length && (recipe.generated || recipe.localFiles.some((item) => worktrees[item.repository]))) {
      fail("Attaching a checkout requires a recipe without local file preparation for that checkout", "external_write");
    }
    for (const [name, specification] of Object.entries(recipe.repositories)) {
      const source = this.options.catalog.assertAllowedPath(specification.path);
      if (inside(root, source) || inside(source, root)) fail("A source repository overlaps the dedicated feature worktree root", "unsafe_path");
      const attached = input.branches?.[name], path = worktrees[name], additions = input.integrate?.[name];
      if (path) {
        if (attached || additions || input.refs?.[name] || input.refs?.["*"]) fail("An existing checkout already selects its revision", "invalid_ref", 400);
        if (inside(root, path) || inside(path, root) || repos.some((repo) => repo.path === path)) fail("A checkout overlaps a reserved worktree", "unsafe_path");
        const info = await inspectCheckout(this.run, source, path);
        if (this.entries().some((entry) => (entry.observed !== "destroyed" || entry.pendingDestroy) &&
          entry.repos.some((repo) => !repo.removed && repo.path === path))) fail(`Checkout ${name} belongs to another mission`, "checkout_busy");
        repos.push({ name, source, ...info, ref: "HEAD", head: info.sha, attach: true, external: true, prepared: true });
        continue;
      }
      if (attached && additions) fail("Integration requires a fresh branch", "invalid_ref", 400);
      const branch = input.newBranch ?? attached ?? "devhub/" + id + "/" + name;
      if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,200}$/.test(branch) || (await this.git(source, ["check-ref-format", "--branch", branch])).code !== 0) fail("Invalid Git branch name", "invalid_ref", 400);
      if (input.newBranch) {
        const exists = await this.git(source, ["rev-parse", "--verify", "--quiet", "refs/heads/" + branch]);
        if (exists.code === 0 || this.entries().some((entry) => entry.observed !== "destroyed" && entry.repos.some((repo) => repo.source === source && repo.branch === branch))) {
          fail(`Branch ${branch} already exists in ${name}`, "branch_exists");
        }
        if (exists.code !== 1) fail("Could not verify branch availability", "git_failed");
      }
      const ref = input.refs?.[name] ?? (attached ? "refs/heads/" + attached : input.refs?.["*"] ?? specification.ref);
      const base = await this.resolveCheckout(name, source, ref);
      if (attached && base !== await this.gitRequired(source, ["rev-parse", "--verify", "--end-of-options", "refs/heads/" + attached + "^{commit}"], `Existing branch for ${name} was not found`)) fail("The existing branch and the requested reference resolve to different commits", "branch_conflict");
      const inputs = [{ ref, sha: base }];
      for (const addition of additions ?? []) inputs.push({ ref: addition, sha: await this.resolveCheckout(name, source, addition) });
      const sha = additions?.length ? await combineRevisions(this.run, source, base, inputs.slice(1).map((item) => item.sha), preview) : base;
      repos.push({ name, source, path: join(root, id, name), ref, sha, branch, attach: !!attached, prepared: false, ...(additions?.length ? { inputs } : {}) });
    }
    return repos;
  }

  private async request(input: CreateEnvironment): Promise<CreateEnvironment> {
    if (!/^[a-z0-9][a-z0-9_-]{0,55}$/.test(input.project) || typeof input.feature !== "string" ||
        !input.feature.trim() || input.feature.length > 120 || /[\x00-\x1f]/.test(input.feature)) fail("Give a valid recipe or project ID and a feature name up to 120 characters", "invalid_feature", 400);
    if (input.idempotencyKey !== undefined && !/^[\x21-\x7e]{1,160}$/.test(input.idempotencyKey)) fail("Invalid idempotency key", "invalid_idempotency_key", 400);
    if (input.mission !== undefined && !missionId.test(input.mission)) fail("Invalid mission identifier", "invalid_mission", 400);
    if (input.profile !== undefined && !["code", "tests", "application"].includes(input.profile)) fail("Invalid mission profile", "invalid_profile", 400);
    if (input.newBranch !== undefined && !input.newBranch) fail("A new branch needs a name", "invalid_ref", 400);
    for (const refs of Object.values(input.integrate ?? {})) {
      if (!Array.isArray(refs) || !refs.length || refs.length > 16) fail("Use one to sixteen integration revisions per repository", "invalid_ref", 400);
    }
    const normalized = { ...input, feature: input.feature.trim() };
    if (input.worktrees) {
      if (!input.mission || !Object.keys(input.worktrees).length) fail("Specify a mission to attach an existing checkout", "invalid_mission", 400);
      const pairs = [];
      for (const [key, path] of Object.entries(input.worktrees)) pairs.push([key, await this.checkout(path)]);
      normalized.worktrees = Object.fromEntries(pairs);
    }
    return normalized;
  }

  private async selection(input: CreateEnvironment): Promise<Recipe> {
    if (input.copyDatabase && input.profile === "code") fail("A code-only checkout cannot copy data", "invalid_option", 400);
    const current = input.worktrees?.["*"];
    if (input.profile === "code" && current && input.project === "checkout-" + sha256(await this.repositoryIdentity(current)).slice(0, 16)) {
      return selectProfile(codeRecipe({ app: { path: current, ref: "HEAD" } }), input);
    }
    const privateStores = !input.copyDatabase && !!(input.mission || input.profile || input.integrate);
    const recipe = this.recipe(input.project, input.profile === "code", privateStores);
    if (input.copyDatabase && (!recipe.generated || input.profile === "tests" || input.worktrees || input.integrate)) {
      fail("--copy-database is only available to a managed Docker application on its project network", "invalid_option", 400);
    }
    return selectProfile(recipe, input);
  }

  async plan(request: CreateEnvironment): Promise<EnvironmentPlan> {
    const input = await this.request(request);
    const recipe = await this.selection(input);
    if (input.profile !== "code") this.hasCapacity();
    const repos = await this.resolveRepos("preview", recipe, this.worktreeRoot(false), input, true);
    return { project: input.project, feature: input.feature, mission: input.mission, profile: input.profile ?? "application",
      repos: repos.map(({ name, source, ref, sha, branch, external, dirty, inputs }) => ({ name, source, ref, sha, branch, external, dirty, inputs })),
      isolation: recipe.isolation, services: recipe.compose.services, data: Object.keys(recipe.data ?? {}), routes: recipe.routes, resources: recipe.resources,
      internet: recipe.internet, dataImages: recipe.data, nativeServices: recipe.native?.map(({ service }) => service),
      databaseMode: recipe.data?.postgres ? "private" : recipe.generated && recipe.isolation === "shared" ? "copy" : undefined };
  }

  async locate(selector: { project?: string; mission?: string; here?: string }): Promise<Environment> {
    if (!selector.here && !selector.mission) fail("Select a mission or use --here", "invalid_mission", 400);
    const root = selector.here ? await checkoutRoot(this.run, selector.here) : undefined;
    const matches = this.entries().filter((entry) => entry.observed !== "destroyed" &&
      (!selector.project || entry.project === selector.project) && (!selector.mission || entry.mission === selector.mission) &&
      (!root || entry.repos.some((repo) => repo.path === root && !repo.removed)));
    if (!matches.length) fail("No active mission matches this checkout or identifier", "mission_not_found", 404);
    if (matches.length !== 1) fail("More than one mission matches. Specify the project or environment ID.", "ambiguous_mission");
    return this.status(matches[0]!.id);
  }

  async create(request: CreateEnvironment): Promise<Environment> {
    const input = await this.request(request);
    const feature = input.feature.trim();
    const requestHash = sha256(JSON.stringify({ project: input.project, feature, refs: ordered(input.refs), branches: ordered(input.branches), build: input.build === true,
      mission: input.mission, profile: input.profile, newBranch: input.newBranch, allowNative: input.allowNative || undefined, copyDatabase: input.copyDatabase || undefined,
      worktrees: input.worktrees && ordered(input.worktrees), integrate: input.integrate && ordered(input.integrate) }));
    const keyHash = input.idempotencyKey ? sha256(input.idempotencyKey) : undefined;
    const findPrevious = () => {
      const entries = this.entries();
      const previous = keyHash && entries.find((entry) => entry.keyHash === keyHash);
      if (previous && (previous.mission !== input.mission || previous.project !== input.project || requestHash !== previous.requestHash)) {
        fail("The idempotency key was used with different create parameters", "idempotency_conflict");
      }
      if (previous || !input.mission) return previous || undefined;
      const owned = entries.find((entry) => entry.project === input.project && entry.mission === input.mission && entry.observed !== "destroyed");
      if (owned && owned.requestHash !== requestHash) fail("This mission already has a different environment. Use its handoff or choose a separate mission.", "mission_conflict");
      return owned;
    };
    const previous = findPrevious();
    if (previous) return this.status(previous.id);

    const id = "ef-" + randomUUID().replaceAll("-", "");
    const result = await this.lock(id, async () => {
      // Publish the allocation only after taking its lock so status can detect a dead owner.
      const entry = await this.lock("allocation", async () => {
        const existing = findPrevious();
        if (existing) return existing;
        const recipe = await this.selection(input);
        if (input.profile !== "code") this.hasCapacity();
        const root = this.worktreeRoot();
        const repos = await this.resolveRepos(id, recipe, root, input);
        if (input.profile !== "code") await this.assertDisk(root);
        const started = now();
        const allocated: RecordEntry = {
          id, composeProject: "devhub-" + id, project: input.project, feature,
          slug: feature.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 27).replace(/-$/, "") || "feature",
          mission: input.mission, profile: input.profile ?? "application",
          provider: input.profile === "code" ? "git" : "docker-compose", host: hostname(), createdAt: started, activeAt: started, idleMinutes: recipe.idleMinutes,
          desired: "running", observed: "creating", recipe, keyHash, requestHash, worktreeRoot: root, buildRequested: input.build === true,
          repos, copied: [], resources: emptyResources(), bootstrap: {}, checksPassed: false,
        };
        await this.native.reserve(allocated, recipe, this.entries());
        this.save(allocated);
        return allocated;
      }, 25);
      return entry.id === id ? this.mutateLocked(entry, "create", () => this.launch(entry, input.build === true)) : this.present(entry);
    });
    return result.id === id ? result : this.status(result.id);
  }

  private async worktree(entry: RecordEntry, repo: EnvironmentRepo): Promise<string | undefined> {
    const source = this.options.catalog.assertAllowedPath(repo.source);
    const output = await this.gitRequired(source, ["worktree", "list", "--porcelain", "-z"], `Cannot list worktrees for ${repo.name}`);
    const tokens = output.split("\0");
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i] !== "worktree " + repo.path) continue;
      let branch: string | undefined;
      for (i++; i < tokens.length && tokens[i]; i++) if (tokens[i]!.startsWith("branch ")) branch = tokens[i]!.slice(7);
      if (branch !== "refs/heads/" + repo.branch) fail(`Worktree ${repo.name} is checked out on an unexpected branch`, "ownership_conflict");
      gitPath(repo.path, entry.worktreeRoot, join(entry.worktreeRoot, entry.id, repo.name));
      return branch;
    }
    if (existsSync(repo.path)) fail(`Worktree path for ${repo.name} exists without matching Git registration`, "ownership_conflict");
    return undefined;
  }

  private async repoLockKey(repo: EnvironmentRepo): Promise<string> {
    return "repo-" + sha256(await this.repositoryIdentity(repo.source));
  }
  private async refreshRepo(repo: EnvironmentRepo): Promise<void> {
    const source = this.options.catalog.assertAllowedPath(repo.source);
    if (repo.external) this.options.catalog.assertAllowedPath(repo.path);
    const current = await inspectCheckout(this.run, source, repo.path);
    if (current.path !== repo.path || current.branch !== repo.branch || (current.branch === "HEAD" && current.sha !== repo.sha)) {
      fail(`The registered checkout for ${repo.name} moved to another branch or revision`, "ownership_conflict");
    }
    repo.head = current.sha;
    repo.dirty = current.dirty;
  }

  private async prepare(entry: RecordEntry): Promise<void> {
    const root = directory(entry.worktreeRoot);
    if (lstatSync(root).uid !== process.getuid?.()) fail("Feature worktree root ownership changed", "unsafe_path");
    if (entry.repos.some((repo) => !repo.external)) directory(join(root, entry.id), true);
    for (const repo of entry.repos) {
      if (repo.removed) fail("The worktree was explicitly removed. Create a fresh environment to work on this feature again.", "worktrees_removed");
      this.step(entry, "git:" + repo.name);
      await this.lock(await this.repoLockKey(repo), async () => {
        if (repo.external) return this.refreshRepo(repo);
        const present = await this.worktree(entry, repo);
        if (!present) {
          if (repo.prepared && !repo.attach) {
            const branchSha = await this.gitRequired(repo.source, ["rev-parse", "--verify", "refs/heads/" + repo.branch], "The feature branch is missing");
            if (!gitObjectId.test(branchSha)) fail("Cannot verify the retained feature branch", "git_failed");
          }
          if (!repo.prepared && repo.attach) {
            const branchSha = await this.gitRequired(repo.source, ["rev-parse", "--verify", "refs/heads/" + repo.branch], "The attached feature branch is missing");
            if (branchSha !== repo.sha) fail("The attached branch moved after creation. Create an environment using the new commit.", "branch_conflict");
          }
          this.options.catalog.assertAllowedPath(repo.source);
          await this.gitRequired(repo.source, ["worktree", "add", ...(repo.attach || repo.prepared
            ? ["--", repo.path, repo.branch]
            : ["-b", repo.branch, "--", repo.path, repo.sha])],
            `Cannot create the ${repo.name} worktree. Check that the branch is available and is not checked out elsewhere.`);
          await this.worktree(entry, repo);
        }
        if (!repo.prepared && await this.gitRequired(repo.path, ["rev-parse", "HEAD"], "Cannot verify the worktree commit") !== repo.sha) fail("The prepared worktree does not match the recorded starting commit", "branch_conflict");
        repo.prepared = true;
        if (entry.mission) await this.refreshRepo(repo);
        this.save(entry);
      }, 20);
    }
    for (const item of entry.recipe.localFiles) {
      const repo = entry.repos.find(({ name }) => name === item.repository)!;
      const target = join(repo.path, item.target);
      const key = item.repository + "/" + item.target;
      if (entry.copied.includes(key)) {
        if (!existsSync(target) || !lstatSync(target).isFile() || realpathSync(target) !== target) fail("An explicitly copied local file is missing or has moved", "local_file_missing");
        continue;
      }
      this.step(entry, "local-files:" + item.repository);
      const source = this.options.catalog.assertAllowedPath(item.source);
      const stat = lstatSync(source);
      if (source !== item.source || !stat.isFile() || stat.size > 16 * 1024 * 1024) fail("Local file source must be a regular file up to 16 MiB inside an approved root", "unsafe_path");
      directory(dirname(target), true);
      if (!inside(repo.path, target)) fail("Local file target escapes its worktree", "unsafe_path");
      if (!existsSync(target)) {
        copyFileSync(source, target, constants.COPYFILE_EXCL);
        chmodSync(target, 0o600);
      }
      else {
        const targetInfo = lstatSync(target);
        const tracked = await this.git(repo.path, ["ls-files", "--error-unmatch", "--", item.target]);
        if (!targetInfo.isFile() || targetInfo.size !== stat.size || tracked.code === 0 || sha256(readFileSync(target)) !== sha256(readFileSync(source))) {
          fail("Local file target already exists. DevHub preserves existing worktree files.", "local_file_conflict");
        }
      }
      entry.copied.push(key);
      this.save(entry);
    }
    if (entry.recipe.generated) {
      this.step(entry, "project-source");
      await prepareProject({ ...this.options, run: this.run }, entry, join(directory(this.model(entry), true), "source"), () => this.save(entry));
    }
  }

  private checkServices(entry: RecordEntry, selection?: string[]): void {
    const dead = entry.resources.containers.find(({ state, service }) =>
      (!selection?.length || selection.includes(service)) && ["dead", "exited", "restarting"].includes(state));
    if (dead) fail(`Service ${dead.service} is ${dead.state}. Check its feature logs.`, "service_exited");
  }
  private async up(entry: RecordEntry, model: string, selection?: string[]): Promise<void> {
    this.step(entry, selection?.length ? "bootstrap-services" : "compose-up");
    const flags = selection?.length ? ["--no-deps", "--wait", "--wait-timeout", String(entry.recipe.readySeconds ?? 90), ...selection] : [];
    const result = await this.docker.compose(entry, model, ["up", "-d", "--no-build", "--pull", "never", ...flags], 240_000);
    if (result.code !== 0 && /address pools? (?:have been fully subnetted|exhausted)|available, non-overlapping IPv4 address pool/i.test(result.stderr)) {
      fail("Docker has no free bridge subnet for this feature. Free an unused network or expand the host address pools.", "capacity_network", 503);
    }
    entry.resources = await this.docker.inspect(entry);
    this.save(entry);
    this.checkServices(entry, selection);
    if (result.code !== 0) {
      const reason = this.redact(entry, result.stderr.trim().split("\n").at(-1) ?? "").slice(0, 400);
      this.recordLog(entry, `compose up: ${result.stderr.slice(-4_000)}`);
      fail(`Could not start the isolated Compose project${reason ? `: ${reason}` : ""}`, "compose_up");
    }
  }

  private async launch(entry: RecordEntry, build: boolean, retryStep?: string): Promise<void> {
    if (entry.profile === "code") {
      await this.prepare(entry);
      entry.checksPassed = true;
      entry.observed = "ready";
      return;
    }
    await this.assertDisk(entry.worktreeRoot);
    await this.buildSlot(async () => {
      await this.prepare(entry);
      const model = directory(this.model(entry), true);
      if (!entry.configuration) {
        this.step(entry, "compose-config");
        const version = await this.run(["docker", "compose", "version", "--short"], { timeoutMs: 5000, maxOutputBytes: 1024 });
        if (version.code !== 0 || !composeSupported(version.stdout.trim())) fail("Feature environments require Docker Compose 2.30 or later", "compose_version", 503);
        entry.configuration = await renderCompose(this.run, entry.recipe, entry, model);
        this.save(entry);
      }
      await verifyComposePaths(entry, model);
      entry.resources = await this.docker.inspect(entry);
      this.step(entry, "images");
      await this.docker.ensureImages(entry, model, build);
      entry.resources = await this.docker.inspect(entry);
      this.save(entry);
      const first = entry.recipe.bootstrapServices;
      await this.up(entry, model, first);
      for (const phase of ["install", "migrate", "seed"] as const) {
        for (const step of entry.recipe.steps.filter((item) => item.phase === phase)) {
          if (entry.bootstrap[step.id] === "done") continue;
          if (entry.bootstrap[step.id] && step.retry === "manual" && retryStep !== step.id) fail(`Step ${step.id} may have run partially. Check its effects before using start --retry-step ${step.id}.`, "manual_step_retry");
          this.step(entry, "bootstrap:" + step.id);
          entry.bootstrap[step.id] = "running";
          this.save(entry);
          try {
            await this.runStep(entry, step);
            entry.bootstrap[step.id] = "done";
          } catch (error) {
            entry.bootstrap[step.id] = "failed";
            throw error;
          } finally { this.save(entry); }
        }
      }
      if (first?.length) await this.up(entry, model);
    });
    if (entry.recipe.native?.length) {
      this.step(entry, "native-start");
      await this.native.start(entry, entry.recipe);
    }
    this.step(entry, "readiness");
    const deadline = Date.now() + (entry.recipe.readySeconds ?? 90) * 1000;
    do {
      entry.resources = await this.docker.inspect(entry);
      this.checkServices(entry);
      entry.preview = await this.docker.endpoint(entry, entry.recipe);
      if (this.servicesReady(entry) && await this.native.ready(entry, entry.recipe) && await this.docker.health(entry.recipe, entry.preview, entry)) break;
      if (Date.now() >= deadline) fail("Required services or preview routes did not pass their health checks", "health_failed");
      await Bun.sleep(500);
    } while (true);
    for (const step of entry.recipe.steps.filter((item) => item.phase === "check")) {
      this.step(entry, "check:" + step.id);
      await this.runStep(entry, step);
    }
    if (entry.profile === "tests") {
      await this.runTests(entry);
    }
    this.step(entry, "preview-route");
    await this.syncDomain(entry, entry.preview);
    entry.checksPassed = true;
    entry.observed = "ready";
  }

  private servicesReady(entry: RecordEntry): boolean {
    return !!entry.configuration?.services.length && entry.configuration.services.every((service) => {
      const containers = entry.resources.containers.filter((container) => container.service === service);
      return containers.length > 0 && containers.every((container) => container.state === "running" && (!container.health || container.health === "healthy"));
    });
  }
  private async syncDomain(entry: RecordEntry, preview?: Environment["preview"]): Promise<void> {
    if (!entry.recipe.previewDomain && !entry.recipe.routes.some((route) => route.host)) return;
    const url = await this.lock("caddy", () => this.docker.syncDomain(entry, entry.recipe, this.model(entry), preview), 20);
    if (preview) preview.domainUrl = url;
  }
  private async observe(entry: RecordEntry): Promise<Environment["observationError"]> {
    if (entry.desired === "running" && entry.mission) {
      for (const repo of entry.repos) if (repo.prepared && !repo.removed) await this.refreshRepo(repo);
    }
    if (entry.profile === "code") {
      entry.observed = entry.pendingDestroy || entry.operation?.state === "interrupted" ? "error"
        : entry.desired === "running" ? (entry.checksPassed ? "ready" : "error") : entry.desired;
      return;
    }
    entry.resources = await this.docker.inspect(entry);
    const active = entry.resources.containers.some(({ state }) => state === "running" || state === "restarting");
    if (entry.desired !== "running") {
      entry.preview = undefined;
      const attention = stopAttention(entry) ?? (entry.pendingDestroy ? { code: "retirement_pending", message: "Retirement is incomplete. Inspect the failed step and resume through the operator CLI." } : undefined);
      entry.observed = attention ? "error" : entry.desired === "destroyed"
        ? (entry.resources.containers.length || entry.resources.networks.length ? "degraded" : "destroyed")
        : active ? "degraded" : "stopped";
      return attention;
    }
    const preview = await this.docker.endpoint(entry, entry.recipe);
    if (preview && entry.preview?.port === preview.port) {
      preview.domainUrl = entry.preview.domainUrl;
      preview.urls = entry.preview.urls;
    }
    entry.preview = preview;
    const initialized = entry.recipe.steps.filter(({ phase }) => ["install", "migrate", "seed"].includes(phase)).every(({ id }) => entry.bootstrap[id] === "done");
    if (entry.operation?.state === "interrupted" || (entry.operation?.state === "failed" && ["create", "start"].includes(entry.operation.action))) {
      entry.observed = "error";
      return;
    }
    entry.observed = "degraded";
    if (!entry.checksPassed || !initialized || !this.servicesReady(entry) || !await this.native.ready(entry, entry.recipe) || !await this.docker.health(entry.recipe, preview, entry)) return;
    for (const step of entry.recipe.steps.filter(({ phase }) => phase === "check")) {
      try { await this.runStep(entry, step, false); }
      catch (error) { return inspectError(error); }
    }
    entry.observed = "ready";
  }
  private markInterrupted(entry: RecordEntry): void {
    if (entry.operation?.state === "running" || (entry.observed === "creating" && !entry.operation)) {
      entry.operation = { ...(entry.operation ?? { id: randomUUID(), action: "create", step: "allocation", startedAt: entry.createdAt }),
        state: "interrupted", updatedAt: now(), error: { code: "interrupted", message: "The previous operation was interrupted. Inspect the feature before retrying." } };
      entry.observed = "error";
    }
  }
  async status(id: string): Promise<Environment> {
    const read = () => this.entry(id);
    read();
    const scheduler = await this.scheduler();
    try {
      return await this.lock(id, async () => {
        const entry = read();
        this.markInterrupted(entry);
        try {
          entry.observationError = await this.observe(entry);
        } catch (error) {
          entry.observationError = stopAttention(entry) ?? inspectError(error);
          entry.observed = "error";
          entry.preview = undefined;
        }
        this.save(entry);
        return this.present(entry, scheduler);
      });
    } catch (error) {
      if (!(error instanceof DevHubError) || error.code !== "operation_busy") throw error;
      return this.present(read(), scheduler);
    }
  }

  private async mutate(id: string, action: OperationAction, execute: (entry: RecordEntry) => Promise<void>): Promise<Environment> {
    this.entry(id);
    return this.lock(id, async () => {
      const entry = this.entry(id);
      this.markInterrupted(entry);
      return this.mutateLocked(entry, action, execute);
    });
  }

  private async mutateLocked(entry: RecordEntry, action: OperationAction, execute: (entry: RecordEntry) => Promise<void>): Promise<Environment> {
    if (entry.desired === "destroyed") {
      if (action === "exec" || action === "test") fail("This environment was destroyed", "environment_destroyed");
      if (action === "start") fail("This environment was destroyed. Create a new environment for further development.", "environment_destroyed");
      if (action === "stop") return this.present(entry);
    }
    const started = now();
    entry.operation = { id: randomUUID(), action, state: "running", step: action, startedAt: started, updatedAt: started };
    entry.activeAt = started;
    delete entry.observationError;
    if (action === "start") {
      await this.lock("allocation", () => {
        if (entry.profile !== "code") this.hasCapacity(entry.id);
        entry.desired = "running";
        entry.observed = "starting";
        entry.checksPassed = false;
        delete entry.stopRetry;
        this.save(entry);
      }, 25);
    } else {
      if (action === "stop") {
        entry.desired = "stopped";
        entry.observed = "stopping";
        delete entry.stopRetry;
      }
      this.save(entry);
    }
    try {
      await execute(entry);
      entry.operation.state = "succeeded";
    } catch (error) {
      const detail = inspectError(error);
      entry.operation.state = "failed";
      entry.operation.error = { ...detail, message: this.redact(entry, detail.message) };
      this.recordLog(entry, `${detail.code}: ${detail.message}`);
      if (["create", "start", "stop"].includes(action) || (action === "destroy" && entry.desired === "destroyed")) entry.observed = "error";
      try { if (entry.profile !== "code") entry.resources = await this.docker.inspect(entry); } catch { /* keep the last verified inventory */ }
    }
    entry.activeAt = entry.operation.updatedAt = now();
    if (action === "test" || action === "exec") entry.lastCheck = { state: entry.operation.state, at: entry.activeAt, step: entry.operation.step, code: entry.operation.error?.code };
    this.save(entry);
    return this.present(entry);
  }

  private async restart(entry: RecordEntry, build: boolean, retryStep?: string): Promise<void> {
    if (retryStep !== undefined && !entry.recipe.steps.some((step) => step.id === retryStep && step.retry === "manual" &&
        (entry.bootstrap[step.id] === "running" || entry.bootstrap[step.id] === "failed"))) fail("The requested step is not awaiting explicit retry", "invalid_step", 400);
    entry.buildRequested = build;
    this.save(entry);
    await this.launch(entry, build, retryStep);
  }
  start(id: string, build = false, retryStep?: string): Promise<Environment> {
    return this.mutate(id, "start", (entry) => this.restart(entry, build, retryStep));
  }
  async resume(id: string, retryStep?: string, options: { allowDestroy?: boolean } = {}): Promise<Environment> {
    this.entry(id);
    return this.lock(id, async () => {
      const entry = this.entry(id);
      this.markInterrupted(entry);
      const action = entry.operation?.action;
      if (entry.operation?.state !== "interrupted" && entry.operation?.state !== "failed") {
        fail("No failed or interrupted operation to resume", "not_resumable");
      }
      if (action === "destroy" && entry.pendingDestroy && options.allowDestroy && retryStep === undefined) {
        return this.mutateLocked(entry, "destroy", () => this.retire(entry, entry.pendingDestroy!));
      }
      if (action !== "create" && action !== "start") fail("This operation needs an explicit operator action", "not_resumable");
      return this.mutateLocked(entry, "start", () => this.restart(entry, entry.buildRequested === true, retryStep));
    });
  }
  stop(id: string): Promise<Environment> {
    return this.mutate(id, "stop", async (entry) => this.stopEntry(entry));
  }
  private async stopEntry(entry: RecordEntry): Promise<void> {
    if (entry.profile === "code") {
      if (entry.desired === "stopped") entry.observed = "stopped";
      return;
    }
    let proxyError: unknown, nativeError: unknown;
    this.step(entry, "remove-preview-route");
    try { await this.syncDomain(entry); } catch (error) { proxyError = error; }
    if (entry.recipe.native?.length) {
      this.step(entry, "native-stop");
      try { await this.native.stop(entry, entry.recipe); } catch (error) { nativeError = error; }
    }
    this.step(entry, "docker-stop");
    await this.docker.stop(await this.docker.inspect(entry));
    entry.preview = undefined;
    entry.resources = await this.docker.inspect(entry);
    if (entry.desired === "stopped") entry.observed = "stopped";
    if (nativeError) throw nativeError;
    if (proxyError) throw proxyError;
  }
  destroy(id: string, flags: DestroyOptions = {}): Promise<Environment> {
    if (flags.force && !flags.removeWorktrees) fail("Force requires explicit worktree removal", "invalid_option", 400);
    return this.mutate(id, "destroy", (entry) => this.retire(entry, flags));
  }

  private async retire(entry: RecordEntry, flags: DestroyOptions): Promise<void> {
    const owned = entry.repos.filter((repo) => !repo.external);
    if (flags.removeWorktrees) {
      if (!owned.length && entry.repos.length) fail("This checkout belongs to the caller. Retire without --remove-worktrees.", "external_worktree");
      this.step(entry, "verify-worktrees");
      for (const repo of owned.filter(({ removed }) => !removed)) await this.checkRemoval(entry, repo, flags.force);
    }
    // Only the operator can replay the request, and only after the worktrees passed the preflight.
    entry.pendingDestroy = { purgeData: flags.purgeData === true, removeWorktrees: flags.removeWorktrees === true, force: flags.force === true };
    entry.desired = "destroyed";
    entry.observed = "destroying";
    delete entry.stopRetry;
    await this.stopEntry(entry);
    if (entry.profile !== "code") {
      await this.native.destroy(entry, entry.recipe);
      this.step(entry, "docker-remove");
      await this.docker.remove(entry.resources, flags.purgeData === true);
      entry.resources = await this.docker.inspect(entry);
      this.save(entry);
      removePrivateData(this.model(entry));
      if (entry.recipe.generated && entry.recipe.isolation === "dedicated") {
        const envFile = join(this.model(entry), "source", "app.env");
        if (existsSync(envFile) && realpathSync(envFile) === envFile && lstatSync(envFile).isFile()) unlinkSync(envFile);
      }
    }
    if (flags.purgeData && entry.recipe.generated && entry.database) {
      this.step(entry, "drop-database");
      await purgeProjectDatabase({ ...this.options, run: this.run }, entry, join(this.model(entry), "source"));
      delete entry.database;
      this.save(entry);
    }
    if (flags.removeWorktrees) {
      for (const repo of owned.filter(({ removed }) => !removed)) {
        this.step(entry, "remove-worktree:" + repo.name);
        await this.lock(await this.repoLockKey(repo), async () => {
          if (await this.checkRemoval(entry, repo, flags.force)) {
            // Git refuses untracked files without --force: drop the verified, unchanged recipe copies first.
            if (!flags.force) {
              const copies = entry.recipe.localFiles.filter((item) => item.repository === repo.name);
              for (const target of unchangedCopies(repo.path, copies)) unlinkSync(join(repo.path, target));
            }
            await this.gitRequired(repo.source, ["worktree", "remove", ...(flags.force ? ["--force"] : []), "--", repo.path], "Git refused to remove the verified worktree");
          }
          repo.removed = true;
          this.save(entry);
        }, 20);
      }
    }
    if (flags.removeWorktrees && owned.every(({ removed }) => removed)) {
      const worktrees = join(entry.worktreeRoot, entry.id);
      if (existsSync(worktrees)) {
        directory(worktrees);
        try { rmdirSync(worktrees); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw error;
        }
      }
    }
    delete entry.pendingDestroy;
    entry.observed = "destroyed";
  }

  private async checkRemoval(entry: RecordEntry, repo: EnvironmentRepo, force = false): Promise<boolean> {
    if (repo.external) fail("This checkout belongs to the caller. Retire without --remove-worktrees.", "external_worktree");
    if (!await this.worktree(entry, repo)) return false;
    if (force) return true;
    const status = await this.gitRequired(repo.path, ["status", "--porcelain=v1", "--untracked-files=all", "--ignored=matching"], "Cannot verify worktree changes");
    const copies = entry.recipe.localFiles.filter((item) => item.repository === repo.name);
    if (removalBlockers(status, repo.path, copies).length) {
      fail(`Worktree ${repo.name} has changed, untracked, ignored or local files. Preserve the files or explicitly use --force with --remove-worktrees.`, "dirty_worktree");
    }
    // gitRun deliberately ignores submodule changes. Prevent recursive deletion of submodule work.
    const objects = await this.gitRequired(repo.path, ["ls-files", "--stage"], "Cannot verify worktree submodules");
    if (/^160000 /m.test(objects)) fail("The worktree contains a submodule. Use explicit force only after preserving its work.", "dirty_worktree");
    return true;
  }

  private async container(entry: RecordEntry, service: string, refresh = true) {
    if (refresh) entry.resources = await this.docker.inspect(entry);
    const matches = entry.resources.containers.filter((item) => item.service === service && item.state === "running");
    if (matches.length !== 1) fail("The selected service must have exactly one running container", "service_unavailable");
    return matches[0]!;
  }
  private async runStep(entry: RecordEntry, step: Step, log = true): Promise<void> {
    const container = await this.container(entry, step.service, log);
    const result = await this.docker.exec(container.id, step.argv, (step.timeoutSeconds ?? 60) * 1000, step.cwd);
    if (log || result.code !== 0) {
      const output = await this.redactContainerOutput(entry, container, result);
      this.recordLog(entry, [step.id, output.stdout, output.stderr].join("\n"));
    }
    if (result.code !== 0) fail(`Step ${step.id} exited with code ${result.code}. Consult the operation log.`, result.code === 124 || result.code === 137 ? "step_timeout" : "step_failed");
  }
  async logs(id: string, service?: string, tail = 100): Promise<{ service: string; stdout: string; stderr: string }[]> {
    const entry = this.entry(id);
    if (!Number.isInteger(tail) || tail < 1 || tail > 1000) fail("Log tail must be between 1 and 1000", "invalid_option", 400);
    const path = join(this.model(entry), "operations.log");
    const operations = [{ service: "operation", stdout: existsSync(path) ? readFileSync(path, "utf8").split("\n").slice(-tail - 1).join("\n") : "", stderr: "" }];
    if (service === "operation" || (entry.profile === "code" && !service)) return operations;
    if (entry.profile === "code") fail("Code missions have no service logs", "service_unavailable", 404);
    const resources = await this.docker.inspect(entry);
    const containers = resources.containers.filter((item) => !service || item.service === service);
    if (service && !containers.length) fail("No container for this feature service", "service_unavailable", 404);
    const result = await Promise.all(containers.map(async (item) => {
      const log = await this.docker.logs(item.id, tail);
      if (log.code !== 0) fail("Could not read feature container logs", "logs_unavailable");
      const { stdout, stderr } = await this.redactContainerOutput(entry, item, log);
      return { service: item.service, stdout, stderr };
    }));
    return service ? result : [...operations, ...result];
  }
  async exec(id: string, service: string, argv: string[], timeout = 60_000): Promise<ExecResult> {
    if (!argv.length || argv.length > 128 || !argv[0] || argv[0].startsWith("-") ||
        argv.some((arg) => typeof arg !== "string" || arg.length > 8192 || arg.includes("\0")) ||
        !Number.isSafeInteger(timeout) || timeout < 1 || timeout > 600_000) fail("Invalid command or timeout", "invalid_command", 400);
    let result: ExecResult | undefined;
    const final = await this.mutate(id, "exec", async (entry) => {
      if (entry.profile === "code") fail("Code missions have no containers", "service_unavailable");
      for (const repo of entry.repos) if (repo.external) await this.refreshRepo(repo);
      const container = await this.container(entry, service);
      const raw = await this.docker.exec(container.id, argv, timeout);
      result = await this.redactContainerOutput(entry, container, raw);
      if (raw.code !== 0) fail(`Command exited with code ${raw.code}`, "command_failed");
    });
    if (result) return result;
    const error = final.operation?.error;
    fail(error?.message ?? "Feature command could not run", error?.code ?? "command_failed");
  }
  test(id: string): Promise<Environment> {
    if (!this.entry(id).recipe.steps.some(({ phase }) => phase === "test")) fail("The recipe has no test command", "unsupported", 400);
    return this.mutate(id, "test", (entry) => this.runTests(entry));
  }
  private async runTests(entry: RecordEntry): Promise<void> {
    for (const repo of entry.repos) if (repo.external) await this.refreshRepo(repo);
    for (const step of entry.recipe.steps.filter(({ phase }) => phase === "test")) {
      this.step(entry, "test:" + step.id);
      try {
        await this.runStep(entry, step);
        entry.lastCheck = { state: "succeeded", step: step.id, at: now() };
      } catch (error) {
        entry.lastCheck = { state: "failed", step: step.id, at: now(), code: inspectError(error).code };
        throw error;
      }
    }
  }
  async preview(id: string) {
    const entry = await this.status(id);
    if (!entry.preview || entry.observed !== "ready") fail("The feature has no ready preview. Check its current status and logs.", "preview_unavailable");
    return entry.preview;
  }
  async reconcile(nowMs?: number): Promise<Environment[]> {
    const results: Environment[] = [];
    for (const old of this.entries()) {
      try {
        results.push(await this.lock(old.id, async () => {
          const entry = this.entry(old.id);
          this.markInterrupted(entry);
          try {
            const reconcileTime = nowMs ?? Date.now();
            const idle = reconcileTime - Date.parse(entry.activeAt) >= entry.idleMinutes * 60_000;
            const retryStop = entry.desired === "stopped" && (entry.stopRetry || (entry.operation?.action === "stop" &&
              (entry.operation.state === "failed" || entry.operation.state === "interrupted")));
            const retryDue = retryStop && !stopAttention(entry) && reconcileTime >= (entry.stopRetry?.retryAt ?? 0);
            if (retryDue || (entry.desired === "running" && idle)) {
              const time = now();
              entry.desired = "stopped";
              entry.observed = "stopping";
              delete entry.observationError;
              entry.operation = { id: randomUUID(), action: "stop", state: "running", step: retryStop ? "retry-stop" : "idle-stop", startedAt: time, updatedAt: time };
              this.save(entry);
              try {
                await this.stopEntry(entry);
              } catch (error) {
                const attempts = (entry.stopRetry?.attempts ?? 0) + 1;
                entry.stopRetry = { attempts, retryAt: (nowMs ?? Date.now()) + stopRetryDelayMs * 2 ** (attempts - 1) };
                throw error;
              }
              delete entry.stopRetry;
              entry.operation.state = "succeeded";
              entry.operation.updatedAt = now();
            } else {
              entry.observationError = await this.observe(entry);
              if (!entry.pendingDestroy && entry.desired === "destroyed" && entry.observed === "degraded" && entry.operation?.state === "interrupted") {
                await this.stopEntry(entry);
                await this.docker.remove(entry.resources, false);
                entry.resources = await this.docker.inspect(entry);
                entry.observed = "destroyed";
              } else if (!retryStop) {
                await this.syncDomain(entry, entry.observed === "ready" ? entry.preview : undefined);
              }
            }
          } catch (error) {
            entry.observed = "error";
            const detail = inspectError(error);
            entry.observationError = stopAttention(entry) ?? detail;
            if (entry.operation?.state === "running") {
              entry.operation.state = "failed";
              entry.operation.error = detail;
              entry.operation.updatedAt = now();
            }
          }
          this.save(entry);
          return this.present(entry);
        }));
      } catch (error) {
        if (!(error instanceof DevHubError) || error.code !== "operation_busy") throw error;
        results.push(this.present(this.entry(old.id)));
      }
    }
    return results;
  }
  async doctor() {
    const git = Bun.which("git");
    const commands: [string, string[]][] = [
      ["compose", ["docker", "compose", "version", "--short"]], ["engine", ["docker", "info", "--format", "{{.OSType}}"]],
      ["flock", [...lockCommand("/dev/null", 0), "true"]], ["timer", ["systemctl", "--user", "is-active", "devhub-feature-reconcile.timer"]],
    ];
    const checks = await Promise.all(commands.map(async ([name, argv]) => {
      try {
        const result = await this.run(argv, { timeoutMs: 5_000, maxOutputBytes: 16_000 });
        const output = result.stdout.trim();
        return { name, ok: result.code === 0 && (name !== "engine" || output === "linux") &&
          (name !== "compose" || composeSupported(output)), detail: output };
      } catch { return { name, ok: false, detail: "Unavailable" }; }
    }));
    for (const entry of this.entries()) {
      const attention = stopAttention(entry);
      if (attention) checks.push({ name: "stop:" + entry.id, ok: false, detail: attention.message });
    }
    return {
      provider: "docker-compose" as const, host: hostname(), checks: [{ name: "git", ok: git !== null, detail: git ?? "Unavailable" }, ...checks],
      capacity: { active: setting("DEVHUB_FEATURE_MAX_ACTIVE", 5, 100), builds: setting("DEVHUB_FEATURE_MAX_BUILDS", 2, 32), minFreeMiB: setting("DEVHUB_FEATURE_MIN_FREE_MIB", 2048, 1_048_576) },
      capabilities: { pause: false, snapshots: false, diskQuotas: false, distributed: false, remoteDocker: false },
    };
  }
  installTimer() { return installFeatureTimer(this.run, this.options.stateDir); }
}
