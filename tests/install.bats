#!/usr/bin/env bats

setup() {
  export HOME="$BATS_TEST_TMPDIR/home"
  export PATH="$BATS_TEST_TMPDIR/bin:$PATH"
  src="$BATS_TEST_DIRNAME/.."
  checkout="$BATS_TEST_TMPDIR/local candidate"
  mkdir -p "$HOME/.config/devhub" "$checkout/bin" "$checkout/data/scripts" "$BATS_TEST_TMPDIR/bin"
  cp "$src/data/scripts/"{install.sh,uninstall.sh,devhub.zsh,check-feature-install.sh} "$checkout/data/scripts/"
  printf '#!/bin/sh\n[ "$*" = "install --frozen-lockfile" ]\n' > "$BATS_TEST_TMPDIR/bin/bun"
  chmod +x "$BATS_TEST_TMPDIR/bin/bun"
  touch "$HOME/.zshrc" "$checkout/bin/devhub" "$checkout/.env.example"
}

@test "local install and removal preserve user configuration and state" {
  echo custom > "$HOME/.config/devhub/devhub.zsh"
  echo existing > "$checkout/.env"
  mkdir -p "$HOME/.local/state/devhub"
  touch "$HOME/.local/state/devhub/existing"
  "$checkout/data/scripts/install.sh"
  "$checkout/data/scripts/install.sh"
  [ "$HOME/.local/bin/devhub" -ef "$checkout/bin/devhub" ]
  [ "$(grep -c 'source .*devhub.zsh' "$HOME/.zshrc")" -eq 1 ]
  "$checkout/data/scripts/uninstall.sh"
  [ ! -L "$HOME/.local/bin/devhub" ]
  [ "$(cat "$HOME/.config/devhub/devhub.zsh")" = custom ]
  [ "$(cat "$checkout/.env")" = existing ]
  [ -f "$HOME/.local/state/devhub/existing" ]
}

@test "uninstall only removes the installed checkout's shortcuts" {
  "$checkout/data/scripts/install.sh"
  cmp "$HOME/.config/devhub/devhub.zsh" "$checkout/data/scripts/devhub.zsh"
  run "$src/data/scripts/uninstall.sh"
  [ "$status" -ne 0 ]
  [ -L "$HOME/.local/bin/devhub" ]
  "$checkout/data/scripts/uninstall.sh"
  [ ! -f "$HOME/.config/devhub/devhub.zsh" ]
}

@test "feature install check rejects a stale CLI and a missing prerequisite but accepts an inactive timer" {
  cat > "$checkout/bin/devhub" <<'SH'
#!/bin/sh
case "$*" in
  "env bind --help") echo "Usage: devhub env bind ID TEMPLATE" ;;
  "env attach --help") echo "Usage: devhub env attach --mission ID" ;;
  "mcp --help") [ "${OLD_MCP:-false}" = true ] && exit 2; echo "Usage: devhub mcp --operator" ;;
  "version") echo "0.0.3" ;;
  "env recipes --json") echo '{"version":1,"data":[]}' ;;
  "env doctor --json")
    printf '{"version":1,"data":{"checks":[{"name":"git","ok":true},{"name":"engine","ok":true},{"name":"compose","ok":%s},{"name":"flock","ok":true},{"name":"timer","ok":false}]}}\n' "${COMPOSE_OK:-true}" ;;
  *) exit 2 ;;
esac
SH
  chmod +x "$checkout/bin/devhub"
  run bash "$checkout/data/scripts/check-feature-install.sh" "$(command -v false)"
  [ "$status" -ne 0 ]
  [[ "$output" == *"lacks env bind"* ]]
  OLD_MCP=true run bash "$checkout/data/scripts/check-feature-install.sh" "$checkout/bin/devhub"
  [ "$status" -ne 0 ]
  [[ "$output" == *"lacks scoped missions"* ]]
  COMPOSE_OK=false run bash "$checkout/data/scripts/check-feature-install.sh" "$checkout/bin/devhub"
  [ "$status" -ne 0 ]
  [[ "$output" == *"Compose 2.30"* ]]
  run bash "$checkout/data/scripts/check-feature-install.sh" "$checkout/bin/devhub"
  [ "$status" -eq 0 ]
  [[ "$output" == *"timer: optional"* ]]
}
