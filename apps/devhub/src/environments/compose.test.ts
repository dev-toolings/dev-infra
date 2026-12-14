import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Catalog } from "../catalog";
import type { Executor } from "@devhub/contracts";
import type { Environment, Recipe } from "@devhub/contracts";
import { renderCompose, verifyComposePaths } from "./compose";
import { privateDataSecrets } from "./data-services";
import { Environments } from "./index";
import { routeHostname, routeOrigin } from "./service-origins";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "devhub-env-compose-")); dirs.push(root);
  const repo = join(root, "repo"), output = join(root, "runtime");
  mkdirSync(join(repo, "app"), { recursive: true }); mkdirSync(output);
  writeFileSync(join(repo, "compose.yml"), "services:\n  api:\n    build: ./app\n    networks: [default]\nnetworks:\n  default: {}\n");
  writeFileSync(join(repo, "app", "Dockerfile"), "FROM alpine:3\n");
  const recipe: Recipe = {
    version: 1, repositories: { app: { path: repo, ref: "main" } },
    compose: { repository: "app", files: [{ repository: "app", path: "compose.yml" }], profiles: [], services: ["api"], vars: { APP_MODE: "test" }, secretFiles: {} },
    routes: [{ path: "/api", service: "api", port: 8080 }, { path: "/", service: "api", port: 8080 }], steps: [], shared: { networks: [], volumes: [] }, isolation: "shared", capabilities: {}, internet: [],
    resources: { cpus: 1, memoryMiB: 512 }, idleMinutes: 30, localFiles: [],
  };
  const env: Environment = {
    id: "demo-feature", project: "demo", feature: "feature", slug: "demo-feature", composeProject: "devhub-demo-feature", provider: "docker-compose", host: "local",
    repos: [{ name: "app", source: "local", path: repo, ref: "main", sha: "abc", branch: "main", attach: true, prepared: true }],
    desired: "running", observed: "creating", createdAt: "now", activeAt: "now", idleMinutes: 30, resources: { containers: [], networks: [], volumes: [], images: [] }, bootstrap: {},
  };
  const model: Record<string, any> = {
    services: { api: { build: { context: join(repo, "app"), dockerfile: "Dockerfile" }, networks: { default: {} }, volumes: [] } },
    networks: { default: {} }, volumes: {},
  };
  const commands: string[][] = [];
  const run: Executor = async (argv) => {
    commands.push(argv);
    const input = argv.indexOf("-f");
    const body = argv.includes("/dev/null") && input >= 0 ? readFileSync(argv[input + 1]!, "utf8") : JSON.stringify(model);
    return { code: 0, stdout: body, stderr: "" };
  };
  return { root, repo, output, recipe, env, model, run, commands };
}

test("renders an isolated Compose model and a path preserving gateway", async () => {
  const f = fixture();
  const result = await renderCompose(f.run, f.recipe, f.env, f.output);
  const model = JSON.parse(readFileSync(join(f.output, "compose.json"), "utf8"));
  const caddy = readFileSync(join(f.output, "Caddyfile"), "utf8");
  expect(result.services).toEqual(["api", "devhub-preview"]);
  expect(result.serviceImages.api).toMatch(/^devhub-env-[a-f0-9]{12}-[a-f0-9]{12}:latest$/);
  expect(result.serviceImages["devhub-preview"]).toContain("caddy:2.11.9-alpine@sha256:");
  expect(model.services.api.labels["com.devhub.feature"]).toBe("demo-feature");
  expect(model.services.api.deploy.resources.limits).toEqual({ cpus: "1", memory: "512M", pids: 512 });
  expect(model.services["devhub-preview"].ports).toEqual([{ target: 8080, host_ip: "127.0.0.1", protocol: "tcp" }]);
  expect(result.networks).toHaveLength(1);
  expect(Object.keys(model.services["devhub-preview"].networks)).toEqual(["default"]);
  expect(model.services.api.networks.default.aliases).toHaveLength(2);
  expect(caddy).toContain("path /api /api/*");
  expect(caddy).toContain("reverse_proxy api-");
  expect(caddy.indexOf("handle /__devhub_health")).toBeLessThan(caddy.indexOf("handle @route_"));
  expect(caddy).toContain("respond 200");
  expect(caddy).toContain("handle {");
  expect(f.commands[0]).toContain("--env-file");
  expect(f.commands[0]!.some((arg) => arg.endsWith("/compose.vars"))).toBe(true);
  expect(f.commands.at(-1)).toContain("/dev/null");
  expect(readFileSync(join(f.output, "compose.vars"), "utf8")).toContain("DEVHUB_REPO_APP='");
  expect(model.services.api.ports).toBeUndefined();
  expect(verifyComposePaths(f.env, f.output)).toBe(result.fingerprint);
});

