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

if [[ -f "$app_root/shared/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$app_root/shared/.env"
  set +a
fi
export SHARED_DIR="$app_root/shared"
export DB_PATH="${DB_PATH:-$SHARED_DIR/data/smarttech.db}"

if [[ -f "$app_root/shared/node.path" ]]; then
  IFS= read -r node_bin < "$app_root/shared/node.path" || [[ -n "$node_bin" ]]
  [[ "$node_bin" = /* && -x "$node_bin" ]] || { echo "Invalid shared/node.path" >&2; exit 1; }
else
  node_bin="$(command -v node)"
fi

exec "$node_bin" "$script_dir/cleanup.mjs"
