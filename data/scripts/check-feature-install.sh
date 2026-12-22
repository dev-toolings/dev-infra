#!/usr/bin/env bash
set -euo pipefail

# Test the installed entry point, including an older binary found on PATH.
cli="${1:-devhub}"
for tool in "$cli" bun jq; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "Missing $tool. Install Bun and jq, run make install, and put ~/.local/bin on PATH." >&2
    exit 1
  fi
done
if ! help="$("$cli" env bind --help 2>/dev/null)" || [[ "$help" != *"devhub env bind "* ]]; then
  echo "This CLI lacks env bind. Run make install from the verified DevHub checkout and check PATH." >&2
  exit 1
fi
if ! help="$("$cli" env attach --help 2>/dev/null)" || [[ "$help" != *"--mission"* ]] ||
   ! help="$("$cli" mcp --help 2>/dev/null)" || [[ "$help" != *"--operator"* ]]; then
  echo "This CLI lacks scoped missions. Run make install from the verified DevHub checkout and check PATH." >&2
  exit 1
fi
printf 'CLI: %s (%s)\n' "$(command -v "$cli")" "$("$cli" version)"
"$cli" env recipes --json | jq -e '.version == 1 and (.data | type == "array")' >/dev/null
report="$("$cli" env doctor --json)"
failed=0
for check in git compose engine flock timer; do
  if jq -e --arg name "$check" '.data.checks | any(.name == $name and .ok == true)' <<<"$report" >/dev/null; then
    printf '%s: OK\n' "$check"
    continue
  fi
  case "$check" in
    timer) echo "timer: optional, inactive or unavailable. Stop manually or run devhub env timer-install."; continue ;;
    git) echo "Install Git on this host." >&2 ;;
    compose) echo "Install Docker Compose 2.30 or later." >&2 ;;
    engine) echo "Check access to the local Linux Docker Engine at /var/run/docker.sock." >&2 ;;
    flock) echo "Install flock (util-linux). On macOS, DevHub uses /usr/bin/lockf, which comes with the system." >&2 ;;
  esac
  failed=1
done
exit "$failed"
