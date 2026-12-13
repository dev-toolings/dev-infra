import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { CHECKOUT_DIR } from "../paths";
import { createInterface } from "node:readline";
import { DevHubError, type Action, type AppServices, type CreateEnvironment, type Environment } from "@devhub/contracts";
import { redactOutput, redactText } from "../operations/logger";

/**
 * MCP over stdio for coding agents: newline-delimited JSON-RPC, tools only.
 * Scope restricts this server's tools. It does not sandbox the local user.
 */
export type McpScope = { project: string; mission: string } | { operator: true };
type Fields = Record<string, unknown>;
type Tool = { name: string; description: string; inputSchema: ReturnType<typeof object>; call: (args: Fields) => Promise<unknown> };
type Request = { jsonrpc: "2.0"; id?: string | number | null; method: string; params?: Record<string, unknown> };

const PROTOCOL = "2025-06-18";
const operatorTools = new Set(["project_action", "project_status", "project_logs", "exec"]);
const projectId = /^[a-z0-9][a-z0-9_-]{0,55}$/;
const missionId = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/;
const profiles = ["code", "tests", "application"] as const;
class ToolError extends DevHubError {
  constructor(message: string, code: string, readonly data?: unknown, readonly output?: string) { super(message, code); }
}
const denied = (): never => { throw new DevHubError("This tool or target is outside the MCP assignment", "scope_denied", 403); };
const cliApproval = (): never => { throw new DevHubError("Purge and forced removal require separate approval in the CLI", "cli_approval_required", 403); };
const updateRequired = (): never => { throw new DevHubError("Update DevHub on this host to use this feature operation", "unsupported_host", 501); };
/** Keep the complete command output, including when a test exits nonzero. */
function commandOutput(result: { code: number; stdout: string; stderr: string }): string {
  const output = `exit code ${result.code}\n--- stdout\n${redactOutput(result.stdout) as string}\n--- stderr\n${redactOutput(result.stderr) as string}`;
  if (result.code !== 0) throw new ToolError("Command exited with a nonzero status", "command_failed", { exitCode: result.code }, output);
  return output;
}
const text = (value: unknown) => typeof value === "string" ? value : JSON.stringify(redactOutput(value), null, 2);
const object = (properties: Fields, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
const string = (description: string) => ({ type: "string", description });
const isRecord = (value: unknown): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value);
function arg<T>(args: Fields, name: string, type: "string" | "number" | "boolean", optional = false): T {
  const value = Object.hasOwn(args, name) ? args[name] : undefined;
  if (value === undefined && optional) return undefined as T;
  if (typeof value !== type || (typeof value === "number" && !Number.isFinite(value))) throw new DevHubError(`${name} must be a ${type}`);
  return value as T;
}

function validScope(scope: unknown): McpScope | undefined {
  if (!isRecord(scope)) return undefined;
  if (Object.hasOwn(scope, "operator") && scope.operator === true && Object.keys(scope).length === 1) return { operator: true };
  if (!Object.hasOwn(scope, "operator") && Object.keys(scope).length === 2 && Object.hasOwn(scope, "project") && Object.hasOwn(scope, "mission") &&
      typeof scope.project === "string" && projectId.test(scope.project) &&
      typeof scope.mission === "string" && missionId.test(scope.mission)) {
    return { project: scope.project, mission: scope.mission };
  }
}

function feature(env: Environment) {
  const operation = env.operation;
  const preview = env.preview && {
    url: env.preview.url, domainUrl: env.preview.domainUrl, port: env.preview.port, tunnel: env.preview.tunnel,
    urls: Object.entries(env.preview.urls ?? {}).map(([label, url]) => ({ label, url })),
  };
  return {
    id: env.id, project: env.project, feature: env.feature, mission: env.mission, profile: env.profile,
    desired: env.desired, observed: env.observed, lastCheck: env.lastCheck,
    operation: operation && {
      id: operation.id, action: operation.action, state: operation.state, step: operation.step,
      startedAt: operation.startedAt, updatedAt: operation.updatedAt, error: operation.error && { code: operation.error.code },
    },
    url: preview?.domainUrl ?? preview?.url, preview,
    worktrees: env.repos.map(({ name, path, branch, ref, sha, head, inputs, external, dirty, removed }) => ({
      name, path, branch, ref, sha, head, inputs, external: external === true, dirty, removed,
    })),
    data: { database: env.database, volumes: env.resources.volumes.map(({ name }) => name) },
    ...(env.database ? { database: env.database } : {}),
  };
}

