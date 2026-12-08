#!/bin/bash
set -euo pipefail
umask 077
script_dir="$(cd -- "$(dirname -- "$0")" && pwd)"
app_root="${SMARTTECH_ROOT:-$HOME/employees-app}"

if [[ -f "$app_root/shared/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$app_root/shared/.env"
  set +a
fi
export SHARED_DIR="$app_root/shared"
export DB_PATH="${DB_PATH:-$SHARED_DIR/data/smarttech.db}"

node_bin=""
if [[ -f "$app_root/shared/node.path" ]]; then
  IFS= read -r node_bin < "$app_root/shared/node.path" || [[ -n "$node_bin" ]]
  node_bin="${node_bin%$'\r'}"
fi
if [[ -z "$node_bin" || "$node_bin" != /* || ! -x "$node_bin" ]]; then
  node_bin="$(command -v node || true)"
  if [[ -z "$node_bin" ]]; then
    app_name="$(basename -- "$app_root")"
    for cand in \
      "$HOME/nodevenv/${app_name}/22/bin/node" \
      "$HOME/nodevenv/${app_name}"/*/bin/node \
      /opt/alt/alt-nodejs22/root/usr/bin/node; do
      if [[ -x "$cand" ]]; then
        node_bin="$cand"
        break
      fi
    done
  fi
fi
[[ -n "$node_bin" && -x "$node_bin" ]] || { echo "Node.js binary not found" >&2; exit 1; }

exec "$node_bin" "$script_dir/cleanup.mjs"
