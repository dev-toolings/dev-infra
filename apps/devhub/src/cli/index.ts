import { readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { stdin, stdout, stderr } from "node:process";
import { isAbsolute, resolve, relative, basename } from "node:path";
import { DevHubError, type Action, type AppServices, type Component, type CreatePlan, type Executor, type ImportPlan, type Project, type ProjectInput, type SetupInput } from "@devhub/contracts";
import { publicChange, publicProject, publicSetupPlan } from "../public";
import { parseCliArgs, usage } from "./args";
import { resolveSelection } from "../operations/graph";
import { redactOutput, redactText } from "../operations/logger";
import { projectNetwork } from "../services";
import { serveMcp } from "../mcp";
import { handoff } from "../environments/profiles";
import { MissionMachines } from "../environments/machine";
import { runMachineCommand } from "./machine";

export type CliOptions = { stateDir: string; infraDir: string; run: Executor };

function sortedJson(sanitized: unknown): string {
  const sort = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(sort);
    if (item && typeof item === "object") return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => [key, sort(child)]));
    return item;
  };
  return JSON.stringify(sort(sanitized), null, 2);
}

function stable(value: unknown): string { return sortedJson(redactOutput(value)); }

/** A route label such as "auth" is a service name. Only publish its generated, credential-free HTTP origin. */
function environmentOutput(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(environmentOutput);
  const output = redactOutput(value);
  if (!value || typeof value !== "object" || !output || typeof output !== "object") return output;
  const source = ("preview" in value ? value.preview : value) as { urls?: Record<string, unknown> } | undefined;
  const target = ("preview" in output ? output.preview : output) as { urls?: Record<string, unknown> } | undefined;
  if (source?.urls && target?.urls) {
    for (const [label, url] of Object.entries(source.urls)) {
      if (typeof url === "string" && url.startsWith(`http://${label}-`) && /^http:\/\/[a-z][a-z0-9-]+-[a-f0-9]{8}(?:\.[a-z0-9-]+)+(?::[0-9]{1,5})?$/.test(url)) {
        target.urls[label] = url;
      }
    }
  }
  return output;
}

function write(value: unknown, json: boolean, human?: string): void {
  if (json) stdout.write(`${stable(value)}\n`);
  else if (human !== undefined) stdout.write(`${human}\n`);
  else if (typeof value === "string") stdout.write(`${value}\n`);
  else stdout.write(`${stable(value)}\n`);
}

function writeEnvironment(value: unknown, json: boolean, error?: { code: string; message: string }): void {
  if (error && !json) { stderr.write(`devhub: ${error.message}\n`); return; }
  const data = error ? undefined : environmentOutput(value);
  stdout.write(`${sortedJson(json ? { version: 1, ...(error ? { error: redactOutput(error) } : { data }) } : data)}\n`);
}

function safeError(error: unknown): string {
  if (error instanceof DevHubError) return redactText(error.message);
  if (error instanceof Error) return redactText(error.message.replace(/[\r\n\u0000-\u001f]/g, " ").slice(0, 1000));
  return "Operation failed";
}

function projectSummary(project: Project): unknown { return publicProject(project); }
function projectInputSummary(input: ProjectInput): unknown {
  return {
    id: input.id, name: input.name, root: input.root,
    components: input.components.map(({ argv: _argv, envFiles: _envFiles, validation: _validation, ...component }) => component),
  };
}

function validateProjectInput(value: unknown, catalog: AppServices["catalog"]): ProjectInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new DevHubError("Project file must contain a project object");
  const input = value as Record<string, unknown>;
  if (typeof input.id !== "string" || typeof input.name !== "string" || typeof input.root !== "string" || !Array.isArray(input.components)) {
    throw new DevHubError("Project file requires id, name, root, and components");
  }
  const root = catalog.assertAllowedPath(input.root);
  const components = input.components as Component[];
  if (components.length < 1 || components.length > 64) throw new DevHubError("Project must contain between 1 and 64 components");
  for (const component of components) {
    if (!component || typeof component.id !== "string" || typeof component.cwd !== "string") throw new DevHubError("Project file contains an invalid component");
    const cwd = catalog.assertAllowedPath(component.cwd);
    const rel = relative(root, cwd);
    if (rel.startsWith("..") || isAbsolute(rel)) throw new DevHubError("Every component must stay inside the project root");
  }
  resolveSelection(components);
  return { id: input.id, name: input.name, root, components };
}

