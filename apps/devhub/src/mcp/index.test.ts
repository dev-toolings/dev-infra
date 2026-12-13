import { expect, test } from "bun:test";
import { DevHubError, type AppServices, type CreateEnvironment, type Environment } from "@devhub/contracts";
import { handleMcp, mcpTools, serveMcp } from "./index";

const services = {
  catalog: { listProjects: () => [], getProject: () => { throw new DevHubError("Project not found", "not_found", 404); } },
  operations: {},
  projects: { exec: async () => ({ code: 1, stdout: "ok\n", stderr: "DATABASE_URL=postgres://u:secretpassword@h/db\n" }) },
  environments: {
    list: () => [],
    exec: async (id: string, service: string, argv: string[], timeout: number) => ({ code: 0, stdout: JSON.stringify({ id, service, argv, timeout }), stderr: "" }),
  },
} as unknown as AppServices;
const operator = { operator: true } as const;
const assignment = { project: "shop", mission: "bug-12" };
const tools = mcpTools(services, operator);
const call = (method: string, params?: Record<string, unknown>) => handleMcp({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }, tools);
const toolCall = (available: ReturnType<typeof mcpTools>, name: string, args?: unknown) =>
  handleMcp({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, ...(args !== undefined ? { arguments: args } : {}) } }, available);
const body = (reply: Awaited<ReturnType<typeof toolCall>>) => (reply?.result as { content: { text: string }[] }).content[0]!.text;
const toolError = (code: string) => ({ result: { isError: true, structuredContent: { code } } });

function environment(id: string, project: string, mission?: string): Environment {
  const url = "http://127.0.0.1:8001";
  return {
    id, project, mission, feature: id, slug: id, composeProject: id, host: "fixture-host", provider: "docker-compose",
    profile: "application", desired: "running", observed: "ready", createdAt: "now", activeAt: "now", idleMinutes: 60,
    repos: [{ name: "app", source: "/fixture/source", path: `/fixture/${id}`, ref: "main", sha: "rev", branch: "fix/shop", attach: false, prepared: true }],
    resources: { volumes: [{ name: "own-data" }], containers: [], networks: [], images: [] },
    lastCheck: { state: "succeeded", step: "test", at: "now" },
    preview: {
      url, port: 8001, domainUrl: "http://shop.localhost", tunnel: { remoteHost: "127.0.0.1", remotePort: 8001 },
      urls: { app: "http://shop.localhost", auth: "http://auth.shop.localhost" },
    },
    bootstrap: {},
  };
}

function missionServices() {
  const own = environment("own", assignment.project, assignment.mission);
  const otherMission = environment("other-mission", assignment.project, "bug-34");
  const otherProject = environment("other-project", "elsewhere", assignment.mission);
  const legacy = environment("legacy", assignment.project);
  const retired = { ...environment("retired", assignment.project, assignment.mission), desired: "destroyed", observed: "destroyed" } as const;
  const registry = [own, otherMission, otherProject, legacy, retired];
  const received: unknown[][] = [];
  const read = (action: string, id: string, ...args: unknown[]) => {
    received.push([action, id, ...args]);
    return registry.find((entry) => entry.id === id)!;
  };
  const host = {
    ...services,
    catalog: { ...services.catalog, listProjects: () => [
      { id: "shop", name: "Shop", root: "/fixture/shop", components: [] },
      { id: "elsewhere", name: "Restricted project", root: "/fixture/elsewhere", components: [] },
    ] },
    environments: {
      list: () => registry,
      plan: async (input: CreateEnvironment) => {
        received.push(["plan", input]);
        return { ...input, profile: input.profile ?? "application", repos: own.repos, services: ["app"],
          data: [], routes: [], resources: { cpus: 2, memoryMiB: 1024 }, isolation: "dedicated" };
      },
      create: async (input: CreateEnvironment) => {
        received.push(["create", input]);
        return { ...own, project: input.project, mission: input.mission };
      },
      status: async (id: string) => read("status", id),
      start: async (id: string) => read("start", id),
      stop: async (id: string) => read("stop", id),
      destroy: async (id: string, options: unknown) => read("destroy", id, options),
      test: async (id: string) => read("test", id),
      logs: async (id: string, service?: string, tail?: number) => {
        read("logs", id, service, tail);
        return [{ service, stdout: "TOKEN=fixture-should-be-redacted", stderr: "" }];
      },
      exec: async (id: string, service: string, argv: string[], timeout: number) => {
        read("exec", id, service, argv, timeout);
        return { code: 0, stdout: "test complete", stderr: "" };
      },
      resume: async (id: string, retryStep?: string) => {
        const entry = read("retry", id, retryStep);
        return { ...entry, operation: entry.operation && { ...entry.operation, state: "succeeded", error: undefined } };
      },
    },
  } as unknown as AppServices;
  return { host, registry, own, received };
}