function createRefs(args: Fields): CreateEnvironment["refs"] {
  const base = arg<string | undefined>(args, "base", "string", true);
  const refs = args.refs;
  if (base === "") throw new DevHubError("base must be a nonempty Git ref");
  if (refs === undefined) return base ? { "*": base } : undefined;
  if (!isRecord(refs) || Object.entries(refs).some(([name, ref]) =>
    (name !== "*" && !/^[a-z][a-z0-9_-]{0,47}$/.test(name)) || typeof ref !== "string" || !ref)) {
    throw new DevHubError("refs must map repository names to nonempty Git refs");
  }
  if (base && Object.hasOwn(refs, "*")) throw new DevHubError("Use either base or the wildcard ref");
  return { ...(base ? { "*": base } : {}), ...refs } as Record<string, string>;
}

export function mcpTools(services: AppServices, scope?: McpScope): Tool[] {
  const selected = validScope(scope);
  if (!selected) return [];
  const assignment = "project" in selected ? selected : undefined;
  const { catalog, operations, projects } = services;
  const features = () => {
    if (!services.environments) throw new DevHubError("Feature environments are unavailable", "environments_unavailable", 503);
    return services.environments;
  };
  const owns = (env: Environment) => !assignment || env.project === assignment.project && env.mission === assignment.mission;
  const checkOwned = (env: Environment) => { if (!owns(env)) denied(); return env; };
  const result = (env: Environment) => {
    const data = feature(checkOwned(env));
    if (env.operation?.state === "failed") {
      throw new ToolError("Feature operation failed. Check the step and the operation log.", env.operation.error?.code ?? "operation_failed", data);
    }
    return data;
  };
  const target = (args: Fields) => {
    const id = arg<string>(args, "id", "string");
    const host = features();
    const entry = assignment ? host.list().find((env) => env.id === id && owns(env)) : undefined;
    if (assignment && !entry) denied();
    return { host, id, entry };
  };
  const createInput = (args: Fields): CreateEnvironment => {
    const project = arg<string | undefined>(args, "project", "string", !!assignment);
    if (assignment && project !== undefined && project !== assignment.project) denied();
    const featureName = arg<string>(args, "feature", "string");
    const mission = assignment?.mission ?? arg<string | undefined>(args, "mission", "string", true);
    const profile = arg<CreateEnvironment["profile"]>(args, "profile", "string", true);
    if (profile !== undefined && !profiles.includes(profile)) throw new DevHubError("profile must be code, tests or application");
    const newBranch = arg<string | undefined>(args, "newBranch", "string", true);
    const refs = createRefs(args);
    const key = arg<string | undefined>(args, "idempotencyKey", "string", true);
    if (key !== undefined && !/^[\x21-\x7e]{1,160}$/.test(key)) throw new DevHubError("Invalid idempotency key", "invalid_idempotency_key");
    const idempotencyKey = assignment && key !== undefined
      ? "mcp:" + createHash("sha256").update(JSON.stringify([assignment.project, assignment.mission, key])).digest("hex")
      : key;
    return { project: assignment?.project ?? project!, feature: featureName,
      ...(mission !== undefined ? { mission } : {}), ...(profile !== undefined ? { profile } : {}),
      ...(newBranch !== undefined ? { newBranch } : {}), ...(refs ? { refs } : {}), ...(idempotencyKey ? { idempotencyKey } : {}),
    };
  };
  const createFields = {
    project: string(assignment ? "Assigned project ID, default to the session project" : "ID of a DevHub project or recipe"),
    feature: string("Name of the feature"), base: string("Default Git ref for the repositories"),
    refs: { type: "object", additionalProperties: { type: "string" }, description: "Git refs by repository name" },
    newBranch: string("Name of a new feature branch"), profile: { type: "string", enum: profiles },
    ...(assignment ? {} : { mission: string("Mission identifier") }),
  };
  const createRequired = assignment ? ["feature"] : ["project", "feature"];
  const idSchema = { id: string("Feature environment ID") };
  const tools: Tool[] = [
    {
      name: "projects_list", description: "List the DevHub projects with their URL, and the feature environments with their worktrees and preview URL.", inputSchema: object({}),
      call: async () => ({
        ...(assignment ? { assignment } : {}),
        projects: catalog.listProjects().filter((project) => !assignment || project.id === assignment.project)
          .map((project) => ({ id: project.id, name: project.name, root: project.root, url: project.components.find((item) => item.url)?.url })),
        features: (services.environments?.list() ?? []).filter((env) => owns(env) && env.desired !== "destroyed").map(feature),
      }),
    },
    {
      name: "feature_plan", description: "Preview the selected worktrees, services, routes and capacity for a feature without creating it.",
      inputSchema: object(createFields, createRequired),
      call: async (args) => {
        const input = createInput(args);
        const host = features();
        if (!host.plan) return updateRequired();
        const plan = await host.plan(input);
        if (assignment && (plan.project !== assignment.project || plan.mission !== assignment.mission)) denied();
        return {
          project: plan.project, feature: plan.feature, mission: plan.mission, profile: plan.profile,
          repos: plan.repos.map(({ name, ref, sha, branch }) => ({ name, ref, sha, branch })),
          services: plan.services, data: plan.data, routes: plan.routes, resources: plan.resources, isolation: plan.isolation,
          internet: plan.internet, dataImages: plan.dataImages, nativeServices: plan.nativeServices, databaseMode: plan.databaseMode,
        };
      },
    },
    {
      name: "feature_create", description: "Create a feature on new worktrees with the selected code, tests or application profile. Edit the code in the returned worktree paths.",
      inputSchema: object({ ...createFields, idempotencyKey: string("Reuse the same key and inputs when retransmitting a create") }, createRequired),
      call: async (args) => {
        const input = createInput(args);
        const host = features();
        if ((assignment || input.mission !== undefined || input.profile !== undefined || input.newBranch !== undefined) && !host.plan) {
          return updateRequired();
        }
        return result(await host.create(input));
      },
    },
    {
      name: "feature_status", description: "State, all preview URLs and worktrees of a feature environment.", inputSchema: object(idSchema, ["id"]),
      call: async (args) => {
        const { host, id } = target(args);
        return result(await host.status(id));
      },
    },
    {
      name: "feature_handoff", description: "Recover a mission's worktrees, revisions, checks, data inventory and URLs. The ID defaults to the assigned mission's sole environment.",
      inputSchema: object(idSchema, assignment ? [] : ["id"]),
      call: async (args) => {
        if (assignment && args.id === undefined) {
          const matches = features().list().filter(owns);
          const active = matches.filter((env) => env.desired !== "destroyed");
          const candidates = active.length ? active : matches;
          if (!candidates.length) return denied();
          if (candidates.length > 1) throw new DevHubError("Multiple environments match the assignment. Provide an ID.", "ambiguous_mission");
          args = { id: candidates[0]!.id };
        }
        const { host, id } = target(args);
        return result(await host.status(id));
      },
    },
    {
      name: "feature_start", description: "Start an existing feature environment.", inputSchema: object(idSchema, ["id"]),
      call: async (args) => {
        const { host, id } = target(args);
        return result(await host.start(id));
      },
    },
    {
      name: "feature_stop", description: "Stop an existing feature environment.", inputSchema: object(idSchema, ["id"]),
      call: async (args) => {
        const { host, id } = target(args);
        return result(await host.stop(id));
      },
    },
    {
      name: "feature_retry", description: "Resume an interrupted or failed creation or start. Pass retryStep only after checking the effects of a step that needs explicit retry.",
      inputSchema: object({ ...idSchema, retryStep: string("Explicit recipe step ID to retry") }, ["id"]),
      call: async (args) => {
        const { host, id, entry } = target(args);
        if (!host.resume) return updateRequired();
        const operation = (entry ?? host.list().find((env) => env.id === id))?.operation;
        if (operation?.action === "destroy") return cliApproval();
        if (!operation || !["create", "start"].includes(operation.action) || operation.state === "succeeded") {
          throw new DevHubError("No interrupted or failed creation or start is recorded for this environment", "not_retryable", 409);
        }
        return result(await host.resume(id, arg(args, "retryStep", "string", true)));
      },
    },
    {
      name: "feature_test", description: "Run the checks declared in the feature recipe's test phase.", inputSchema: object(idSchema, ["id"]),
      call: async (args) => {
        const { host, id } = target(args);
        return result(await host.test(id));
      },
    },
    {
      name: "feature_logs", description: "Read a feature's container logs or operation log.", inputSchema: object({
        ...idSchema, service: string("Compose service, or operation for the lifecycle log"),
        tail: { type: "integer", minimum: 1, maximum: 1000, description: "Default 100" },
      }, ["id"]),
      call: async (args) => {
        const { host, id } = target(args);
        return host.logs(id, arg(args, "service", "string", true), arg(args, "tail", "number", true));
      },
    },
    {
      name: "feature_exec", description: "Run a shell command in a service container of a feature environment (tests, migrations, linters). Never runs on the host.",
      inputSchema: object({ ...idSchema, command: string("Shell command, run with sh -c"), service: string("Compose service, default app"), timeoutSeconds: { type: "number", description: "Default 120, at most 600" } }, ["id", "command"]),
      call: async (args) => {
        const { host, id } = target(args);
        const timeout = Math.min(Math.max(arg<number | undefined>(args, "timeoutSeconds", "number", true) ?? 120, 1), 600);
        const execution = await host.exec(id, arg<string | undefined>(args, "service", "string", true) ?? "app", ["sh", "-c", arg(args, "command", "string")], Math.round(timeout * 1000));
        return commandOutput(execution);
      },
    },
    {
      name: "feature_destroy", description: "Remove a feature's containers and keep its branch and data. Optionally remove a clean DevHub-owned worktree.",
      inputSchema: object({ ...idSchema, removeWorktrees: { type: "boolean" } }, ["id"]),
      call: async (args) => {
        const { host, id } = target(args);
        return result(await host.destroy(id, { removeWorktrees: arg(args, "removeWorktrees", "boolean", true) ?? false }));
      },
    },
    {
      name: "project_action", description: "Start, stop or restart a project.",
      inputSchema: object({ project: string("Project ID"), action: { type: "string", enum: ["start", "stop", "restart"] } }, ["project", "action"]),
      call: async (args) => {
        const action = arg<string>(args, "action", "string");
        if (!["start", "stop", "restart"].includes(action)) throw new DevHubError("action must be start, stop or restart");
        const operation = await operations.execute(catalog.getProject(arg(args, "project", "string")).id, action as Action);
        if (operation.state === "failed") throw new ToolError("Project operation failed", "operation_failed", { id: operation.id });
        return operation;
      },
    },
    {
      name: "project_status", description: "State and readiness of each component of a project.", inputSchema: object({ project: string("Project ID") }, ["project"]),
      call: (args) => operations.status(arg(args, "project", "string")),
    },
    {
      name: "project_logs", description: "Latest log lines of a project.", inputSchema: object({ project: string("Project ID"), limit: { type: "number", description: "At most 500, default 100" } }, ["project"]),
      call: async (args) => {
        const limit = Math.min(arg<number | undefined>(args, "limit", "number", true) ?? 100, 500);
        const logs = await operations.logs(arg(args, "project", "string"), { limit });
        return redactOutput(logs.map((entry) => `${entry.time} ${entry.stream}: ${entry.message}`).join("\n"));
      },
    },
    {
      name: "exec", description: "Run a shell command in the app container of a project DevHub runs in Docker (tests, migrations, linters). Never runs on the host.",
      inputSchema: object({ project: string("Project ID"), command: string("Shell command, run with sh -c in /app"), timeoutSeconds: { type: "number", description: "Default 120, at most 3600" } }, ["project", "command"]),
      call: async (args) => {
        const timeout = Math.min(Math.max(arg<number | undefined>(args, "timeoutSeconds", "number", true) ?? 120, 1), 3600);
        const result = await projects.exec(arg(args, "project", "string"), arg(args, "command", "string"), timeout * 1000);
        return commandOutput(result);
      },
    },
  ];
  return assignment ? tools.filter(({ name }) => !operatorTools.has(name)) : tools;
}