function importPreview(plan: ImportPlan): string {
  return [
    `Import preview: ${plan.project.name} (${plan.project.id})`,
    `  Root: ${plan.project.root}`,
    `  Image: ${plan.image}, non-root, no capabilities, only the project mounted`,
    `  Install: ${plan.install}`,
    `  Dev: ${plan.dev}`,
    `  URL: ${plan.url} (container port ${plan.containerPort})`,
    `  Network: ${projectNetwork(plan.project.id, plan.infra)}${plan.infra.length ? ` with ${plan.infra.join(", ")}` : ""}`,
    ...(plan.database ? [`  Database: ${plan.database} with its own role on infra-postgres`] : []),
    `  Env: ${[...Object.keys(plan.env), ...(plan.database ? ["DATABASE_URL"] : [])].join(", ")}`,
    ...(plan.missing.length ? [`  To fill in: ${plan.missing.join(", ")}`] : []),
    ...plan.warnings.map((warning) => `  warning: ${warning}`),
    "",
  ].join("\n");
}

function createPreview(plan: CreatePlan): string {
  return [
    `New project: ${plan.input.name} (${plan.id})`,
    `  Folder: ${plan.path}`,
    `  Mode: ${plan.input.mode}. ${plan.isolation}`,
    `  Options: ${Object.entries(plan.input.options).map(([key, value]) => `${key}=${value}`).join(", ")}`,
    `  Services: ${plan.input.services.map((service) => `${service} ${plan.input.versions?.[service]}`).join(", ") || "none"}`,
    ...(plan.database ? [`  Database: ${plan.database} with its own role on PostgreSQL ${plan.input.versions?.postgres}`] : []),
    `  Install: ${plan.install}`,
    `  Dev: ${plan.dev}`,
    `  URL: ${plan.url}`,
    `  Files: ${plan.files.length}`,
    "",
  ].join("\n");
}

async function promptLine(question: string): Promise<string> {
  if (!stdin.isTTY || !stdout.isTTY) throw new DevHubError("Incomplete project add options require an interactive terminal; provide --path, --name, and --preset");
  const rl = createInterface({ input: stdin, output: stdout });
  try { return (await rl.question(question)).trim(); } finally { rl.close(); }
}