test("keeps env_file and secret contents out of the persisted Compose files", async () => {
  const f = fixture();
  f.env.id = `ef-${"a".repeat(32)}`;
  f.env.composeProject = `devhub-${f.env.id}`;
  const stateDir = join(f.root, "state"), infraDir = join(f.root, "infra");
  const output = join(stateDir, "feature-environments", f.env.id);
  const envFile = join(f.repo, "service.env"), secretFile = join(f.root, "service-secret");
  const sentinel = "fixture-credential-sentinel";
  const secretSentinel = "fixture-secret-file-sentinel";
  writeFileSync(envFile, `API_TOKEN=${sentinel}\n`);
  writeFileSync(secretFile, secretSentinel);
  writeFileSync(join(f.repo, "compose.yml"), "services:\n  api:\n    build: ./app\n    env_file: ${SERVICE_ENV:-service.env}\n");
  f.recipe.compose.secretFiles.SERVICE_SECRET = secretFile;
  f.model.services.api.env_file = [{ path: envFile, required: true }];
  f.model.services.api.environment = { APP_MODE: "test" };
  f.model.services.api.secrets = [{ source: "service_secret" }];
  f.model.secrets = { service_secret: { file: secretFile } };
  const run: Executor = async (argv) => {
    const result = await f.run(argv);
    const model = JSON.parse(result.stdout);
    const override = argv[argv.lastIndexOf("-f") + 1]!;
    if (argv.includes("--no-interpolate")) {
      model.services.api.env_file = [{ path: "${SERVICE_ENV:-service.env}", required: true }];
    } else if (override.endsWith("env-files.yml")) {
      const yaml = readFileSync(override, "utf8");
      expect(yaml).toContain("env_file: !reset []");
      expect(yaml.includes(sentinel)).toBe(false);
      model["x-devhub-env-files"] = { api: [{ path: "service.env", required: true }] };
      delete model.services.api.env_file;
    } else {
      // Some Compose releases still resolve env_file when only --no-env-resolution is set.
      const token = readFileSync(envFile, "utf8").trim().split("=")[1];
      model.services.api.environment.API_TOKEN = token;
      delete model.services.api.env_file;
    }
    return { ...result, stdout: JSON.stringify(model) };
  };

  const catalog = new Catalog({ stateDir, infraDir });
  try {
    const result = await renderCompose(run, f.recipe, f.env, output);
    const model = JSON.parse(readFileSync(join(output, "compose.json"), "utf8"));
    expect(model.services.api.environment).toEqual({ APP_MODE: "test" });
    expect(model.services.api.env_file).toEqual([{ path: envFile, required: true }]);
    expect(model.secrets.service_secret.file).toBe(secretFile);
    expect(verifyComposePaths(f.env, output)).toBe(result.fingerprint);

    f.recipe.steps.push({ id: "smoke", phase: "test", service: "api", argv: ["printenv", "API_TOKEN"] });
    catalog.putRecord("feature_environments", f.env.id, { ...f.env, observed: "ready", configuration: result, recipe: f.recipe });
    const environments = new Environments({ catalog, stateDir, infraDir, run: async (argv) => {
      const [command, action] = argv.slice(4);
      let stdout = "";
      if (command === "ps") stdout = "container-1\n";
      if (command === "container" && action === "inspect") {
        stdout = argv.includes("{{json .Config.Env}}") ? JSON.stringify([`API_TOKEN=${sentinel}`])
          : `container-1\t/api\tapi\trunning\t\tsha256:image\t${f.env.id}\t${f.env.composeProject}\n`;
      }
      if (command === "image" && action === "inspect") stdout = `sha256:image\t${f.env.id}\n`;
      if (command === "exec") stdout = `${sentinel}\n`;
      return { code: 0, stdout, stderr: "" };
    } });
    expect((await environments.test(f.env.id)).operation).toMatchObject({ state: "succeeded" });
    expect(readFileSync(join(output, "operations.log"), "utf8")).toContain("[redacted]");
    for (const file of readdirSync(output)) {
      const contents = readFileSync(join(output, file), "utf8");
      expect(contents.includes(sentinel) || contents.includes(secretSentinel)).toBe(false);
    }
  } finally {
    catalog.close();
  }
});

