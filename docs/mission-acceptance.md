# Retest parallel missions

Use a disposable Ubuntu development host and synthetic data. Record the
tested Git revision, versions, host capacity, baseline guest and Docker
inventories, and authorization for builds, launches and cleanup. Keep the
original application outside this exercise. Writing a recipe, starting a
stack and deleting its volumes are separate decisions.

## Checks without a running application

From a clean DevHub checkout with the workspace dependencies installed,
run the following checks. The mission test uses Bats, Git, jq, Bun, flock
and the real Compose configuration parser. It needs no running Docker Engine.

```bash
git rev-parse HEAD
bun run typecheck
python3 tests/backend-isolated.py
python3 tests/infra-contract.py
make mission-check
```

Record the count of passing and failing tests. The Git fixture checks local
edits, handoff after process exit, an out-of-scope MCP refusal and an inert VM
plan. The real parser checks two independent eleven-service applications and
one six-service test configuration. It does not measure runtime isolation.

## Two live stacks on the approved host

Use the [CLI from the tested revision](../README.md#install-the-feature-cli).
Activate the proxy profile on this disposable host if it is not already active
and launch has been authorized. Keep the same exported paths for the whole run.
Run these commands from the DevHub checkout. The fixture copies only the
published sample application into a new local repository.

```bash
set -euo pipefail
hub="$(pwd)"
trial="$(mktemp -d /var/tmp/devhub-missions.XXXXXXXX)"
export XDG_STATE_HOME="$trial/state"
export DEVHUB_RECIPE_DIR="$trial/recipes"
export DEVHUB_WORKTREE_ROOT="$trial/worktrees"
mkdir -p "$trial/source"
cp "$hub/data/examples/agent-mission/"{compose.yml,fixture.ts} "$trial/source/"
git -C "$trial/source" init --initial-branch=main
git -C "$trial/source" add compose.yml fixture.ts
git -C "$trial/source" -c user.name=fixture -c user.email=fixture@example.invalid commit -m "Mission exercise"
devhub root add "$trial/source"
devhub env bind trial "$hub/data/examples/agent-mission.v1.json" --repo app="$trial/source" --json
devhub env bind trial "$hub/data/examples/agent-mission.v1.json" --repo app="$trial/source" --apply
devhub env plan trial --mission a --profile application --json
devhub env plan trial --mission b --profile application --json
```

Check the proposed Git roots, idle limit, routes and resource budgets. The
example needs five data images, Bun and Caddy. Review the
[Compose file](../data/examples/agent-mission/compose.yml) and
[recipe](../data/examples/agent-mission.v1.json). After launch approval, run
the following block. Files in the private trial directory keep the IDs even
when a launch fails. Use `env list` to find an interrupted allocation.

```bash
devhub env create trial --mission a --new-branch trial/a --json > "$trial/a.json" &
pid_a=$!
devhub env create trial --mission b --new-branch trial/b --json > "$trial/b.json" &
pid_b=$!
wait "$pid_a" && wait "$pid_b"
a="$(jq -er '.data | select(.observed == "ready") | .id' "$trial/a.json")"
b="$(jq -er '.data | select(.observed == "ready") | .id' "$trial/b.json")"
test "$a" != "$b"
for id in "$a" "$b"; do
  devhub env status "$id" --json |
    jq -e '.data | select(.observed == "ready") | {id, repos, bootstrap, idle, preview}'
  devhub env logs "$id" --service operation
  devhub env test "$id" --json
done
```

Verify that the schema step finished before the worker became ready. Record
Docker memory use by environment. Each command below checks SQL and Redis
markers plus delivery through its private RabbitMQ queue. Repeating the
first direction after writing both markers tests both directions of isolation.
The fixture also checks the HTTP endpoints for search and mail.

```bash
devhub env exec "$a" --service runner -- bun --no-env-file fixture.ts test alpha beta
devhub env exec "$b" --service runner -- bun --no-env-file fixture.ts test beta alpha
devhub env exec "$a" --service runner -- bun --no-env-file fixture.ts test alpha beta
for id in "$a" "$b"; do
  mapfile -t containers < <(docker ps --filter "label=com.devhub.feature=$id" -q)
  test "${#containers[@]}" -eq 11
  docker stats --no-stream --format '{{.Name}} {{.MemUsage}} {{.CPUPerc}}' "${containers[@]}"
  endpoints="$(devhub env preview "$id" --json)"
  for label in api web pro; do
    url="$(jq -er --arg label "$label" '.data.urls[$label]' <<<"$endpoints")"
    curl --noproxy '*' -4fsS "$url/health"
    curl --noproxy '*' -6fsS "$url/health"
    curl --noproxy '*' -fsS "$url/" | jq -e --arg label "$label" '.role == $label'
  done
done
```

Use the application's test client to create one search document and one
captured email in each trial. Record only synthetic marker IDs and confirm
that the other trial cannot find them. Verify that stop and start keep the
data and worktree. Check that the other trial stays ready.

## Existing application and agent controls

The sample exposes JSON endpoints. Browser login, cookie sharing, hot reload,
Mercure delivery and a real application's worker behavior require an authorized
second exercise with that application. For its two missions, record each
public origin, the pinned commits, browser results and service memory. Verify
that the original checkout, user session, ports, services and data stay intact.

- Inspect `devhub project discover`, preview `env adopt` and correct ambiguous
  files and routes. Confirm the application repository stayed clean.
- Attach from a nested directory with staged, unstaged and untracked files.
  Compare Git status before and after. Connect two clients with
  [different assignments](agent-missions.md). Check a refusal across
  missions, retry a failed setup and reconnect to the original handoff.
- Try a [combined revision](feature-environments.md#try-revisions-together)
  and a conflicting pair. Confirm the reported SHAs and unchanged source refs.
- Check the panel with and without scheduler information. Compare the next
  eligible stop with the actual reconciliation run. Verify that an active
  operation is skipped. Exercise proxy failure and interrupted retirement
  only on disposable resources.
- Exercise [native callbacks](native-missions.md) and a
  [separately approved VM](mission-vm.md). Record the original template,
  selected guest, disk inventory and post-cleanup comparison. An inert plan
  alone is insufficient evidence of a working guest.

## Cleanup and verdict

Retain the environment IDs and compare their owner labels to the initial
inventory. Stop first. Keep volumes unless their deletion was authorized.
Check for edited files before any worktree removal. With approval for both
sample stacks and their data, target only the IDs saved by this exercise.

```bash
for id in "$a" "$b"; do
  devhub env destroy "$id" --remove-worktrees --purge-data --json
  docker ps -a --filter "label=com.devhub.feature=$id"
  docker network ls --filter "label=com.devhub.feature=$id"
  docker volume ls --filter "label=com.devhub.feature=$id"
done
git -C "$trial/source" branch --list
git -C "$trial/source" worktree list
```

The two sample branches remain. The three resource listings should have no
matching entries. Check the original stack and compare baseline inventories.
Record pass, fail or blocked for every case and link each regression to the
tested SHA. Keep operator approval for VM retirement separate from Compose
cleanup. Never use global prune commands for this exercise.
