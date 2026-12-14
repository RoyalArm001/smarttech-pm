#!/bin/bash
set -euo pipefail
umask 077

action="${1:-}"
case "$action" in
  deploy|cron|check|install|backup|rollback|sync|health|doctor|recover|daily-backup|cleanup) ;;
  *)
    echo "Usage: $(basename -- "$0") {deploy|cron|check|install|backup|rollback|sync|health|doctor|recover|daily-backup|cleanup}" >&2
    exit 1
    ;;
esac

script_dir="$(cd -- "$(dirname -- "$0")" && pwd)"
app_root="${SMARTTECH_ROOT:-$HOME/employees-app}"

is_valid_node() {
  local bin="${1:-}"
  [[ "$bin" = /* && -x "$bin" ]] || return 1
  "$bin" -e "const [maj,min]=process.versions.node.split('.').map(Number); if(maj<22||(maj===22&&min<13)) process.exit(1); require('node:sqlite');" >/dev/null 2>&1
}

find_node_bin() {
  local cand=""
  if [[ -f "$app_root/shared/node.path" ]]; then
    IFS= read -r cand < "$app_root/shared/node.path" || [[ -n "$cand" ]]
    cand="${cand%$'\r'}"
    if is_valid_node "$cand"; then
      printf '%s\n' "$cand"
      return 0
    fi
    echo "WARNING: ignoring invalid shared/node.path ($cand); searching environment..." >&2
  fi

  cand="$(command -v node || true)"
  if [[ -n "$cand" && "$cand" != /* ]]; then
    cand="$(cd -- "$(dirname -- "$cand")" && pwd)/$(basename -- "$cand")"
  fi
  if is_valid_node "$cand"; then
    printf '%s\n' "$cand"
    return 0
  fi

  local app_name
  app_name="$(basename -- "$app_root")"
  for cand in \
    "$HOME/nodevenv/${app_name}/24/bin/node" \
    "$HOME/nodevenv/${app_name}/22/bin/node" \
    "$HOME/nodevenv/${app_name}"/*/bin/node \
    "$HOME/nodevenv/repositories/smarttech-pm/24/bin/node" \
    "$HOME/nodevenv/repositories/smarttech-pm/22/bin/node" \
    "$HOME/nodevenv/repositories/smarttech-pm"/*/bin/node \
    /opt/alt/alt-nodejs24/root/usr/bin/node \
    /opt/alt/alt-nodejs22/root/usr/bin/node \
    /usr/local/bin/node; do
    if is_valid_node "$cand"; then
      printf '%s\n' "$cand"
      return 0
    fi
  done
  return 1
}

# cPanel Git hooks and cron may not inherit the interactive CloudLinux Node environment.
node_bin="$(find_node_bin)" || {
  echo "ERROR: Node.js >=22.13 with node:sqlite not found for $app_root" >&2
  exit 1
}

if [[ "$action" != doctor && "$action" != daily-backup && "$action" != cleanup && ! -f "$app_root/shared/node.path" ]]; then
  mkdir -p "$app_root/shared"
  chmod 700 "$app_root/shared"
  printf '%s\n' "$node_bin" > "$app_root/shared/node.path"
  chmod 600 "$app_root/shared/node.path"
fi

node_dir="$(dirname -- "$node_bin")"
real_node="$(readlink -f "$node_bin" 2>/dev/null || echo "$node_bin")"
real_dir="$(dirname -- "$real_node")"
export PATH="${node_dir}:${real_dir}:$PATH"

if [[ "$action" == doctor ]]; then exec "$node_bin" "$script_dir/doctor.mjs" "$app_root"; fi
if [[ "$action" == daily-backup || "$action" == cleanup ]]; then exec "$node_bin" "$script_dir/maintenance.mjs" "$action" "$app_root"; fi
exec "$node_bin" "$script_dir/worker.mjs" "$action" "$app_root" "${2:-}"
