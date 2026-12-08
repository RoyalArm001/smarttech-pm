#!/bin/bash
# SmartTech PM — Safe cPanel First-Time Verification & Installation Script
# Strictly scoped ONLY to:
#   APP_DIR:  /home/mdvovqwqjkwglcdq/employees-app (or $SMARTTECH_ROOT)
#   REPO_DIR: /home/mdvovqwqjkwglcdq/repositories/smarttech-pm (or $SMARTTECH_REPO)
#   DOC_ROOT: /home/mdvovqwqjkwglcdq/public_html/pm (read-only / optional .htaccess check)
# Never touches any other project directory on the cPanel account.

set -euo pipefail
umask 077

APP_DIR="${SMARTTECH_ROOT:-$HOME/employees-app}"
REPO_DIR="${SMARTTECH_REPO:-$HOME/repositories/smarttech-pm}"
DOC_ROOT="${SMARTTECH_DOCROOT:-$HOME/public_html/pm}"
APP_URL="${APP_URL:-https://pm.smarttechllc.am}"
ADMIN_EMAIL="${ADMIN_EMAIL:-admin@smarttechllc.am}"
GITHUB_REPO="${GITHUB_REPOSITORY:-RoyalArm001/smarttech-pm}"
SSH_HOST_ALIAS="${GITHUB_SSH_ALIAS:-github.com}"

echo "=== SmartTech PM cPanel Pre-Flight Check ==="
echo "HOME:     $HOME"
echo "APP_DIR:  $APP_DIR"
echo "REPO_DIR: $REPO_DIR"
echo "DOC_ROOT: $DOC_ROOT"
echo "APP_URL:  $APP_URL"

# 1. Verify Node.js & SQLite
NODE_BIN="$(command -v node || true)"
if [[ -z "$NODE_BIN" ]]; then
  echo "ERROR: node not found in PATH. Activate CloudLinux Node.js Virtual Environment first." >&2
  exit 1
fi
echo "Node binary: $NODE_BIN ($("$NODE_BIN" -v))"
"$NODE_BIN" -e "
  const [maj, min] = process.versions.node.split('.').map(Number);
  if (maj < 22 || (maj === 22 && min < 13)) { console.error('Need Node >=22.13'); process.exit(1); }
  require('node:sqlite');
  console.log('node:sqlite check: OK');
"

# 2. Verify repository & SSH access without modifying other repos
if [[ ! -d "$REPO_DIR/.git" ]]; then
  echo "ERROR: Git repository not found at $REPO_DIR" >&2
  exit 1
fi
echo "Checking SSH key auth against ${SSH_HOST_ALIAS}..."
set +e
ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -T "git@${SSH_HOST_ALIAS}" >/tmp/st_ssh_check.$$ 2>&1
SSH_RC=$?
set -e
if ! grep -qi "successfully authenticated" /tmp/st_ssh_check.$$; then
  cat /tmp/st_ssh_check.$$ >&2
  rm -f /tmp/st_ssh_check.$$
  echo "ERROR: SSH authentication failed (Permission denied (publickey)). Configure Deploy Key and ~/.ssh/config first." >&2
  exit 1
fi
rm -f /tmp/st_ssh_check.$$
echo "SSH Deploy Key auth: OK"

# 3. Verify document root safety (never touch sibling websites)
if [[ -d "$DOC_ROOT" ]]; then
  echo "DocumentRoot exists: $DOC_ROOT"
  non_empty=$(find "$DOC_ROOT" -mindepth 1 -maxdepth 1 ! -name '.htaccess' ! -name '.well-known' 2>/dev/null || true)
  if [[ -n "$non_empty" ]]; then
    echo "WARNING: $DOC_ROOT contains files besides .htaccess/.well-known:"
    echo "$non_empty"
    echo "Ensure Passenger serves https://pm.smarttechllc.am directly and remove unintended static files from pm/ if conflicting."
  fi
fi