test("removes fixed names and host publications and rejects filesystem paths outside repositories", async () => {
  const fixed = fixture();
  fixed.model.services.api.container_name = "shared-api";
  fixed.model.services.api.ports = [{ target: 8080, published: "8080", host_ip: "0.0.0.0" }];
  await renderCompose(fixed.run, fixed.recipe, fixed.env, fixed.output);
  const fixedModel = JSON.parse(readFileSync(join(fixed.output, "compose.json"), "utf8"));
  expect(fixedModel.services.api.container_name).toBeUndefined();
  expect(fixedModel.services.api.ports).toBeUndefined();

  const path = fixture();
  const outside = mkdtempSync(join(tmpdir(), "devhub-env-outside-")); dirs.push(outside);
  path.model.services.api.volumes = [{ type: "bind", source: outside, target: "/outside" }];
  await expect(renderCompose(path.run, path.recipe, path.env, path.output)).rejects.toThrow("escapes the confirmed environment repositories");
});

test("rejects Compose include and extends before calling Docker", async () => {
  const f = fixture();
  writeFileSync(join(f.repo, "compose.yml"), "include:\n  - other.yml\nservices:\n  api: {}\n");
  await expect(renderCompose(f.run, f.recipe, f.env, f.output)).rejects.toThrow("Compose include is not supported");
  expect(f.commands).toHaveLength(0);
});

test("uses enabled profile services when service selection is implicit and omits the gateway without routes", async () => {
  const f = fixture();
  f.recipe.compose.services = [];
  f.recipe.routes = [];
  f.model.services.hidden = { profiles: ["optional"], image: "alpine:3" };
  const result = await renderCompose(f.run, f.recipe, f.env, f.output);
  expect(result.services).toEqual(["api"]);
  expect(result.images).toEqual([result.serviceImages.api]);
  expect(result.serviceImages["devhub-preview"]).toBeUndefined();
  expect(readFileSync(join(f.output, "compose.json"), "utf8")).not.toContain("devhub-preview");
});

test("an approved Compose secret grants access to only that file", async () => {
  const f = fixture();
  const approved = join(f.root, "approved"), neighbor = join(f.root, "neighbor");
  writeFileSync(approved, "fixture");
  writeFileSync(neighbor, "fixture");
  f.recipe.compose.secretFiles.SECRET_SOURCE = approved;
  f.model.secrets = { configured: { file: approved } };
  await renderCompose(f.run, f.recipe, f.env, f.output);
  f.model.secrets.configured.file = neighbor;
  await expect(renderCompose(f.run, f.recipe, f.env, f.output)).rejects.toThrow("escapes the confirmed environment repositories");
  f.model.secrets.configured.file = approved;
  f.model.services.api.volumes = [{ type: "bind", source: approved, target: "/unapproved" }];
  await expect(renderCompose(f.run, f.recipe, f.env, f.output)).rejects.toThrow("escapes the confirmed environment repositories");
});

test("rejects a Compose-declared anonymous data volume", async () => {
  const f = fixture();
  f.model.services.api.volumes = [{ type: "volume", target: "/var/data" }];
  await expect(renderCompose(f.run, f.recipe, f.env, f.output)).rejects.toThrow("anonymous volume");
});

