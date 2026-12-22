#!/usr/bin/env bats

setup() {
  # macOS reaches its temporary folder through a symlink, which the state checks refuse.
  BATS_TEST_TMPDIR="$(cd -P "$BATS_TEST_TMPDIR" && pwd)"
  export DEVHUB_HOME_BIN="$BATS_TEST_DIRNAME/../bin/devhub"
  export HOME="$BATS_TEST_TMPDIR/home" XDG_STATE_HOME="$BATS_TEST_TMPDIR/state"
  export XDG_RUNTIME_DIR="$BATS_TEST_TMPDIR/runtime" XDG_CONFIG_HOME="$BATS_TEST_TMPDIR/config"
  export DEVHUB_WORKTREE_ROOT="$BATS_TEST_TMPDIR/checkouts" DEVHUB_RECIPE_DIR="$BATS_TEST_TMPDIR/recipes"
  export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
  export PATH="$BATS_TEST_TMPDIR/bin:$PATH"
  unset DEVHUB_DIR
  mkdir -p "$HOME" "$XDG_RUNTIME_DIR" "$XDG_CONFIG_HOME" "$BATS_TEST_TMPDIR/bin" "$BATS_TEST_TMPDIR/project/src"
  for tool in docker pvecli; do
    printf '#!/bin/sh\ntouch "%s/called"\nexit 97\n' "$BATS_TEST_TMPDIR" > "$BATS_TEST_TMPDIR/bin/$tool"
    chmod +x "$BATS_TEST_TMPDIR/bin/$tool"
  done
  printf '#!/bin/sh\necho inactive\nexit 3\n' > "$BATS_TEST_TMPDIR/bin/systemctl"
  chmod +x "$BATS_TEST_TMPDIR/bin/systemctl"
  cd "$BATS_TEST_TMPDIR/project"
  git init -q --initial-branch=main
  echo committed > src/value
  git add src/value
  git -c user.name=fixture -c user.email=fixture@example.invalid commit -qm base
  "$DEVHUB_HOME_BIN" root add "$PWD"
  cd src
  echo local > value
}

teardown() {
  [ ! -e "$BATS_TEST_TMPDIR/called" ]
}

@test "code missions attach the caller, survive CLI restarts and preserve local edits" {
  run "$DEVHUB_HOME_BIN" env plan --here --mission TASK-42 --json
  [ "$status" -eq 0 ]
  jq -e '.data.profile == "code" and .data.repos[0].dirty and .data.services == []' <<< "$output"
  [ ! -e "$DEVHUB_WORKTREE_ROOT" ]

  run "$DEVHUB_HOME_BIN" env attach --here --mission TASK-42 --json
  [ "$status" -eq 0 ]
  first="$(jq -er '.data.id' <<< "$output")"
  project="$(jq -er '.data.project' <<< "$output")"
  run "$DEVHUB_HOME_BIN" env handoff --here --json
  [ "$status" -eq 0 ]
  jq -e --arg id "$first" '.data.id == $id and .data.observed == "ready" and .data.repos[0].external and .data.idle.scheduler == "inactive"' <<< "$output"
  run "$DEVHUB_HOME_BIN" env machine plan "$first" --context lab --node sandbox --endpoint https://pve.example.invalid:8006 --template 101 --vmid 102 --cores 2 --memory-mib 2048 --max-disk-gib 32 --storage local --json
  [ "$status" -eq 0 ]
  jq -e '.data.applied == false and .data.assignment.mission == "TASK-42"' <<< "$output"

  request="$(jq -nc --arg id "$first" '{jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"feature_status",arguments:{id:$id}}}')"
  run "$DEVHUB_HOME_BIN" mcp --project "$project" --mission another <<< "$request"
  [ "$status" -eq 0 ]
  jq -e '.result.isError and .result.structuredContent.code == "scope_denied"' <<< "$output"
  run "$DEVHUB_HOME_BIN" mcp --project "$project" --mission TASK-42 <<< "$request"
  [ "$status" -eq 0 ]
  jq -e --arg id "$first" '(.result.content[0].text | fromjson) as $env | $env.id == $id and $env.worktrees[0].dirty' <<< "$output"

  run "$DEVHUB_HOME_BIN" env destroy "$first" --force --remove-worktrees --json
  [ "$status" -ne 0 ]
  jq -e '.data.operation.error.code == "external_worktree"' <<< "$output"
  run "$DEVHUB_HOME_BIN" env destroy --here --json
  [ "$status" -eq 0 ]
  jq -e '.data.observed == "destroyed"' <<< "$output"
  [ "$(cat value)" = local ]
  [ "$(git branch --show-current)" = main ]
}

@test "a reviewed recipe previews the application and test subset from a committed checkout" {
  source_dir="$BATS_TEST_TMPDIR/project"
  examples="$BATS_TEST_DIRNAME/../data/examples"
  cp "$examples/agent-mission/compose.yml" "$examples/agent-mission/fixture.ts" "$source_dir/"
  git -C "$source_dir" add compose.yml fixture.ts
  git -C "$source_dir" -c user.name=fixture -c user.email=fixture@example.invalid commit -qm runtime
  run "$DEVHUB_HOME_BIN" env bind demo "$examples/agent-mission.v1.json" --repo app="$source_dir" --json
  [ "$status" -eq 0 ]
  jq -e '.data.applied == false' <<< "$output"
  run "$DEVHUB_HOME_BIN" env bind demo "$examples/agent-mission.v1.json" --repo app="$source_dir" --apply --json
  [ "$status" -eq 0 ]
  run "$DEVHUB_HOME_BIN" env plan demo --mission review --profile application --json
  [ "$status" -eq 0 ]
  jq -e '.data | (.routes | length) == 3 and (.data | length) == 5 and .resources.budget.cpus == 12' <<< "$output"
  run "$DEVHUB_HOME_BIN" env plan demo --mission review --profile tests --json
  [ "$status" -eq 0 ]
  jq -e '.data | .routes == [] and .services == ["runner"] and .isolation == "hardened"' <<< "$output"
  run "$DEVHUB_HOME_BIN" env list --json
  [ "$status" -eq 0 ]
  jq -e '.data == []' <<< "$output"
  [ ! -e "$DEVHUB_WORKTREE_ROOT" ]
}
