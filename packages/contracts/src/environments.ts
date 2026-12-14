export type MissionProfile = "code" | "tests" | "application";
export type DataService = "postgres" | "redis" | "rabbitmq" | "meilisearch" | "mailpit";
export interface NativeService {
  service: string;
  repository: string;
  cwd?: string;
  argv: string[];
  portVariable?: string;
  healthPath?: string;
}

export interface Recipe {
  version: 1;
  repositories: Record<string, { path: string; ref: string }>;
  compose: {
    repository: string;
    files: { repository: string; path: string }[];
    profiles: string[];
    services: string[];
    vars: Record<string, string>;
    secretFiles: Record<string, string>;
  };
  routes: { path: string; service: string; port: number; healthPath?: string; host?: string }[];
  /** Services launched before bootstrap. The other services start after migrations. */
  bootstrapServices?: string[];
  /** Explicit Compose service selection for a test-only mission. */
  testServices?: string[];
  /** Private, versioned data images. Keys are also the service names. */
  data?: Partial<Record<DataService, string>>;
  /** Appended to the private PostgreSQL DATABASE_URL and DB_URL, e.g. `serverVersion=16` for Doctrine. */
  databaseUrlQuery?: string;
  dataClients?: string[];
  /** Service to environment variable to route host label, optionally followed by a path: `api` or `mercure/.well-known/mercure`. */
  origins?: Record<string, Record<string, string>>;
  native?: NativeService[];
  /** Explicit host-to-container callback exceptions for trusted projects. */
  hostAccess?: string[];
  steps: {
    id: string;
    phase: "install" | "migrate" | "seed" | "check" | "test";
    service: string;
    argv: string[];
    cwd?: string;
    timeoutSeconds?: number;
    retry?: "safe" | "manual";
  }[];
  shared: { networks: string[]; volumes: string[] };
  /** shared may use approved external resources; dedicated refuses them; hardened also drops privileges and Internet access. */
  isolation: "shared" | "dedicated" | "hardened";
  /** Hardened services can keep selected capabilities. Dedicated and hardened services can opt into Internet access. */
  capabilities: Record<string, string[]>;
  internet: string[];
  resources: { cpus: number; memoryMiB: number; pids?: number; budget?: { cpus: number; memoryMiB: number } };
  idleMinutes: number;
  localFiles: { repository: string; source: string; target: string }[];
  previewDomain?: string;
  /** Set by DevHub, never read from a recipe file: the recipe was derived from this DevHub project. */
  generated?: { project: string };
  /** Set by DevHub for a generated recipe: how long launch waits for readiness (default 90). */
  readySeconds?: number;
}

export interface CreateEnvironment {
  project: string;
  feature: string;
  refs?: Record<string, string>;
  branches?: Record<string, string>;
  newBranch?: string;
  /** Trusted operator explicitly allowed the recipe to start host processes. */
  allowNative?: boolean;
  /** The operator chose the original managed project network and a private copy of its PostgreSQL database. */
  copyDatabase?: boolean;
  mission?: string;
  profile?: MissionProfile;
  /** Local operator only. A "*" entry matches the current checkout to the recipe. */
  worktrees?: Record<string, string>;
  /** Ordered refs per repository to combine with its base. */
  integrate?: Record<string, string[]>;
  idempotencyKey?: string;
  build?: boolean;
}
export interface DestroyOptions { purgeData?: boolean; removeWorktrees?: boolean; force?: boolean }