test("initialize announces tools only, and a notification gets no answer", async () => {
  expect(await call("initialize", { protocolVersion: "2025-06-18" })).toMatchObject({ result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "devhub" } } });
  expect(await handleMcp({ jsonrpc: "2.0", method: "notifications/initialized" }, tools)).toBeUndefined();
  expect(await call("resources/list")).toMatchObject({ error: { code: -32601 } });
});

test("tools are listed without their handlers and their errors come back as tool errors", async () => {
  const listed = (await call("tools/list"))!.result as { tools: Array<Record<string, unknown>> };
  expect(listed.tools.map((tool) => tool.name)).toEqual([
    "projects_list", "feature_plan", "feature_create", "feature_status", "feature_handoff", "feature_start",
    "feature_stop", "feature_retry", "feature_test", "feature_logs", "feature_exec", "feature_destroy",
    "project_action", "project_status", "project_logs", "exec",
  ]);
  expect(listed.tools.every((tool) => !("call" in tool))).toBe(true);
  expect(await call("tools/call", { name: "project_action", arguments: { project: "x", action: "start" } })).toMatchObject({ result: { isError: true, content: [{ text: "Project not found" }] } });
  expect(await call("tools/call", { name: "feature_create", arguments: { project: 1 } })).toMatchObject({ result: { isError: true, content: [{ text: "project must be a string" }] } });
  expect(await call("tools/call", { name: "nope" })).toMatchObject({ error: { code: -32602 } });
});

test("exec output reaches the agent with its secrets redacted", async () => {
  const reply = await call("tools/call", { name: "exec", arguments: { project: "shop", command: "env" } });
  const text = (reply!.result as { content: Array<{ text: string }> }).content[0]!.text;
  expect(text).toStartWith("exit code 1\n--- stdout\nok\n");
  expect(text).not.toContain("secretpassword");
  expect(reply).toMatchObject(toolError("command_failed"));
});

test("feature_exec runs a shell command in the app service of the feature by default", async () => {
  const reply = await call("tools/call", { name: "feature_exec", arguments: { id: "ef-1", command: "bun test", timeoutSeconds: 30 } });
  const text = (reply!.result as { content: Array<{ text: string }> }).content[0]!.text;
  expect(JSON.parse(text.split("\n")[2]!)).toEqual({ id: "ef-1", service: "app", argv: ["sh", "-c", "bun test"], timeout: 30_000 });
});

test("feature_exec returns long output whole, including on failure, with secrets redacted", async () => {
  const { host } = missionServices();
  for (const code of [0, 1]) {
    const long = { ...host, environments: { ...host.environments!, exec: async () => ({ code, stdout: `${"x".repeat(20_000)}\nTOKEN=fixture-secret-value\n`, stderr: "" }) } };
    const reply = await toolCall(mcpTools(long, assignment), "feature_exec", { id: "own", command: "cat big" });
    expect(body(reply)).toContain("x".repeat(20_000));
    expect(body(reply)).not.toContain("fixture-secret-value");
    if (code) expect(reply).toMatchObject(toolError("command_failed"));
  }
});

