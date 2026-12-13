import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Executor } from "@devhub/contracts";
import { FeatureDocker } from "./docker";
import type { Environment, EnvironmentResources, Preview, Recipe } from "@devhub/contracts";

const environment: Environment = {
  id: "ef-0123456789abcdef0123456789abcdef",
  project: "shop",
  feature: "checkout",
  slug: "shop-checkout",
  composeProject: "devhub-ef-0123456789abcdef0123456789abcdef",
  provider: "docker-compose",
  host: "local",
  repos: [],
  desired: "running",
  observed: "ready",
  createdAt: "now",
  activeAt: "now",
  idleMinutes: 30,
  configuration: {
    fingerprint: "fingerprint",
    services: ["api"],
    volumes: [],
    networks: [],
    images: [],
    serviceImages: {},
  },
  resources: { containers: [], networks: [], volumes: [], images: [] },
  bootstrap: {},
};

const preview = (port: number): Preview => ({ url: `http://127.0.0.1:${port}`, port, tunnel: { remoteHost: "127.0.0.1", remotePort: port } });
const localhostRecipe = {
  routes: [
    { host: "web", path: "/", service: "web", port: 3000 },
    { host: "api", path: "/", healthPath: "/ready", service: "api", port: 8080 },
    { host: "api", path: "/callback", service: "web", port: 3000 },
    { host: "admin", path: "/", service: "api", port: 8080 },
    { path: "/legacy", service: "api", port: 8080 },
  ],
  native: [{ service: "web", repository: "web", argv: ["web"] }],
} as Recipe;

function resourceResult(argv: string[], caseName: string): { code: number; stdout: string; stderr: string } {
  if (argv[1] === "ps" && argv.includes("-aq")) return { code: 0, stdout: caseName === "container" ? "container-1\n" : "", stderr: "" };
  if (argv[1] === "container" && argv[2] === "inspect") return { code: 0, stdout: `container-1\t/api\tapi\trunning\t\tsha256:image\tother-feature\t${environment.composeProject}\n`, stderr: "" };
  if (argv[1] === "volume" && argv[2] === "ls") return { code: 0, stdout: caseName === "volume" ? "shop-data\n" : "", stderr: "" };
  if (argv[1] === "volume" && argv[2] === "inspect") return { code: 0, stdout: `other-feature\t${environment.composeProject}\n`, stderr: "" };
  if (argv[1] === "network" && argv[2] === "ls") return { code: 0, stdout: caseName === "network" ? "feature-net\n" : "", stderr: "" };
  if (argv[1] === "network" && argv[2] === "inspect") return { code: 0, stdout: `network-id\tother-feature\t${environment.composeProject}\n`, stderr: "" };
  return { code: 0, stdout: "", stderr: "" };
}

test("Docker 29 omits Health for services without a health check", async () => {
  const run: Executor = async (argv) => {
    const result = resourceResult(argv, "container");
    if (argv[1] === "container" && argv[2] === "inspect") {
      if (argv[4]!.includes(".State.Health")) return { code: 1, stdout: "", stderr: 'map has no entry for key "Health"' };
      expect(argv[4]).toContain('index .State "Health"');
      result.stdout = result.stdout.replace("other-feature", environment.id);
    }
    return result;
  };
  const { containers } = await new FeatureDocker(run, "/infra").inspect(environment);
  expect(containers).toHaveLength(1);
  expect(containers[0]).toMatchObject({ service: "api", state: "running" });
  expect(containers[0]?.health).toBeUndefined();
});

for (const caseName of ["container", "volume", "network"] as const) {
  test(`inspection rejects a ${caseName} with mismatched feature ownership before it can be removed`, async () => {
    const calls: string[][] = [];
    const run: Executor = async (argv) => { calls.push(argv); return resourceResult(argv, caseName); };
    const candidate: Environment = {
      ...environment,
      configuration: {
        ...environment.configuration!,
        volumes: caseName === "volume" ? ["shop-data"] : [],
        networks: caseName === "network" ? ["feature-net"] : [],
      },
    };
    const docker = new FeatureDocker(run, "/infra");

    await expect((async () => {
      const verified = await docker.inspect(candidate);
      await docker.stop(verified);
      await docker.remove(verified, true);
    })()).rejects.toMatchObject({ code: "ownership_conflict" });
    expect(calls[0]).toContain(`label=com.docker.compose.project=${environment.composeProject}`);
    expect(calls.some((argv) => argv[1] === "rm" || argv[1] === "stop" || argv[1] === "network" && argv[2] === "rm" || argv[1] === "volume" && argv[2] === "rm")).toBe(false);
  });
}

