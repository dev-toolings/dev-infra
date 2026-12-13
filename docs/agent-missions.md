# DevHub agent missions

Give the client a DevHub project or recipe ID and a mission ID chosen by the
operator. Use the same pair when the agent reconnects. DevHub keeps ownership
in its environment registry. Features created without a mission stay outside
the scoped tools.

## Connect Claude Code

Run these commands from the project directory on a machine where the client can
invoke the DevHub executable and reach the same DevHub state. Replace `store`
and `fix-login` with the assigned project and mission. The `local` Claude scope
keeps this registration specific to your project and user.

```sh
claude mcp add --scope local devhub -- devhub mcp --project store --mission fix-login
claude mcp list
```

In the agent session, call `projects_list` to check the assignment. Its project
list contains the assigned catalog project when one exists. Recipe-only
assignments can create features using their recipe ID. Use a unique
`idempotencyKey` for each create request and reuse it with identical inputs if
the response is lost. After reconnecting, call `feature_handoff` with no
arguments, or pass the environment ID if the assignment has multiple matches.

An operator can run `devhub mcp --operator` in a separate client to administer
projects. A scoped client lacks project administration tools even for the
assigned project. Forced worktree removal, data purge, workstation and VM
operations require the CLI. Scope applies to the MCP tools. A client with a
local shell still has that user's system permissions. Use recipes the operator
has reviewed.

## Work in a mission

Choose the profile that fits the request.

| Profile | Resources |
|---|---|
| `code` | Git worktrees only |
| `tests` | Only the dependencies and checks declared for testing |
| `application` | The application recipe and its configured preview routes |

Use the current checkout directly when a change needs no separate runtime or
checkout. An operator can register it for a code mission while preserving
local edits.

```sh
devhub env attach --here --project store --mission fix-login --profile code
devhub env handoff --here
```

For a separate application feature, call `feature_plan` with the proposed
settings before creation to see the branch, services and limits. Then call
`feature_create` with the same settings and a create key, for example

```json
{
  "feature": "fix-login",
  "profile": "application",
  "newBranch": "fix/login",
  "base": "origin/main",
  "idempotencyKey": "fix-login-application-1"
}
```

Use `refs` for Git refs by repository name in a multi-repository recipe.
Work in the paths under `worktrees` and use the ID on subsequent tool calls.
`feature_test` runs the declared tests. `feature_exec` takes the ID, a
`command` and an optional `service` (default `app`). It runs in an existing
feature container. `feature_status` and `feature_handoff` return the recorded
revisions, check, and preview, including its loopback URL and configured
route origins. Each item in `preview.urls` has a `label` and a `url`. Use the
[preview guide](feature-environments.md) for a client on a different machine.

If a create or start fails, the tool returns `isError` with
`structuredContent.code` and, when there is a feature record,
`structuredContent.data.id`. Read `feature_logs` with `service: "operation"`.
After checking what an interrupted manual step already changed, call
`feature_retry` with the ID and optional `retryStep`. A host with an older
DevHub can return `unsupported_host`. Update the host before using the unavailable
tool. Ask the operator to recover a failed destruction through the CLI.

At the end, `feature_stop` can pause the environment. `feature_destroy`
removes the runtime resources and retains its branches, worktrees and data by
default. Pass `removeWorktrees: true` only when removing a clean,
DevHub-managed worktree is part of the task.

## Optional Claude Code skill

To install this example for a project, copy the following content into its
`.claude/skills/devhub-mission/SKILL.md`. The client registration above
supplies the project and mission.

```markdown
---
name: devhub-mission
description: Use when a task needs a separate DevHub checkout, declared tests, or an application preview.
---

Call projects_list to confirm the assigned mission. Skip feature creation when
the current checkout is sufficient and the task needs no services.

Use feature_handoff to recover an existing feature. For a new feature, choose
code, tests, or application according to the task. Call feature_plan before
feature_create. Keep the same create key when retransmitting the same request.

Edit the returned worktree. Run the recipe tests with feature_test or the
requested test command with feature_exec in its service container. Report the
checks that ran and the URLs from feature_status. Read the operation log before
retrying an interrupted step.

When the task calls for teardown, use feature_destroy. Preserve branches and
data. Request separate operator approval through the CLI for data purge or
forced removal.
```
