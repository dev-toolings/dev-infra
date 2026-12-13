/** Check the real Compose parser and mission inputs. No build, pull or running services. */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Environment, Executor, MissionProfile } from "../packages/contracts/src";
import { renderCompose, verifyComposePaths } from "../apps/devhub/src/environments/compose";
import { emptyResources, hostExecutor } from "../apps/devhub/src/environments/docker";
import { privateDataSecrets, removePrivateData } from "../apps/devhub/src/environments/data-services";
import { selectProfile } from "../apps/devhub/src/environments/profiles";
import { readRecipeFile } from "../apps/devhub/src/environments/recipe";
import { routeHostname } from "../apps/devhub/src/environments/service-origins";
import { execCommand } from "../apps/devhub/src/runtime/executor";

const source = resolve(import.meta.dir, "../data/examples/agent-mission");
const template = readRecipeFile(source + ".v1.json", "agent-mission");
template.repositories.app!.path = source;
const directory = mkdtempSync(join(tmpdir(), "devhub-config-"));
const run: Executor = hostExecutor(async (argv, options) => {
  assert.equal(argv[0], "docker");
  assert.equal(argv[4], "compose");
  assert.ok(argv.includes("config") && argv.includes("--format") && !argv.some((item) => ["up", "run", "build", "pull"].includes(item)));
  const result = await execCommand(argv, options);
  assert.ok(!result.stderr.includes("variable is not set"), "A runtime variable was expanded by the Compose client");
  return result;
});

async function check(profile: MissionProfile, marker: string) {
  const id = "ef-" + marker.repeat(32);
  const out = join(directory, id);
  const recipe = selectProfile(template, { project: "fixture", feature: "trial", profile });
  const env: Environment = {
    project: "fixture", feature: "trial", slug: "trial", id, host: "fixture", provider: "docker-compose",
    composeProject: "devhub-" + id, observed: "creating", desired: "running", resources: emptyResources(),
    idleMinutes: recipe.idleMinutes, createdAt: new Date().toISOString(), activeAt: new Date().toISOString(), bootstrap: {},
    repos: [{ name: "app", path: source, source, branch: "main", sha: marker.repeat(40), ref: "HEAD", attach: true, prepared: true }],
  };
  const rendered = env.configuration = await renderCompose(run, recipe, env, out);
  assert.equal(verifyComposePaths(env, out), rendered.fingerprint);
  const modelText = readFileSync(join(out, "compose.json"), "utf8");
  const model = JSON.parse(modelText);
  const secrets = privateDataSecrets(out);
  const vars = readFileSync(join(out, "compose.vars"), "utf8");
  assert.equal(secrets.length, 4);
  assert.ok(secrets.every((value) => !modelText.includes(value) && !vars.includes(value) && !JSON.stringify(recipe).includes(value)));
  assert.equal(rendered.volumes.length, 5);
  assert.ok(!modelText.includes("dev-shared-net"));
  assert.ok(Object.values(model.services).every((service: any) => service.pids_limit === 512));
  assert.equal(model.networks["devhub-data"].internal, true);
  assert.deepEqual(recipe.bootstrapServices?.sort(), ["mailpit", "meilisearch", "postgres", "rabbitmq", "redis", "runner"]);
  if (profile === "application") {
    const gateway = readFileSync(join(out, "Caddyfile"), "utf8");
    for (const host of ["web", "pro", "api"]) assert.ok(gateway.includes(routeHostname(env, recipe, host)));
    assert.ok(model.services.web.environment.API_ORIGIN.includes(routeHostname(env, recipe, "api")));
    assert.equal(rendered.services.length, 11);
  } else {
    assert.equal(rendered.services.length, 6);
    assert.ok(!existsSync(join(out, "Caddyfile")));
  }
  removePrivateData(out);
  assert.ok(!existsSync(join(out, "private-data")));
  return { ...rendered, secrets };
}
try {
  const results = await Promise.allSettled([check("application", "a"), check("application", "b"), check("tests", "c")]);
  for (const result of results) if (result.status === "rejected") throw result.reason;
  for (const key of ["networks", "volumes", "secrets"] as const) {
    const entries = results.flatMap((result) => result.status === "fulfilled" ? result.value[key] : []);
    assert.equal(new Set(entries).size, entries.length);
  }
  console.log("PASS: Compose accepted two 11-service applications and a 6-service test mission. Names and private credentials differ.");
} finally {
  rmSync(directory, { force: true, recursive: true });
}