test("hardened isolation drops privileges, runs worktree writers as the host user and cuts Internet access", async () => {
  const f = fixture();
  f.recipe.isolation = "hardened";
  f.recipe.capabilities = { db: ["CHOWN", "SETUID", "SETGID"] };
  f.recipe.internet = ["db"];
  f.recipe.compose.services = ["api", "db"];
  f.model.services.api.volumes = [{ type: "bind", source: f.repo, target: "/app" }];
  f.model.services.db = { image: "postgres:16-alpine", networks: { default: {} } };
  const result = await renderCompose(f.run, f.recipe, f.env, f.output);
  const model = JSON.parse(readFileSync(join(f.output, "compose.json"), "utf8"));
  const { api, db, "devhub-preview": gateway } = model.services;
  for (const service of [api, db, gateway]) {
    expect(service.cap_drop).toEqual(["ALL"]);
    expect(service.security_opt).toEqual(["no-new-privileges:true"]);
  }
  expect(api.cap_add).toBeUndefined();
  expect(db.cap_add).toEqual(["CHOWN", "SETUID", "SETGID"]);
  expect(api.user).toBe(`${process.getuid!()}:${process.getgid!()}`);
  expect(db.user).toBeUndefined();
  expect(gateway.user).toBe(api.user);
  expect(model.networks.default.internal).toBe(true);
  const outside = Object.keys(model.networks).filter((key) => !model.networks[key].internal);
  expect(outside).toHaveLength(2);
  expect(outside.filter((key) => Object.hasOwn(gateway.networks, key))).toHaveLength(1);
  expect(outside.filter((key) => Object.hasOwn(db.networks, key))).toHaveLength(1);
  expect(Object.keys(api.networks).every((key) => model.networks[key].internal)).toBe(true);
  expect(result.networks).toHaveLength(3);
});

test("hardened isolation runs a read-only worktree reader as the host user, since root without capabilities cannot read it", async () => {
  const f = fixture();
  f.recipe.isolation = "hardened";
  f.model.services.api.volumes = [{ type: "bind", source: f.repo, target: "/app", read_only: true }];
  await renderCompose(f.run, f.recipe, f.env, f.output);
  const { api } = JSON.parse(readFileSync(join(f.output, "compose.json"), "utf8")).services;
  expect(api.user).toBe(`${process.getuid!()}:${process.getgid!()}`);
  f.model.services.api.user = "root";
  await expect(renderCompose(f.run, f.recipe, f.env, f.output)).rejects.toThrow("runs as root with a worktree mount");
});

test("hardened isolation refuses a root service writing into a worktree and source capabilities", async () => {
  const root = fixture();
  root.recipe.isolation = "hardened";
  root.model.services.api.volumes = [{ type: "bind", source: root.repo, target: "/app" }];
  root.model.services.api.user = "root";
  await expect(renderCompose(root.run, root.recipe, root.env, root.output)).rejects.toThrow("runs as root with a worktree mount");
  root.model.services.api.user = String(process.getuid!());
  await expect(renderCompose(root.run, root.recipe, root.env, root.output)).rejects.toThrow("not as the host user");
  root.model.services.api.user = "1001:1001";
  if (process.getuid!() !== 1001) await expect(renderCompose(root.run, root.recipe, root.env, root.output)).rejects.toThrow("not as the host user");

  const source = fixture();
  source.recipe.isolation = "hardened";
  source.recipe.capabilities = { api: ["CHOWN"] };
  source.model.services.api.cap_add = ["CHOWN"];
  await expect(renderCompose(source.run, source.recipe, source.env, source.output)).rejects.toThrow("requests host privileges");
});

