#!/usr/bin/env bash
set -euo pipefail

TARGET_BIN="$HOME/.local/bin/devhub"
ZSH_SNIPPET_FILE="$HOME/.config/devhub/devhub.zsh"
REPO_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

if [[ -L "$TARGET_BIN" && "$TARGET_BIN" -ef "$REPO_DIR/bin/devhub" ]]; then
  rm "$TARGET_BIN"
  echo "Removed $TARGET_BIN"
elif [[ -e "$TARGET_BIN" || -L "$TARGET_BIN" ]]; then
  echo "This checkout does not own $TARGET_BIN. Leaving the installation in place." >&2
  exit 1
fi
if [[ -f "$ZSH_SNIPPET_FILE" && ! -L "$ZSH_SNIPPET_FILE" ]] && cmp -s "$REPO_DIR/data/scripts/devhub.zsh" "$ZSH_SNIPPET_FILE"; then
  rm "$ZSH_SNIPPET_FILE"
  echo "Removed $ZSH_SNIPPET_FILE"
fi

echo "If needed, remove the source line from ~/.zshrc manually."