export type Observed = "creating" | "starting" | "ready" | "degraded" | "error" | "stopping" | "stopped" | "destroying" | "destroyed";
export interface EnvironmentRepo {
  name: string; source: string; path: string; ref: string; sha: string;
  branch: string; attach: boolean; prepared: boolean; removed?: boolean;
  external?: boolean;
  dirty?: boolean;
  head?: string;
  inputs?: { ref: string; sha: string }[];
}
export interface EnvironmentOperation {
  id: string;
  action: "create" | "start" | "stop" | "destroy" | "test" | "exec";
  state: "running" | "succeeded" | "failed" | "interrupted";
  step: string;
  startedAt: string;
  updatedAt: string;
  error?: { code: string; message: string };
}
export interface EnvironmentResources {
  containers: { id: string; name: string; service: string; state: string; health?: string; imageId: string }[];
  networks: { name: string; id: string }[];
  volumes: { name: string }[];
  images: { reference: string; id: string }[];
}
export interface Preview {
  url: string;
  port: number;
  tunnel: { remoteHost: "127.0.0.1"; remotePort: number };
  domainUrl?: string;
  /** Stable browser origins by route host label. */
  urls?: Record<string, string>;
}
export interface Environment {
  id: string; project: string; feature: string; slug: string; composeProject: string;
  provider: "docker-compose" | "git"; host: string;
  mission?: string;
  profile?: MissionProfile;
  nativePorts?: Record<string, number>;
  nativeBinds?: Record<string, string>;
  idle?: { eligibleAt?: string; scheduler: "server" | "timer" | "inactive" | "unknown" };
  lastCheck?: { state: "succeeded" | "failed"; at: string; step: string; code?: string };
  repos: EnvironmentRepo[];
  desired: "running" | "stopped" | "destroyed";
  observed: Observed;
  operation?: EnvironmentOperation;
  observationError?: { code: string; message: string };
  createdAt: string; activeAt: string; idleMinutes: number;
  configuration?: {
    fingerprint: string; services: string[]; volumes: string[];
    networks: string[]; images: string[]; serviceImages: Record<string, string>;
  };
  resources: EnvironmentResources;
  preview?: Preview;
  bootstrap: Record<string, "running" | "done" | "failed">;
  /** Private Postgres database of a feature of a DevHub project, kept until purged. */
  database?: string;
}

export interface EnvironmentPlan {
  project: string; feature: string; mission?: string; profile: MissionProfile;
  repos: Pick<EnvironmentRepo, "name" | "source" | "ref" | "sha" | "branch" | "external" | "dirty" | "inputs">[];
  services: string[]; data: string[]; routes: Recipe["routes"]; resources: Recipe["resources"];
  isolation: Recipe["isolation"];
  internet?: string[]; dataImages?: Recipe["data"]; nativeServices?: string[];
  databaseMode?: "private" | "copy";
}
export interface AdoptionPreview {
  project: string;
  applied: boolean;
  evidence: string[];
  unresolved: string[];
  recipe?: Partial<Recipe>;
}
export interface EnvironmentsPort {
  recipes(): { id: string }[];
  bindRecipe?(id: string, template: string, repositories: Record<string, string>, apply: boolean): Promise<{
    id: string; applied: boolean; path: string; isolation: Recipe["isolation"];
    repositories: { name: string; path: string; ref: string; sha: string }[];
    services: string[]; routes: Recipe["routes"]; steps: Pick<Recipe["steps"][number], "id" | "phase" | "service">[];
  }>;
  create(input: CreateEnvironment): Promise<Environment>;
  resume?(id: string, retryStep?: string, options?: { allowDestroy?: boolean }): Promise<Environment>;
  plan?(input: CreateEnvironment): Promise<EnvironmentPlan>;
  identify?(here: string): Promise<string>;
  locate?(selector: { project?: string; mission?: string; here?: string }): Promise<Environment>;
  adopt?(project: string, options: { apply: boolean; corrections?: string }): Promise<AdoptionPreview>;
  list(): Environment[];
  /** Optional: list with the scheduler probed once. Older hosts only offer list(). */
  listCurrent?(): Promise<Environment[]>;
  status(id: string): Promise<Environment>;
  start(id: string, build?: boolean, retryStep?: string): Promise<Environment>;
  stop(id: string): Promise<Environment>;
  destroy(id: string, options?: DestroyOptions): Promise<Environment>;
  logs(id: string, service?: string, tail?: number): Promise<{ service: string; stdout: string; stderr: string }[]>;
  exec(id: string, service: string, argv: string[], timeout?: number): Promise<{ code: number; stdout: string; stderr: string }>;
  test(id: string): Promise<Environment>;
  preview(id: string): Promise<Preview>;
  reconcile(): Promise<Environment[]>;
  doctor(): Promise<unknown>;
  installTimer(): Promise<unknown>;
}