test("resource limits retain explicit Compose values, add defaults and enforce the total before revalidation", async () => {
  const f = fixture();
  f.recipe.resources = { cpus: 1, memoryMiB: 512, pids: 128, budget: { cpus: 1.5, memoryMiB: 768 } };
  const api = f.model.services.api;
  api.cpus = 0.5;
  api.mem_limit = "256m";
  api.pids_limit = 64;
  api.deploy = { resources: { limits: { cpus: "0.5", memory: "256M" }, reservations: { memory: "128M" } } };
  await renderCompose(f.run, f.recipe, f.env, f.output);
  const rendered = JSON.parse(readFileSync(join(f.output, "compose.json"), "utf8")).services;
  expect(rendered.api.cpus).toBe(0.5);
  expect(rendered.api.mem_limit).toBe(256 * 1024 ** 2);
  expect(rendered.api.pids_limit).toBe(64);
  expect(rendered.api.deploy.resources).toEqual({ limits: { cpus: "0.5", memory: "256M", pids: 64 }, reservations: { memory: "128M" } });
  expect(rendered["devhub-preview"].pids_limit).toBe(128);
  expect(rendered["devhub-preview"].deploy.resources.limits).toEqual({ cpus: "1", memory: "512M", pids: 128 });

  f.recipe.resources.budget = { cpus: 1.4, memoryMiB: 768 };
  f.commands.length = 0;
  await expect(renderCompose(f.run, f.recipe, f.env, f.output)).rejects.toMatchObject({ code: "capacity_cpu" });
  expect(f.commands.some((argv) => argv.includes("/dev/null"))).toBe(false);
  f.recipe.resources.budget = { cpus: 1.5, memoryMiB: 767 };
  await expect(renderCompose(f.run, f.recipe, f.env, f.output)).rejects.toMatchObject({ code: "capacity_memory" });
});

test("named preview routes share the gateway and keep origins distinct for the same feature name", async () => {
  const f = fixture();
  f.env.id = `ef-${"a".repeat(32)}`;
  f.recipe.routes = [{ host: "web", path: "/", service: "api", port: 8080 }, { host: "api", path: "/", service: "api", port: 8081 }, { path: "/legacy", service: "api", port: 8080 }];
  f.recipe.origins = { api: { WEB_ORIGIN: "web", API_ORIGIN: "api" } };
  await renderCompose(f.run, f.recipe, f.env, f.output);
  const model = JSON.parse(readFileSync(join(f.output, "compose.json"), "utf8"));
  const caddy = readFileSync(join(f.output, "Caddyfile"), "utf8");
  expect(caddy).toContain("handle /__devhub_health");
  expect(caddy).toContain("path /legacy /legacy/*");
  expect(caddy).toContain(`http://${routeHostname(f.env, f.recipe, "web")}:8080`);
  expect(caddy).toContain(`http://${routeHostname(f.env, f.recipe, "api")}:8080`);
  expect(model.services.api.environment).toEqual({ WEB_ORIGIN: routeOrigin(f.env, f.recipe, "web"), API_ORIGIN: routeOrigin(f.env, f.recipe, "api") });
  expect(model.services.api.networks.default.aliases).toHaveLength(3);
  expect(model.services["devhub-preview"].ports).toHaveLength(1);
  expect(routeHostname({ ...f.env, id: `ef-${"b".repeat(32)}` }, f.recipe, "web")).not.toBe(routeHostname(f.env, f.recipe, "web"));
});

test("native routes stay out of the gateway and opt-in container callbacks use their assigned host port", async () => {
  const f = fixture();
  f.recipe.isolation = "dedicated";
  f.recipe.native = [{ service: "web", repository: "app", argv: ["web"] }];
  f.recipe.routes = [{ host: "web", path: "/", service: "web", port: 8080 }];
  f.recipe.origins = { api: { WEB_ORIGIN: "web" } };
  f.recipe.hostAccess = ["api"];
  f.recipe.internet = ["api"];
  f.env.nativePorts = { web: 14405 };
  f.env.nativeBinds = { web: "172.17.0.1" };
  const result = await renderCompose(f.run, f.recipe, f.env, f.output);
  const model = JSON.parse(readFileSync(join(f.output, "compose.json"), "utf8"));
  expect(result.services).toEqual(["api"]);
  expect(model.services.api.environment.WEB_ORIGIN).toBe("http://devhub.host.local:14405");
  expect(model.services.api.extra_hosts).toEqual({ "devhub.host.local": ["172.17.0.1"] });
});

