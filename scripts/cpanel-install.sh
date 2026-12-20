#!/bin/bash
# SmartTech PM — Safe cPanel First-Time Verification & Installation Script
# Strictly scoped ONLY to:
#   APP_DIR:  $HOME/employees-app (or $SMARTTECH_ROOT)
#   REPO_DIR: $HOME/repositories/smarttech-pm (or $SMARTTECH_REPO)
#   DOC_ROOT: $HOME/bebest.am (or $SMARTTECH_DOCROOT; read-only check, never modifies public_html/smarttechllc.am)

set -euo pipefail
umask 077

APP_DIR="${SMARTTECH_ROOT:-$HOME/employees-app}"
REPO_DIR="${SMARTTECH_REPO:-$HOME/repositories/smarttech-pm}"
DOC_ROOT="${SMARTTECH_DOCROOT:-$HOME/bebest.am}"
APP_URL="${APP_URL:-https://bebest.am}"
ADMIN_EMAIL="${ADMIN_EMAIL:-admin@bebest.am}"
GITHUB_REPO="${GITHUB_REPOSITORY:-RoyalArm001/smarttech-pm}"

# Resolve directories before writing. Keep application code away from all document roots.
account="$(realpath -m -- "$HOME")"
APP_DIR="$(realpath -m -- "$APP_DIR")"
REPO_DIR="$(realpath -m -- "$REPO_DIR")"
DOC_ROOT="$(realpath -m -- "$DOC_ROOT")"
for location in "$APP_DIR" "$REPO_DIR"; do
  case "$location/" in "$account/public_html/"*|"$account/smarttechllc.am/"*|"$DOC_ROOT/"*) echo "Refusing web document root" >&2; exit 1;; "$account/"?*) ;; *) echo "Expected a directory below account home" >&2; exit 1;; esac
done
if [[ "$APP_DIR/" == "$REPO_DIR/"* || "$REPO_DIR/" == "$APP_DIR/"* || "$DOC_ROOT/" == "$APP_DIR/"* ]]; then echo "Use separate paths" >&2; exit 1; fi
for child in shared shared/data shared/backups shared/logs shared/documents shared/uploads shared/.env shared/worker.env releases tmp; do
  if [[ -L "$APP_DIR/$child" ]]; then echo "Review symbolic link inside application root before installation" >&2; exit 1; fi
done
echo "=== SmartTech PM cPanel Pre-Flight Check ==="
echo "HOME:     $HOME"
echo "APP_DIR:  $APP_DIR"
echo "REPO_DIR: $REPO_DIR"
echo "DOC_ROOT: $DOC_ROOT"
echo "APP_URL:  $APP_URL"