test("a message that is not an object with a string method is an Invalid Request, not a crash", async () => {
  for (const message of [null, 42, "x", [], { jsonrpc: "2.0", id: 3 }]) {
    expect(await handleMcp(message, tools)).toEqual({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
  }
});

test("initialize answers the server protocol version when the client asks for one it does not support", async () => {
  expect(await call("initialize", { protocolVersion: "1999-01-01" })).toMatchObject({ result: { protocolVersion: "2025-06-18" } });
});

test("missing, incomplete and mixed scopes cannot start the MCP server or inherit operator tools", async () => {
  for (const scope of [undefined, { project: "shop" }, { mission: "bug-12" }, { operator: true, project: "shop" },
    { ...assignment, operator: true }, { ...assignment, mission: "" }, { ...assignment, project: "../elsewhere" }]) {
    const invalid = scope as Parameters<typeof serveMcp>[1];
    expect(mcpTools(services, invalid)).toEqual([]);
    await expect(serveMcp(services, invalid)).rejects.toMatchObject({ code: "scope_required" });
  }
});

test("a scoped catalog exposes only the assigned project and current mission after reconnect", async () => {
  const { host } = missionServices();
  for (const available of [mcpTools(host, assignment), mcpTools(host, { ...assignment })]) {
    const reply = await toolCall(available, "projects_list");
    const listing = JSON.parse(body(reply));
    expect(listing.assignment).toEqual(assignment);
    expect(listing.projects.map(({ id }: { id: string }) => id)).toEqual(["shop"]);
    expect(listing.features.map(({ id }: { id: string }) => id)).toEqual(["own"]);
    expect(body(reply)).not.toContain("elsewhere");
    const handoff = JSON.parse(body(await toolCall(available, "feature_handoff")));
    expect(handoff).toMatchObject({
      mission: "bug-12", profile: "application", worktrees: [{ path: "/fixture/own", branch: "fix/shop", sha: "rev", external: false }],
      preview: { url: "http://127.0.0.1:8001", urls: [
        { label: "app", url: "http://shop.localhost" }, { label: "auth", url: "http://auth.shop.localhost" },
      ] },
      lastCheck: { state: "succeeded" }, data: { volumes: ["own-data"] },
    });
    expect(JSON.stringify(handoff)).not.toContain("/fixture/source");
  }
});

test("every ID-based feature tool denies foreign, legacy and unknown records before service calls", async () => {
  const { host, received } = missionServices();
  const scoped = mcpTools(host, assignment);
  for (const [name, params] of [
    ["feature_status", {}], ["feature_handoff", {}], ["feature_start", {}], ["feature_stop", {}],
    ["feature_retry", {}], ["feature_test", {}], ["feature_logs", {}], ["feature_exec", { command: "true" }], ["feature_destroy", {}],
  ] as const) {
    const denied = await toolCall(scoped, name, { id: "missing", ...params });
    expect(denied).toMatchObject(toolError("scope_denied"));
    for (const id of ["other-mission", "other-project", "legacy"]) {
      expect(await toolCall(scoped, name, { id, ...params })).toEqual(denied);
    }
  }
  expect(received).toEqual([]);
});

test("scoped sessions hide project administration and reject direct calls even for the assigned project", async () => {
  const { host } = missionServices();
  const scoped = mcpTools(host, assignment);
  const listing = await handleMcp({ jsonrpc: "2.0", id: 1, method: "tools/list" }, scoped);
  for (const name of ["project_action", "project_status", "project_logs", "exec"]) {
    expect(JSON.stringify(listing)).not.toContain(`"name":"${name}"`);
    for (const project of ["shop", "elsewhere"]) {
      expect(await toolCall(scoped, name, { project, action: "stop", command: "true" })).toMatchObject(toolError("scope_denied"));
    }
  }
  for (const name of ["feature_attach", "machine_create", "host_exec"]) {
    expect(await toolCall(scoped, name)).toMatchObject({ error: { code: -32602 } });
  }
});

test("scoped create binds the assignment and idempotency key before asking the host to create", async () => {
  const { host, received } = missionServices();
  const scoped = mcpTools(host, assignment);
  const args = { feature: "repair", base: "origin/main", refs: { app: "refs/heads/probe" }, newBranch: "fix/shop", profile: "tests", idempotencyKey: "create-1" };
  expect(await toolCall(scoped, "feature_create", { ...args, project: "elsewhere" })).toMatchObject(toolError("scope_denied"));
  expect(await toolCall(scoped, "feature_plan", { feature: "repair", project: "elsewhere" })).toMatchObject(toolError("scope_denied"));
  expect(await toolCall(scoped, "feature_create", { ...args, mission: "bug-34" })).toMatchObject(toolError("scope_denied"));
  for (const forged of [{ worktrees: { "*": "/elsewhere" } }, { native: true }, { branches: { app: "main" } }, { refs: ["main"] }]) {
    expect(await toolCall(scoped, "feature_create", { ...args, ...forged })).toMatchObject(toolError("invalid"));
  }
  expect(received).toEqual([]);
  expect(JSON.parse(body(await toolCall(scoped, "feature_create", args)))).toMatchObject({ mission: "bug-12" });
  const expected = {
    project: "shop", mission: "bug-12", feature: "repair", refs: { "*": "origin/main", app: "refs/heads/probe" },
    newBranch: "fix/shop", profile: "tests", idempotencyKey: expect.stringMatching(/^mcp:[a-f0-9]{64}$/),
  };
  expect(received).toEqual([["create", expected]]);
  await toolCall(mcpTools(host, assignment), "feature_create", args);
  await toolCall(mcpTools(host, { ...assignment, mission: "bug-34" }), "feature_create", args);
  expect(received[1]).toEqual(received[0]);
  expect((received[2]![1] as CreateEnvironment).idempotencyKey).not.toEqual((received[0]![1] as CreateEnvironment).idempotencyKey);
});

test("the plan reads the selected resources and an omitted profile preserves the host default", async () => {
  const { host, received } = missionServices();
  const scoped = mcpTools(host, assignment);
  const planned = body(await toolCall(scoped, "feature_plan", { feature: "repair" }));
  expect(JSON.parse(planned)).toMatchObject({
    ...assignment, profile: "application", services: ["app"], resources: { cpus: 2, memoryMiB: 1024 },
    repos: [{ name: "app", ref: "main", sha: "rev", branch: "fix/shop" }],
  });
  expect(planned).not.toContain("/fixture/source");
  expect(received).toEqual([["plan", { ...assignment, feature: "repair" }]]);
  const created = body(await toolCall(scoped, "feature_create", { feature: "repair" }));
  expect(JSON.parse(created)).toMatchObject({ ...assignment, profile: "application" });
  expect(received[1]).toEqual(["create", { ...assignment, feature: "repair" }]);
});

test("host capability is checked before a scoped create or a request with unsupported new options", async () => {
  const { host, received } = missionServices();
  const old = { ...host, environments: { ...host.environments!, plan: undefined, resume: undefined } };
  const scoped = mcpTools(old, assignment);
  expect(await toolCall(scoped, "feature_create", { feature: "repair" })).toMatchObject(toolError("unsupported_host"));
  expect(await toolCall(scoped, "feature_plan", { feature: "repair" })).toMatchObject(toolError("unsupported_host"));
  expect(await toolCall(scoped, "feature_retry", { id: "own" })).toMatchObject(toolError("unsupported_host"));
  expect(await toolCall(mcpTools(old, operator), "feature_create", { project: "shop", feature: "repair", profile: "tests" })).toMatchObject(toolError("unsupported_host"));
  expect(received).toEqual([]);
  expect(await toolCall(mcpTools(old, operator), "feature_create", { project: "shop", feature: "repair" })).not.toMatchObject({ result: { isError: true } });
  expect(received).toEqual([["create", { project: "shop", feature: "repair" }]]);
});

test("a scoped create treats a foreign record returned for an idempotency replay as a denial", async () => {
  const { host, registry } = missionServices();
  const reused = { ...host, environments: { ...host.environments!, create: async () => registry[1]! } };
  const reply = await toolCall(mcpTools(reused, assignment), "feature_create", { feature: "repair", idempotencyKey: "reused" });
  expect(reply).toMatchObject(toolError("scope_denied"));
  expect(JSON.stringify(reply)).not.toContain("other-mission");
});

test("assigned feature lifecycle, exec and logs use the selected ID with safe defaults", async () => {
  const { host, received } = missionServices();
  const scoped = mcpTools(host, assignment);
  for (const name of ["feature_status", "feature_start", "feature_stop", "feature_test", "feature_destroy"]) {
    expect(await toolCall(scoped, name, { id: "own" })).not.toMatchObject({ result: { isError: true } });
  }
  const log = body(await toolCall(scoped, "feature_logs", { id: "own", service: "operation" }));
  expect(log).not.toContain("fixture-should-be-redacted");
  expect(body(await toolCall(scoped, "feature_exec", { id: "own", command: "true" }))).toContain("test complete");
  expect(received).toEqual([
    ["status", "own"], ["start", "own"], ["stop", "own"], ["test", "own"], ["destroy", "own", { removeWorktrees: false }],
    ["logs", "own", "operation", undefined], ["exec", "own", "app", ["sh", "-c", "true"], 120_000],
  ]);
});

test("both MCP modes deny purge or force, including replaying a destruction", async () => {
  const { host, own, received } = missionServices();
  own.operation = { id: "op", action: "destroy", state: "failed", step: "remove", startedAt: "now", updatedAt: "now" };
  for (const scope of [assignment, operator]) {
    const available = mcpTools(host, scope);
    for (const flags of [{ purgeData: true }, { force: true, removeWorktrees: true }]) {
      expect(await toolCall(available, "feature_destroy", { id: "own", ...flags })).toMatchObject(toolError("cli_approval_required"));
    }
    expect(await toolCall(available, "feature_retry", { id: "own" })).toMatchObject(toolError("cli_approval_required"));
  }
  expect(received).toEqual([]);
});

test("failed operations carry a stable code and the owned feature for retry, with private errors omitted", async () => {
  const { host, own, received } = missionServices();
  own.operation = {
    id: "op", action: "create", state: "failed", step: "migrate", startedAt: "now", updatedAt: "now",
    error: { code: "step_failed", message: "private command output" },
  };
  const scoped = mcpTools(host, assignment);
  for (const [name, args] of [["feature_create", { feature: "repair" }], ["feature_handoff", undefined], ["feature_status", { id: "own" }]] as const) {
    const reply = await toolCall(scoped, name, args);
    expect(reply).toMatchObject({ result: { isError: true, structuredContent: { code: "step_failed", data: {
      id: "own", operation: { step: "migrate", state: "failed" },
    } } } });
    expect(JSON.stringify(reply)).not.toContain("private command output");
  }
  const retried = await toolCall(scoped, "feature_retry", { id: "own", retryStep: "migrate" });
  expect(JSON.parse(body(retried))).toMatchObject({ operation: { state: "succeeded" } });
  expect(received.at(-1)).toEqual(["retry", "own", "migrate"]);
});

test("missing and malformed feature arguments fail safely and handoff rejects ambiguous ownership", async () => {
  const { host, registry, received } = missionServices();
  const scoped = mcpTools(host, assignment);
  expect(await toolCall(scoped, "feature_create")).toMatchObject(toolError("invalid"));
  expect(await toolCall(scoped, "feature_status")).toMatchObject(toolError("invalid"));
  for (const input of [null, 1, []]) expect(await toolCall(scoped, "feature_exec", input)).toMatchObject(toolError("invalid"));
  expect(await toolCall(scoped, "feature_destroy", { id: "own", __proto__: { force: true }, constructor: "elsewhere" })).toMatchObject(toolError("invalid"));
  registry.push(environment("another-owned", assignment.project, assignment.mission));
  expect(await toolCall(scoped, "feature_handoff")).toMatchObject(toolError("ambiguous_mission"));
  expect(received).toEqual([]);
});