test("dedicated networks are internal by default and only chosen services get a separate Internet network", async () => {
  const f = fixture();
  f.recipe.isolation = "dedicated";
  f.recipe.compose.services = ["api", "outside"];
  f.recipe.internet = ["outside"];
  f.model.services.outside = { image: "alpine:3", networks: { default: {} } };
  f.model.services.api.extra_hosts = { "host.docker.internal": ["host-gateway"] };
  await expect(renderCompose(f.run, f.recipe, f.env, f.output)).rejects.toThrow("api.extra_hosts");
  f.recipe.hostAccess = ["api"];
  await renderCompose(f.run, f.recipe, f.env, f.output);
  const { services, networks } = JSON.parse(readFileSync(join(f.output, "compose.json"), "utf8"));
  const external = (name: string) => Object.keys(services[name].networks).filter((key) => !networks[key].internal);
  expect(external("api")).toEqual([]);
  expect(external("outside")).toHaveLength(1);
  expect(external("devhub-preview")).toHaveLength(1);
  expect(external("outside")).not.toEqual(external("devhub-preview"));
});

test("dedicated creation reports residual shared service references by variable name", async () => {
  const f = fixture();
  f.recipe.isolation = "dedicated";
  f.model.services.api.environment = { MAILER_DSN: "smtp://infra-mailpit:1025", SEARCH: "http://infra-meilisearch:7700", CALLBACK: "http://host.docker.internal:3000" };
  await expect(renderCompose(f.run, f.recipe, f.env, f.output)).rejects.toThrow("api.MAILER_DSN, api.SEARCH, api.CALLBACK");
});

test("private data use feature-owned volumes and override shared links through runtime file references", async () => {
  const f = fixture();
  f.recipe.isolation = "hardened";
  f.recipe.data = { postgres: "postgres:18-alpine", redis: "redis:7-alpine", rabbitmq: "rabbitmq:4-alpine", meilisearch: "getmeili/meilisearch:v1.48", mailpit: "axllent/mailpit:v1.30.7" };
  f.recipe.dataClients = ["api"];
  f.recipe.compose.services.push("worker");
  f.model.services.worker = { image: "alpine:3", networks: { default: {} } };
  f.model.services.api.depends_on = { postgres: { condition: "service_healthy" } };
  f.model.services.api.environment = { DATABASE_URL: "postgresql://infra-postgres/db", SMTP_HOST: "infra-mailpit", DISPLAY_NAME: "Fixture" };
  const result = await renderCompose(f.run, f.recipe, f.env, f.output);
  const secrets = privateDataSecrets(f.output);
  const stored = readFileSync(join(f.output, "compose.json"), "utf8");
  const model = JSON.parse(stored);
  expect(secrets).toHaveLength(4);
  expect(secrets.every((secret) => !stored.includes(secret) && !readFileSync(join(f.output, "compose.vars"), "utf8").includes(secret))).toBe(true);
  expect(stored.includes("infra-postgres") || stored.includes("infra-mailpit")).toBe(false);
  expect(model.services.api.environment).toEqual({ DISPLAY_NAME: "Fixture" });
  const links = readFileSync(model.services.api.env_file[0].path, "utf8");
  expect(links.includes("@postgres:5432/devhub") && links.includes("@redis:6379") && links.includes("@rabbitmq:5672/%2F") && links.includes("SMTP_HOST=mailpit")).toBe(true);
  expect(Object.keys(model.services.worker.networks)).toEqual(["default"]);
  expect(Object.keys(model.services.postgres.networks)).toEqual(["devhub-data"]);
  expect(model.networks["devhub-data"].internal).toBe(true);
  expect(model.services.postgres.volumes[0].target).toBe("/var/lib/postgresql");
  expect(model.services.postgres.cap_add).toContain("SETUID");
  expect(model.services.redis.command.at(-1)).toContain("$$REDIS_PASSWORD");
  expect(model.services.redis.healthcheck.test.at(-1)).toContain("$$REDIS_PASSWORD");
  expect(result.volumes).toHaveLength(5);
  expect(verifyComposePaths(f.env, f.output)).toBe(result.fingerprint);
  rmSync(model.services.api.env_file[0].path);
  expect(() => verifyComposePaths(f.env, f.output)).toThrow("private data configuration is missing");
});