async function addProject(command: Extract<ReturnType<typeof parseCliArgs>, { command: "project"; action: "add" }>, services: AppServices): Promise<unknown> {
  if (command.mode === "file") {
    let value: unknown;
    try { value = JSON.parse(readFileSync(command.file, "utf8")); }
    catch { throw new DevHubError("Could not read a valid project JSON file"); }
    const input = validateProjectInput(value, services.catalog);
    if (!command.apply) return { preview: true, project: projectInputSummary(input) };
    return projectSummary(services.catalog.createProject(input));
  }

  if (command.mode === "wizard" && command.group) {
    const scanPath = command.path ?? await promptLine("Scan path: ");
    const found = await services.discovery.scan(scanPath);
    if (!found.length) throw new DevHubError("No projects were detected under that approved path");
    const candidates = found.map((detection, index) => `${index + 1}. ${detection.name} (${detection.path})`).join("\n");
    const selectionText = await promptLine(`Select detections to group (comma-separated indices):\n${candidates}\nSelection: `);
    const selectedIndexes = [...new Set(selectionText.split(",").map((part) => Number(part.trim())))];
    if (!selectedIndexes.length || selectedIndexes.some((index) => !Number.isInteger(index) || index < 1 || index > found.length)) throw new DevHubError("Invalid group selection");
    const selected = selectedIndexes.map((index) => found[index - 1]!);
    const root = resolve(scanPath);
    const id = command.id ?? basename(root).toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 64);
    const input: ProjectInput = { id, name: command.name ?? await promptLine("Project name: "), root, components: selected.flatMap((item) => item.components) };
    if (!input.components.length) throw new DevHubError("Selected detections have no runnable components to group");
    resolveSelection(input.components);
    if (!command.apply) return { preview: true, project: projectInputSummary(input) };
    return projectSummary(services.catalog.createProject(input));
  }

  const path = command.path ?? await promptLine("Project path: ");
  const name = command.name ?? await promptLine("Project name: ");
  const preset = command.preset ?? (await promptLine(`Preset (${services.discovery.presets().map((item) => item.id).join(", ")}): `));
  const setup: SetupInput = { path, name, preset, ...(command.id ? { id: command.id } : {}), ...(command.composeProjectName ? { composeProjectName: command.composeProjectName } : {}) };
  const plan = await services.discovery.preview(setup);
  if (!command.json) {
    stdout.write(`Project preview: ${plan.project.name} (${plan.project.id})\nRoot: ${plan.project.root}\n`);
    for (const component of plan.project.components) stdout.write(`  ${component.id}: ${component.kind} ${component.cwd}\n`);
    for (const file of plan.files) stdout.write(`  create ${file.path}\n`);
    for (const warning of plan.warnings) stdout.write(`  warning: ${warning}\n`);
  }
  if (!command.apply) return { preview: true, plan: publicSetupPlan(plan) };
  const created = projectSummary(await services.discovery.apply(plan.id));
  return command.json ? { plan: publicSetupPlan(plan), project: created } : created;
}