# 4. Initialize isolated shared directories inside APP_DIR
mkdir -p "$APP_DIR/shared/data" "$APP_DIR/shared/backups" "$APP_DIR/shared/uploads" "$APP_DIR/shared/documents" "$APP_DIR/shared/logs" "$APP_DIR/releases" "$APP_DIR/tmp"
chmod 700 "$APP_DIR/shared" "$APP_DIR/shared/data" "$APP_DIR/shared/backups" "$APP_DIR/shared/uploads" "$APP_DIR/shared/documents" "$APP_DIR/shared/logs" "$APP_DIR/releases" "$APP_DIR/tmp"
echo "$NODE_BIN" > "$APP_DIR/shared/node.path"
chmod 600 "$APP_DIR/shared/node.path"

# 5. Initialize shared/.env securely if missing (generating distinct 256-bit random secrets)
if [[ ! -f "$APP_DIR/shared/.env" ]]; then
  DATA_KEY="$("$NODE_BIN" -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))")"
  AUTH_KEY="$("$NODE_BIN" -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))")"
  BACKUP_KEY="$("$NODE_BIN" -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))")"
  INIT_PASS="$("$NODE_BIN" -e "console.log(require('node:crypto').randomBytes(12).toString('base64url') + '!A9')")"
  cat > "$APP_DIR/shared/.env" <<EOF
NODE_ENV=production
APP_URL=${APP_URL}
API_URL=${APP_URL}/api/v1
TRUST_PROXY=1
TRUSTED_PROXIES=127.0.0.1,::1
COOKIE_SECURE=1
CORS_ORIGINS=${APP_URL}
DATA_ENCRYPTION_KEY=${DATA_KEY}
AUTH_TOKEN_SECRET=${AUTH_KEY}
BACKUP_ENCRYPTION_KEY=${BACKUP_KEY}
ADMIN_EMAIL=${ADMIN_EMAIL}
ADMIN_PASSWORD=${INIT_PASS}
SUPER_ADMIN_ID=1
ACCESS_TOKEN_TTL_SEC=900
REFRESH_TOKEN_DAYS=14
SESSION_IDLE_HOURS=24
BACKUP_RETENTION_DAILY=14
BACKUP_RETENTION_PRE_UPDATE=30
BACKUP_RETENTION_MANUAL=14
EOF
  chmod 600 "$APP_DIR/shared/.env"
  echo "Created $APP_DIR/shared/.env with fresh 256-bit keys."
  echo "Initial Admin Password generated in shared/.env (rotate after first login and remove ADMIN_PASSWORD from shared/.env)."
else
  chmod 600 "$APP_DIR/shared/.env"
  echo "Existing $APP_DIR/shared/.env preserved."
fi

# 6. Check shared/worker.env for private GitHub Release downloads
if [[ ! -f "$APP_DIR/shared/worker.env" ]]; then
  cat > "$APP_DIR/shared/worker.env" <<EOF
GITHUB_REPOSITORY=${GITHUB_REPO}
GITHUB_TOKEN=REPLACE_WITH_FINE_GRAINED_CONTENTS_READ_ONLY_TOKEN
EOF
  chmod 600 "$APP_DIR/shared/worker.env"
  echo "ACTION REQUIRED: Edit $APP_DIR/shared/worker.env and insert your read-only GitHub token, then re-run:"
  echo "  SMARTTECH_ROOT=$APP_DIR bash $REPO_DIR/scripts/deploy.sh"
  exit 0
fi

if grep -q "REPLACE_WITH_FINE_GRAINED" "$APP_DIR/shared/worker.env"; then
  echo "ERROR: $APP_DIR/shared/worker.env still contains placeholder token." >&2
  exit 1
fi
chmod 600 "$APP_DIR/shared/worker.env"

# 7. Sync startup bootstrap files and deploy latest verified GitHub release
for f in app.js package.json package-lock.json; do
  if [[ -f "$REPO_DIR/$f" && ! -f "$APP_DIR/$f" ]]; then
    cp "$REPO_DIR/$f" "$APP_DIR/$f"
  fi
done

echo "Running deployment from verified GitHub Release..."
SMARTTECH_ROOT="$APP_DIR" bash "$REPO_DIR/scripts/deploy.sh"
echo "Running HTTPS healthcheck..."
SMARTTECH_ROOT="$APP_DIR" bash "$REPO_DIR/scripts/healthcheck.sh"
echo "=== SmartTech PM installed and verified at $APP_URL ==="