export async function handleMcp(message: unknown, tools: Tool[]): Promise<Record<string, unknown> | undefined> {
  // Batches (arrays) are not supported and get the same answer as any other invalid message.
  if (typeof message !== "object" || message === null || Array.isArray(message) || typeof (message as { method?: unknown }).method !== "string") {
    return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };
  }
  const request = message as Request;
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id: request.id ?? null, result });
  const failure = (code: number, message: string) => ({ jsonrpc: "2.0", id: request.id ?? null, error: { code, message } });
  // A notification gets no answer.
  if (request.id === undefined) return undefined;
  switch (request.method) {
    case "initialize": {
      const version = readFileSync(resolve(CHECKOUT_DIR, "VERSION"), "utf8").trim();
      // PROTOCOL is the only version this server speaks, so it is the answer whatever the client asked for.
      return reply({ protocolVersion: PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: "devhub", version } });
    }
    case "ping": return reply({});
    case "tools/list": return reply({ tools: tools.map(({ call: _call, ...tool }) => tool) });
    case "tools/call": {
      const name = request.params?.name;
      if (typeof name !== "string") return failure(-32602, "Missing or invalid tool name");
      const tool = tools.find((item) => item.name === name);
      try {
        if (!tool) {
          if (operatorTools.has(name)) denied();
          return failure(-32602, "Unknown tool");
        }
        const supplied = request.params?.arguments;
        if (supplied !== undefined && !isRecord(supplied)) throw new DevHubError("Tool arguments must be an object");
        const args = { ...supplied };
        if (name === "feature_destroy") {
          for (const flag of ["purgeData", "force"]) {
            if (Object.hasOwn(args, flag) && args[flag] !== false) cliApproval();
            delete args[flag];
          }
        }
        if (Object.hasOwn(args, "mission") && !Object.hasOwn(tool.inputSchema.properties, "mission")) denied();
        if (Object.keys(args).some((key) => !Object.hasOwn(tool.inputSchema.properties, key))) {
          throw new DevHubError("Unexpected tool argument");
        }
        return reply({ content: [{ type: "text", text: text(await tool.call(args)) }] });
      } catch (error) {
        const code = error instanceof DevHubError ? error.code : "operation_failed";
        const message = error instanceof DevHubError ? redactText(error.message) : "Operation failed";
        const data = error instanceof ToolError ? error.data : undefined;
        const output = error instanceof ToolError ? error.output : undefined;
        const structuredContent = { code, ...(data !== undefined ? { data: redactOutput(data) } : {}) };
        return reply({
          content: [{ type: "text", text: output ?? (data === undefined ? message : `${message}\n${text(structuredContent)}`) }],
          structuredContent, isError: true,
        });
      }
    }
    default: return failure(-32601, `Method not found: ${request.method}`);
  }
}

/** One request at a time: operations already serialize per project, and agents wait for each answer. */
export async function serveMcp(services: AppServices, scope?: McpScope): Promise<number> {
  const selected = validScope(scope);
  if (!selected) throw new DevHubError("Use --project and --mission together, or explicitly select --operator", "scope_required");
  const tools = mcpTools(services, selected);
  const lines = createInterface({ input: process.stdin });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let request: unknown;
    try { request = JSON.parse(line); } catch { process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`); continue; }
    const response = await handleMcp(request, tools);
    if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
  }
  return 0;
}