test("private data reject collisions with source services, volumes and networks", async () => {
  const f = fixture();
  f.recipe.isolation = "dedicated";
  f.recipe.data = { postgres: "postgres:17-alpine" };
  f.model.services.postgres = { image: "postgres:17-alpine" };
  await expect(renderCompose(f.run, f.recipe, f.env, f.output)).rejects.toThrow("conflicts with a generated private data service");
  delete f.model.services.postgres;
  f.model.volumes["devhub-data-postgres"] = {};
  await expect(renderCompose(f.run, f.recipe, f.env, f.output)).rejects.toThrow("volume conflicts");
  delete f.model.volumes["devhub-data-postgres"];
  f.model.networks["devhub-data"] = {};
  await expect(renderCompose(f.run, f.recipe, f.env, f.output)).rejects.toThrow("network conflicts");
});

test("mounted files from caller-owned checkouts reach the service read-only", async () => {
  const f = fixture();
  f.env.repos[0]!.external = true;
  f.model.services.api.volumes.push({ type: "bind", source: f.repo, target: "/src" });
  await renderCompose(f.run, f.recipe, f.env, f.output);
  const model = JSON.parse(readFileSync(join(f.output, "compose.json"), "utf8"));
  expect(model.services.api.volumes[0]).toMatchObject({ read_only: true, bind: { create_host_path: false } });
});

test("keeps literal dollars and backslashes once, as Compose escapes the normalized model itself", async () => {
  const f = fixture();
  f.recipe.compose.vars = { HOSTS: "^(.+\\.localhost|core)$" };
  f.model.services.api.environment = { HOSTS: "^(.+\\.localhost|core)$", PRICE: "5$" };
  const run: Executor = async (argv) => {
    const input = argv.indexOf("-f");
    if (argv.includes("/dev/null") && input >= 0) return { code: 0, stdout: readFileSync(argv[input + 1]!, "utf8"), stderr: "" };
    // Like docker compose config --format json: every literal dollar comes back as $$.
    return { code: 0, stdout: JSON.stringify(f.model).replaceAll("$", () => "$$"), stderr: "" };
  };
  await renderCompose(run, f.recipe, f.env, f.output);
  const model = JSON.parse(readFileSync(join(f.output, "compose.json"), "utf8"));
  expect(model.services.api.environment).toEqual({ HOSTS: "^(.+\\.localhost|core)$$", PRICE: "5$$" });
  expect(readFileSync(join(f.output, "compose.vars"), "utf8")).toContain("HOSTS='^(.+\\.localhost|core)$'");
});

test("resolves relative paths from the folder of a Compose file kept in a subfolder", async () => {
  const f = fixture();
  mkdirSync(join(f.repo, "ops", "local"), { recursive: true });
  writeFileSync(join(f.repo, "ops", "local", "compose.yml"), "services:\n  api:\n    build: ../../app\n");
  f.recipe.compose.files = [{ repository: "app", path: "ops/local/compose.yml" }];
  await renderCompose(f.run, f.recipe, f.env, f.output);
  const config = f.commands.find((argv) => argv.includes("--env-file") && !argv.includes("/dev/null"))!;
  expect(config[config.indexOf("--project-directory") + 1]).toBe(join(realpathSync(f.repo), "ops", "local"));
});

test("an origin path is appended to the route URL and to a native callback URL", async () => {
  const f = fixture();
  f.recipe.isolation = "dedicated";
  f.recipe.native = [{ service: "web", repository: "app", argv: ["web"] }];
  f.recipe.routes = [{ host: "web", path: "/", service: "web", port: 8080 }, { host: "api", path: "/", service: "api", port: 8081 }];
  f.recipe.origins = { api: { HUB_URL: "api/.well-known/mercure", WEB_URL: "web/app/" } };
  f.recipe.hostAccess = ["api"];
  f.recipe.internet = ["api"];
  f.env.nativePorts = { web: 14405 };
  f.env.nativeBinds = { web: "172.17.0.1" };
  await renderCompose(f.run, f.recipe, f.env, f.output);
  const model = JSON.parse(readFileSync(join(f.output, "compose.json"), "utf8"));
  expect(model.services.api.environment).toMatchObject({
    HUB_URL: `${routeOrigin(f.env, f.recipe, "api")}/.well-known/mercure`,
    WEB_URL: "http://devhub.host.local:14405/app/",
  });
});