is_valid_node() {
  local bin="${1:-}"
  [[ -n "$bin" && "$bin" = /* && -x "$bin" ]] || return 1
  "$bin" -e "const [maj,min]=process.versions.node.split('.').map(Number); if(maj<22||(maj===22&&min<13)) process.exit(1); require('node:sqlite');" >/dev/null 2>&1
}

# 1. Verify Node.js >=22.13 (22.23.5) & SQLite, auto-discovering CloudLinux nodevenv if needed
NODE_BIN="$(command -v node || true)"
if [[ -n "$NODE_BIN" && "$NODE_BIN" != /* ]]; then
  NODE_BIN="$(cd -- "$(dirname -- "$NODE_BIN")" && pwd)/$(basename -- "$NODE_BIN")"
fi
if ! is_valid_node "$NODE_BIN"; then
  app_name="$(basename -- "$APP_DIR")"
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
      NODE_BIN="$cand"
      break
    fi
  done
fi

if ! is_valid_node "${NODE_BIN:-}"; then
  echo "ERROR: Node.js >=22.13 with node:sqlite not found. Activate CloudLinux Node.js 22.23.5 environment first." >&2
  exit 1
fi
real_node_dir="$(dirname -- "$(readlink -f "$NODE_BIN" 2>/dev/null || echo "$NODE_BIN")")"
export PATH="$(dirname -- "$NODE_BIN"):${real_node_dir}:$PATH"
echo "Node binary: $NODE_BIN ($("$NODE_BIN" -v))"

# Never initialize secrets on an installation with retained state, even when remote Git is offline.
if [[ ! -f "$APP_DIR/shared/.env" ]]; then
  for retained in "$APP_DIR/active.json" "$APP_DIR/shared/operations.db"; do
    [[ ! -e "$retained" ]] || { echo "Recover the original .env from private backup before continuing." >&2; exit 1; }
  done
  for retained in "$APP_DIR/releases" "$APP_DIR/shared"; do
    if [[ -d "$retained" && -n "$(find "$retained" -type f ! -name node.path ! -name worker.env -print -quit)" ]]; then
      echo "Retained files found; recover the original .env." >&2; exit 1
    fi
  done
fi

# 2. Verify repository & remote access (supports public HTTPS without mandatory SSH, or SSH Deploy Key)
if [[ ! -d "$REPO_DIR/.git" ]]; then
  echo "Cloning https://github.com/${GITHUB_REPO}.git into $REPO_DIR..."
  mkdir -p "$(dirname -- "$REPO_DIR")"
  git clone "https://github.com/${GITHUB_REPO}.git" "$REPO_DIR"
fi

ORIGIN_URL="$(git -C "$REPO_DIR" remote get-url origin 2>/dev/null || true)"
if [[ -z "$ORIGIN_URL" ]]; then
  ORIGIN_URL="https://github.com/${GITHUB_REPO}.git"
  git -C "$REPO_DIR" remote add origin "$ORIGIN_URL"
fi

# Verify the actual repo and deploy key/HTTPS credentials using Git's configured transport.
if ! GIT_TERMINAL_PROMPT=0 git -C "$REPO_DIR" ls-remote --heads origin >/dev/null 2>&1; then
  echo "Cannot read origin. Check account network, SSH known_hosts/deploy key or HTTPS credentials." >&2
  exit 1
fi

# 3. Verify document root safety (never touch sibling websites)
if [[ -d "$DOC_ROOT" ]]; then
  echo "DocumentRoot exists: $DOC_ROOT"
  non_empty=$(find "$DOC_ROOT" -mindepth 1 -maxdepth 1 ! -name '.htaccess' ! -name '.well-known' 2>/dev/null || true)
  if [[ -n "$non_empty" ]]; then
    echo "WARNING: $DOC_ROOT contains files besides .htaccess/.well-known:"
    echo "$non_empty"
    echo "Ensure Passenger serves $APP_URL directly and remove conflicting static files from $DOC_ROOT if unused."
  fi
fi

# 4. Initialize isolated shared directories inside APP_DIR (preserves existing data)
mkdir -p "$APP_DIR/shared/data" "$APP_DIR/shared/backups" "$APP_DIR/shared/uploads" "$APP_DIR/shared/documents" "$APP_DIR/shared/logs" "$APP_DIR/releases" "$APP_DIR/tmp"
chmod 700 "$APP_DIR/shared" "$APP_DIR/shared/data" "$APP_DIR/shared/backups" "$APP_DIR/shared/uploads" "$APP_DIR/shared/documents" "$APP_DIR/shared/logs" "$APP_DIR/releases" "$APP_DIR/tmp"
printf '%s\n' "$NODE_BIN" > "$APP_DIR/shared/node.path"
chmod 600 "$APP_DIR/shared/node.path"

# 5. Initialize shared/.env securely only if missing (generating distinct 256-bit random secrets)
if [[ ! -f "$APP_DIR/shared/.env" ]]; then
  DATA_KEY="$("$NODE_BIN" -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))")"
  AUTH_KEY="$("$NODE_BIN" -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))")"
  BACKUP_KEY="$("$NODE_BIN" -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))")"
  INIT_PASS="$("$NODE_BIN" -e "console.log(require('node:crypto').randomBytes(12).toString('base64url') + '!A9')")"
  (set -o noclobber; cat > "$APP_DIR/shared/.env") <<EOF
NODE_ENV=production
APP_URL=${APP_URL}
API_URL=${APP_URL}/api/v1
TRUST_PROXY=1
TRUSTED_PROXIES=127.0.0.1,::1
COOKIE_SECURE=1
CORS_ORIGINS=${APP_URL}
DB_TYPE=mysql
DB_HOST=${DB_HOST:-localhost}
DB_PORT=${DB_PORT:-3306}
DB_NAME=${DB_NAME:-}
DB_USER=${DB_USER:-}
DB_PASSWORD=${DB_PASSWORD:-}
DATA_ENCRYPTION_KEY=${DATA_KEY}
AUTH_TOKEN_SECRET=${AUTH_KEY}
BACKUP_ENCRYPTION_KEY=${BACKUP_KEY}
ADMIN_EMAIL=${ADMIN_EMAIL}
ADMIN_PASSWORD=${INIT_PASS}
SUPER_ADMIN_ID=1
ACCESS_TOKEN_TTL_SEC=900
REFRESH_TOKEN_DAYS=14
SESSION_IDLE_HOURS=24
BACKUP_RETENTION_WEEKLY_DAYS=28
BACKUP_RETENTION_WEEKLY_COUNT=4
BACKUP_RETENTION_PRE_UPDATE=4
EOF
  chmod 600 "$APP_DIR/shared/.env"
  echo "Created $APP_DIR/shared/.env with fresh 256-bit keys."
  echo "Initial Admin Password generated in shared/.env (rotate after first login and remove ADMIN_PASSWORD from shared/.env)."
else
  chmod 600 "$APP_DIR/shared/.env"
  echo "Existing $APP_DIR/shared/.env preserved."
fi

# 6. Configure shared/worker.env (optional token for public repos; token supported for private repos)
if [[ ! -f "$APP_DIR/shared/worker.env" ]]; then
  (set -o noclobber; cat > "$APP_DIR/shared/worker.env") <<EOF
GITHUB_REPOSITORY=${GITHUB_REPO}
# Optional for public repositories; set a read-only token if private:
GITHUB_TOKEN=
EOF
  chmod 600 "$APP_DIR/shared/worker.env"
  echo "Created $APP_DIR/shared/worker.env (no token required for public repository)."
else
  chmod 600 "$APP_DIR/shared/worker.env"

fi

"$NODE_BIN" --input-type=module -e "import {pathToFileURL} from 'node:url'; import fs from 'node:fs'; import {parseEnv} from 'node:util'; const [repo,root]=process.argv.slice(1); const cfgPath=fs.existsSync(repo+'/src/core/config.mjs')?repo+'/src/core/config.mjs':repo+'/src/config.mjs'; const {loadConfig}=await import(pathToFileURL(cfgPath)); const raw=fs.existsSync(root+'/shared/.env')?parseEnv(fs.readFileSync(root+'/shared/.env','utf8')):{}; loadConfig({...raw,NODE_ENV:'production',SHARED_DIR:root+'/shared'},{allowSetupMode:true});" "$REPO_DIR" "$APP_DIR"

# The locked worker installs bootstrap files during verified activation and retains any cPanel stub.
echo "Running deployment from verified GitHub Release..."
SMARTTECH_ROOT="$APP_DIR" bash "$REPO_DIR/scripts/deploy.sh"
echo "Checking HTTPS installation readiness (or initial provisioning)..."
SMARTTECH_ROOT="$APP_DIR" bash "$REPO_DIR/scripts/dispatch.sh" health --provisioning
echo "=== SmartTech PM installed and verified at $APP_URL ==="
