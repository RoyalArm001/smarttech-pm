#!/bin/bash
set -euo pipefail
umask 077
script_dir="$(cd -- "$(dirname -- "$0")" && pwd)"
if [[ -n "${SMARTTECH_ROOT:-}" ]]; then
  app_root="$SMARTTECH_ROOT"
elif [[ -d "$HOME/employees-app" || ! -d "$HOME/apps/smarttech-pm" ]]; then
  app_root="$HOME/employees-app"
else
  app_root="$HOME/apps/smarttech-pm"
fi

# cPanel Git hooks and cron may not inherit the interactive Node environment.
if [[ -f "$app_root/shared/node.path" ]]; then
  IFS= read -r node_bin < "$app_root/shared/node.path" || [[ -n "$node_bin" ]]
  [[ "$node_bin" = /* && -x "$node_bin" ]] || { echo "Invalid shared/node.path" >&2; exit 1; }
  export PATH="$(dirname -- "$node_bin"):$PATH"
else
  node_bin="$(command -v node)"
fi
exec "$node_bin" "$script_dir/worker.mjs" "$1" "$app_root"