export async function runCli(argv: string[], services: AppServices, options: CliOptions): Promise<number> {
  let json = argv.includes("--json");
  try {
    const command = parseCliArgs(argv);
    json = "json" in command ? command.json : false;
    if (command.command === "help") { write(command.text || usage(), false); return 0; }
    if (command.command === "presets") { write(services.discovery.presets(), command.json); return 0; }
    if (command.command === "versions") {
      const report = await services.versions.check();
      const problems = report.items.filter((item) => item.state !== "ok" && item.state !== "untracked");
      const lines = problems.map((item) => `${item.state.padEnd(10)} ${item.name} ${item.version}${item.latest ? ` (latest ${item.latest})` : ""}${item.newerLine ? ` newer line ${item.newerLine}` : ""}${item.eol ? ` eol ${item.eol}` : ""}${item.vulns.length ? ` ${item.vulns.length} advisories` : ""}`);
      write(report, command.json, [`${report.items.length} versions checked, ${problems.length} to look at`, ...lines].join("\n"));
      return report.items.some((item) => item.state === "eol" || item.state === "vulnerable" || item.state === "unknown") ? 1 : 0;
    }
    if (command.command === "import") {
      const plan = await services.imports.plan({ path: resolve(command.path), name: command.name, id: command.id });
      const { env, ...shown } = plan;
      const summary = { ...shown, project: projectInputSummary(plan.project), env: Object.keys(env) };
      if (!command.json) stdout.write(importPreview(plan));
      if (!command.apply) { write({ preview: true, plan: summary }, command.json, "Nothing changed. Run again with --apply to import and start."); return 0; }
      const result = await services.imports.apply(plan);
      const ok = result.operation.state === "succeeded";
      write({ project: projectSummary(result.project), operation: result.operation, url: result.url, missing: result.missing }, command.json,
        ok ? `Running: ${result.url}` : `Start failed: ${redactText(result.operation.error ?? "unknown error")}\nLogs: devhub project logs ${result.project.id}`);
      return ok ? 0 : 1;
    }
    if (command.command === "new") {
      const { stack, name, mode, options: chosen, services: selected, versions, git } = command;
      const plan = await services.create.plan({ stack, name, rootId: resolve(command.root), mode, options: chosen, services: selected, versions, git });
      if (!command.json) stdout.write(createPreview(plan));
      if (!command.apply) { write({ preview: true, plan }, command.json, "Nothing changed. Run again with --apply to create and start."); return 0; }
      const result = await services.create.apply(plan, true);
      const ok = result.operation.state === "succeeded";
      write({ project: projectSummary(result.project), operation: result.operation, url: result.url }, command.json,
        ok ? `Running: ${result.url}` : `Start failed: ${redactText(result.operation.error ?? "unknown error")}\nLogs: devhub project logs ${result.project.id}`);
      return ok ? 0 : 1;
    }
    if (command.command === "setup") {
      const checks: Record<string, { ok: boolean; detail?: string }> = {};
      for (const [label, argv] of [["bun", ["bun", "--version"]], ["dockerCompose", ["docker", "compose", "version"]]] as const) {
        try {
          const result = await options.run([...argv], { cwd: options.infraDir, timeoutMs: 10_000, maxOutputBytes: 32_000 });
          checks[label] = { ok: result.code === 0, ...(result.code === 0 ? {} : { detail: "Command is unavailable or returned an error" }) };
        } catch { checks[label] = { ok: false, detail: "Command is unavailable" }; }
      }
      if (!checks.bun!.ok) throw new DevHubError("Bun is required. Install it for your user with: curl -fsSL https://bun.sh/install | bash");
      if (command.installDeps) {
        const install = await options.run(["bun", "install", "--frozen-lockfile"], { cwd: options.infraDir, timeoutMs: 900_000, maxOutputBytes: 2_000_000 });
        checks.dependencies = { ok: install.code === 0, ...(install.code === 0 ? {} : { detail: "Frozen dependency installation failed" }) };
      }
      write({ checks, stateDir: options.stateDir, infraDir: options.infraDir }, command.json,
        `Bun: available\nDocker Compose: ${checks.dockerCompose!.ok ? "available" : "unavailable"}\nState: ${options.stateDir}\nCheckout: ${options.infraDir}${command.installDeps ? `\nDependency installation: ${checks.dependencies!.ok ? "complete" : "failed"}` : ""}`);
      return Object.values(checks).every((check) => check.ok) ? 0 : 1;
    }
    if (command.command === "infra") {
      const result = await options.run(["bash", resolve(options.infraDir, "bin/devhub"), ...command.args], { cwd: options.infraDir, timeoutMs: 900_000, maxOutputBytes: 4_000_000 });
      if (result.stdout) stdout.write(result.stdout);
      if (result.stderr) stderr.write(result.stderr);
      return result.code;
    }
    if (command.command === "env") {
      const environments = services.environments;
      if (!environments) { writeEnvironment(undefined, command.json, { code: "environments_unavailable", message: "Feature environments are unavailable" }); return 1; }
      try {
        let result: unknown;
        const unsupported = (): never => { throw new DevHubError("Update the DevHub host to use this mission command", "unsupported", 400); };
        if ("id" in command && command.id === "@here" && command.action !== "bind") {
          if (!environments.locate) return unsupported();
          command.id = (await environments.locate({ here: process.cwd() })).id;
        }
        switch (command.action) {
          case "list": result = environments.list(); break;
          case "recipes": result = environments.recipes(); break;
          case "bind":
            if (!environments.bindRecipe) throw new DevHubError("Update DevHub to bind a local recipe", "unsupported", 400);
            result = await environments.bindRecipe(command.id, command.template, command.repositories, command.apply);
            break;
          case "doctor": result = await environments.doctor(); break;
          case "reconcile": result = await environments.reconcile(); break;
          case "timer-install": result = await environments.installTimer(); break;
          case "machine":
            result = await runMachineCommand(command.machine, new MissionMachines({ catalog: services.catalog, run: options.run, stateDir: options.stateDir }));
            break;
          case "adopt":
            if (!environments.adopt) return unsupported();
            result = await environments.adopt(command.project, { apply: command.apply, corrections: command.corrections });
            break;
          case "handoff":
            if (!command.id && !environments.locate) return unsupported();
            result = handoff(command.id ? await environments.status(command.id) : await environments.locate!({ here: command.here, project: command.project, mission: command.mission }));
            break;
          case "create": case "plan": case "attach": case "integrate": {
            const { command: _command, action, json: _json, project, refs, branches, idempotencyKey, ...fields } = command;
            if (!environments.plan && (action !== "create" || fields.mission || fields.newBranch || fields.profile || fields.allowNative || fields.copyDatabase)) return unsupported();
            const selected = project || (environments.identify ? await environments.identify(process.cwd()) : unsupported());
            const request = { ...fields, project: selected, ...(refs && Object.keys(refs).length ? { refs } : {}),
              ...(branches && Object.keys(branches).length ? { branches } : {}), ...(idempotencyKey ? { idempotencyKey } : {}) };
            result = action === "plan" ? await environments.plan!(request) : await environments.create(request);
            break;
          }
          case "resume":
            if (!environments.resume) return unsupported();
            result = await environments.resume(command.id, command.retryStep, { allowDestroy: true });
            break;
          case "status": result = await environments.status(command.id); break;
          case "start": result = await environments.start(command.id, command.build, command.retryStep); break;
          case "stop": result = await environments.stop(command.id); break;
          case "destroy": result = await environments.destroy(command.id, { purgeData: command.purgeData, removeWorktrees: command.removeWorktrees, force: command.force }); break;
          case "logs": result = await environments.logs(command.id, command.service, command.tail); break;
          case "exec": result = await environments.exec(command.id, command.service, command.argv, command.timeout); break;
          case "test": result = await environments.test(command.id); break;
          case "preview": result = await environments.preview(command.id); break;
        }
        writeEnvironment(result, command.json);
        if (command.action === "exec" && result && typeof result === "object" && "code" in result && typeof result.code === "number") return result.code;
        if (result && typeof result === "object" && "operation" in result) {
          const operation = result.operation;
          if (operation && typeof operation === "object" && "state" in operation && operation.state === "failed") return 1;
        }
        if (result && typeof result === "object" && "observed" in result && result.observed === "error") return 1;
        return 0;
      } catch (error) {
        const message = safeError(error);
        writeEnvironment(undefined, command.json, { code: error instanceof DevHubError ? error.code : "environment_error", message });
        return 1;
      }
    }
    if (command.command === "exec") {
      const result = await services.projects.exec(command.project, command.shell, (command.timeout ?? 120) * 1000);
      if (command.json) write(result, true);
      else { stdout.write(result.stdout); stderr.write(result.stderr); }
      return result.code;
    }
    if (command.command === "proxy") {
      const result = await services.projects.syncProxy();
      write(result, command.json, [...result.sites.map((site) => `http://${site.host} -> ${site.upstream}`), result.reloaded ? "Caddy reloaded" : "Caddy is not running: devhub up --with proxy"].join("\n"));
      return 0;
    }
    if (command.command === "mcp") return await serveMcp(services, command.scope);
    if (command.command === "root") {
      if (command.action === "list") write(services.catalog.listRoots(), command.json);
      else if (command.action === "add") write(services.catalog.addRoot(command.path, command.label), command.json, "Root approved");
      else { services.catalog.removeRoot(command.id); write({ removed: command.id }, command.json, "Root removed"); }
      return 0;
    }
    if (command.command === "project") {
      if (command.action === "list") { write(services.catalog.listProjects().map(projectSummary), command.json); return 0; }
      if (command.action === "add") { write(await addProject(command, services), command.json); return 0; }
      if (command.action === "discover") {
        const detections = await services.discovery.scan(command.path, command.depth);
        write(detections.map(({ components, ...detection }) => ({ ...detection, components: components.map(({ argv: _argv, envFiles: _envFiles, validation: _validation, ...component }) => component) })), command.json);
        return 0;
      }
      const project = services.catalog.getProject(command.id);
      if (command.action === "show") { write(projectSummary(project), command.json); return 0; }
      if (command.action === "remove" && services.environments?.list().some((item) => item.project === project.id && item.desired !== "destroyed")) throw new DevHubError(`Destroy the features of ${project.id} first with devhub env destroy: they start from it.`);
      if (command.action === "remove") { services.catalog.removeProject(project.id); write({ removed: project.id }, command.json, "Project unregistered; its files and services were left in place"); return 0; }
      if (command.action === "status") { const status = await services.operations.status(project.id); write(status, command.json); return status.components.some((item) => item.state === "unhealthy" || item.state === "unknown") ? 1 : 0; }
      if (command.action === "logs") {
        let cursor = command.cursor;
        const emitEntries = async (): Promise<void> => {
          const entries = await services.operations.logs(project.id, { componentId: command.componentId, cursor, limit: command.limit ?? 100 });
          if (entries.length) {
            if (command.json) write(entries, true);
            else for (const entry of entries) stdout.write(`${redactText(entry.time)} ${redactText(entry.componentId)} ${entry.stream}: ${redactText(entry.message)}\n`);
            cursor = Math.max(cursor ?? 0, ...entries.map((entry) => entry.seq));
          }
        };
        await emitEntries();
        if (command.follow) {
          let stopped = false;
          const onInterrupt = () => { stopped = true; };
          process.once("SIGINT", onInterrupt);
          try {
            while (!stopped) {
              await new Promise((resolveWait) => setTimeout(resolveWait, 1000));
              if (!stopped) await emitEntries();
            }
          } finally { process.removeListener("SIGINT", onInterrupt); }
        }
        return 0;
      }
      if (!["start", "stop", "restart", "check"].includes(command.action)) throw new DevHubError("Unsupported project action");
      const action = command.action as Action;
      // Operations expands dependencies itself; pass the operator's selection unchanged.
      const componentIds = "componentIds" in command ? command.componentIds : undefined;
      const operation = await services.operations.execute(project.id, action, componentIds?.length ? componentIds : undefined);
      write(operation, command.json);
      return operation.state === "succeeded" ? 0 : 1;
    }
    if (command.command === "maintenance" || command.command === "security") {
      let exitCode = 0;
      switch (command.action) {
        case "inventory": write(await services.operations.inventory(), command.json); break;
        case "scan": {
          const scan = await services.maintenance.scan(command.imageId);
          write(scan, command.json);
          if (scan.state === "failed") exitCode = 1;
          break;
        }
        case "scans": write(command.scanId ? services.maintenance.getScan(command.scanId) : services.maintenance.listScans(), command.json); break;
        case "changes": write(services.maintenance.listChanges().map(publicChange), command.json); break;
        case "preview": write(publicChange(await services.maintenance.preview(command.input)), command.json); break;
        case "apply": {
          const change = await services.maintenance.apply(command.changeId);
          write(publicChange(change), command.json);
          if (change.state === "failed") exitCode = 1;
          break;
        }
        case "validate": {
          const change = await services.maintenance.validate(command.changeId);
          write(publicChange(change), command.json);
          if (change.state === "failed") exitCode = 1;
          break;
        }
        case "activate": {
          const change = await services.maintenance.activate(command.changeId);
          write(publicChange(change), command.json);
          if (change.state === "failed") exitCode = 1;
          break;
        }
      }
      return exitCode;
    }
    return 1;
  } catch (error) {
    const message = safeError(error);
    if (json) stderr.write(`${stable({ error: { message } })}\n`);
    else stderr.write(`devhub: ${message}\n`);
    return 1;
  }
}