test("remove keeps verified named volumes unless purgeData is explicitly enabled", async () => {
  const calls: string[][] = [];
  const run: Executor = async (argv) => { calls.push(argv); return { code: 0, stdout: "", stderr: "" }; };
  const resources: EnvironmentResources = {
    containers: [{ id: "container-1", name: "api", service: "api", state: "exited", imageId: "sha256:image" }],
    networks: [{ id: "network-1", name: "feature-net" }],
    volumes: [{ name: "shop-data" }],
    images: [],
  };
  const docker = new FeatureDocker(run, "/infra");

  await docker.remove(resources, false);
  expect(calls).toContainEqual(["docker", "rm", "container-1"]);
  expect(calls).toContainEqual(["docker", "network", "rm", "network-1"]);
  expect(calls.some((argv) => argv[1] === "volume" && argv[2] === "rm")).toBe(false);

  calls.length = 0;
  await docker.remove(resources, true);
  expect(calls).toContainEqual(["docker", "volume", "rm", "shop-data"]);
});

test("feature aliases use both loopback families and dispatch named routes to the assigned native or gateway port", async () => {
  const root = mkdtempSync(join(tmpdir(), "devhub-feature-aliases-"));
  const previous = process.env.DEVHUB_FEATURE_PROXY_PORT;
  process.env.DEVHUB_FEATURE_PROXY_PORT = "8090";
  try {
    const config = join(root, "data", "caddy");
    const sites = join(config, "sites"), state = join(root, "state");
    mkdirSync(sites, { recursive: true }); mkdirSync(state);
    let reloads = 0;
    const run: Executor = async (argv) => {
      if (argv[1] === "inspect") return { code: 0, stdout: `running\t${config}\n`, stderr: "" };
      if (argv.includes("reload")) reloads++;
      return { code: 0, stdout: "", stderr: "" };
    };
    const docker = new FeatureDocker(run, root);
    const env = { ...environment, nativePorts: { web: 31001 }, nativeBinds: { web: "172.17.0.1" } };
    const endpoint = preview(32001);
    expect(await docker.syncDomain(env, localhostRecipe, state, endpoint)).toBe("http://web-shop-checkout-01234567.localhost:8090");
    expect(endpoint.urls).toEqual({
      web: "http://web-shop-checkout-01234567.localhost:8090", api: "http://api-shop-checkout-01234567.localhost:8090",
      admin: "http://admin-shop-checkout-01234567.localhost:8090",
    });
    const file = join(sites, env.id + ".caddy");
    const rendered = readFileSync(file, "utf8");
    const [web, api] = rendered.split("http://api-shop-checkout-01234567.localhost");
    expect(web).toContain("http://web-shop-checkout-01234567.localhost {\n\tbind 127.0.0.1 ::1\n\treverse_proxy 172.17.0.1:31001\n}");
    expect(api).toContain("\tbind 127.0.0.1 ::1");
    expect(api).toMatch(/path \/callback \/callback\/\*\n\s*reverse_proxy @\w+ 172\.17\.0\.1:31001\n\s*reverse_proxy 127\.0\.0\.1:32001/);
    expect(rendered).toContain("http://admin-shop-checkout-01234567.localhost {\n\tbind 127.0.0.1 ::1\n\treverse_proxy 127.0.0.1:32001\n}");
    expect(rendered.match(/^http:\/\//gm)).toHaveLength(3);

    const retry = preview(32001);
    await docker.syncDomain(env, localhostRecipe, state, retry);
    expect(retry.urls).toEqual(endpoint.urls);
    expect(reloads).toBe(1);

    await expect(docker.syncDomain({ ...env, nativeBinds: { web: "0.0.0.0" } }, localhostRecipe, state, preview(32001))).rejects.toMatchObject({ code: "preview_port" });
    expect(readFileSync(file, "utf8")).toBe(rendered);

    const custom = preview(32002);
    expect(await docker.syncDomain(env, { ...localhostRecipe, previewDomain: "dev.example.invalid" }, state, custom)).toBe("http://shop-checkout-01234567.dev.example.invalid:8090");
    expect(custom.urls?.api).toBe("http://api-shop-checkout-01234567.dev.example.invalid:8090");
    expect(readFileSync(file, "utf8").match(/^http:\/\//gm)).toHaveLength(4);
  } finally {
    if (previous === undefined) delete process.env.DEVHUB_FEATURE_PROXY_PORT;
    else process.env.DEVHUB_FEATURE_PROXY_PORT = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test("Docker probes each named Host at the IPv4 gateway before aliases exist and skips native routes", async () => {
  const run: Executor = async () => { throw new Error("Unexpected Docker command"); };
  const docker = new FeatureDocker(run, "/infra");
  const fetcher = spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 200 }));
  try {
    expect(await docker.health(localhostRecipe, preview(32001), environment)).toBe(true);
    expect(fetcher.mock.calls.map(([url, options]) => [url, new Headers(options?.headers).get("Host"), options?.redirect])).toEqual([
      ["http://127.0.0.1:32001/ready", "api-shop-checkout-01234567.localhost", "manual"],
      ["http://127.0.0.1:32001/", "admin-shop-checkout-01234567.localhost", "manual"],
      ["http://127.0.0.1:32001/legacy", null, "manual"],
    ]);
    fetcher.mockResolvedValue(new Response(null, { status: 302 }));
    expect(await docker.health(localhostRecipe, preview(32001), environment)).toBe(false);
  } finally { fetcher.mockRestore(); }
});

test("a native-only preview has a raw URL and a loopback tunnel endpoint", async () => {
  const run: Executor = async () => { throw new Error("Unexpected Docker command"); };
  const docker = new FeatureDocker(run, "/infra");
  const recipe = { ...localhostRecipe, routes: [localhostRecipe.routes[0]!] };
  const env = { ...environment, nativePorts: { web: 31001 } };
  expect(await docker.endpoint(env, recipe)).toEqual(preview(31001));
  const bridgeEndpoint = await docker.endpoint({ ...env, nativeBinds: { web: "172.17.0.1" } }, recipe);
  expect(bridgeEndpoint).toEqual({ url: "http://172.17.0.1:31001", port: 31001, tunnel: { remoteHost: "127.0.0.1", remotePort: Number(process.env.DEVHUB_FEATURE_PROXY_PORT ?? 80) } });
  expect(await docker.health(recipe)).toBe(true);
});

test("a failed Caddy reload remains retryable even after removing the route file", async () => {
  const root = mkdtempSync(join(tmpdir(), "devhub-feature-proxy-"));
  try {
    const config = join(root, "data", "caddy");
    const sites = join(config, "sites"), state = join(root, "state");
    mkdirSync(sites, { recursive: true }); mkdirSync(state);
    let reloads = 0;
    let denyReload = false;
    const run: Executor = async (argv) => {
      if (argv[1] === "inspect") return { code: 0, stdout: `running\t${config}\n`, stderr: "" };
      if (argv.includes("reload")) reloads++;
      return { code: denyReload ? 1 : 0, stdout: "", stderr: "" };
    };
    const docker = new FeatureDocker(run, root);
    const recipe: Recipe = { ...localhostRecipe, routes: [], previewDomain: "dev.example.invalid" };
    const url = await docker.syncDomain(environment, recipe, state, preview(32001));
    expect(await docker.syncDomain(environment, recipe, state, preview(32002))).toBe(url);
    const route = join(sites, environment.id + ".caddy");
    expect(readFileSync(route, "utf8")).toContain("127.0.0.1:32002");
    denyReload = true;
    await expect(docker.syncDomain(environment, recipe, state)).rejects.toMatchObject({ code: "proxy_reload" });
    expect(existsSync(route)).toBe(false);
    expect(existsSync(join(state, "proxy-reload-pending"))).toBe(true);
    denyReload = false;
    await docker.syncDomain(environment, recipe, state);
    expect(reloads).toBe(4);
    expect(existsSync(join(state, "proxy-reload-pending"))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
