#!/usr/bin/env bash
set -euo pipefail

resolve_script_path() {
  local source="${BASH_SOURCE[0]}"
  while [ -L "$source" ]; do
    local directory
    directory="$(cd -P "$(dirname "$source")" && pwd)"
    source="$(readlink "$source")"
    [[ "$source" != /* ]] && source="$directory/$source"
  done
  cd -P "$(dirname "$source")/../.." && pwd
}

REPO_DIR="$(resolve_script_path)"
DEVHUB_BIN="$REPO_DIR/bin/devhub"
TARGET_BIN="$HOME/.local/bin/devhub"
ZSH_SNIPPET_DIR="$HOME/.config/devhub"
ZSH_SNIPPET_FILE="$ZSH_SNIPPET_DIR/devhub.zsh"
ZSHRC_FILE="$HOME/.zshrc"

if [[ -e "$TARGET_BIN" && ! -L "$TARGET_BIN" ]]; then
  echo "Existing CLI at $TARGET_BIN is not a symlink. Move it explicitly before installing." >&2
  exit 1
fi

if ! command -v bun >/dev/null 2>&1; then
  echo "Bun is required. Install it for your user with: curl -fsSL https://bun.sh/install | bash" >&2
  exit 1
fi

(cd "$REPO_DIR" && bun install --frozen-lockfile)
mkdir -p "$HOME/.local/bin" "$ZSH_SNIPPET_DIR"

if [ ! -f "$REPO_DIR/.env" ] && [ -f "$REPO_DIR/.env.example" ]; then
  cp "$REPO_DIR/.env.example" "$REPO_DIR/.env"
  echo "Created $REPO_DIR/.env from .env.example"
fi

ln -sfn "$DEVHUB_BIN" "$TARGET_BIN"
chmod +x "$DEVHUB_BIN"

if [[ ! -e "$ZSH_SNIPPET_FILE" && ! -L "$ZSH_SNIPPET_FILE" ]]; then
  cp "$REPO_DIR/data/scripts/devhub.zsh" "$ZSH_SNIPPET_FILE"
fi

SOURCE_LINE='[ -f "$HOME/.config/devhub/devhub.zsh" ] && source "$HOME/.config/devhub/devhub.zsh"'
if [ -f "$ZSHRC_FILE" ] && ! grep -Fq "$SOURCE_LINE" "$ZSHRC_FILE"; then
  printf "\n# Shared Docker Dev Hub aliases/functions\n%s\n" "$SOURCE_LINE" >> "$ZSHRC_FILE"
fi

echo "Installed devhub -> $TARGET_BIN"
echo "For feature environments: make check-install"
