#!/usr/bin/env bash
# Disposable GitHub runner only. This configures its local Apache, never the hosting account.
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_OS:-}" == Linux ]]
repo="$PWD"
fixture="$(sudo mktemp -d /var/www/smarttech-ci.XXXXXX)"
sudo chown "$(id -un):$(id -gn)" "$fixture"
chmod 755 "$fixture"
root="$fixture/app"
site="$fixture/docroot"
id="$(node -p 'crypto.randomUUID()')"
mkdir -p "$root/shared/data" "$root/tmp" "$root/releases/$id" "$site"
mkdir -p "$site/.well-known/acme-challenge"
printf 'challenge-fixture' > "$site/.well-known/acme-challenge/test-token"
cp deploy/cpanel-security.htaccess "$site/.htaccess"
cp app.js "$root/"
node --input-type=module - "$root" "$id" <<'JS'
import fs from 'node:fs';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {pack} from './lib/release.mjs';
const [root,id]=process.argv.slice(2);
for(const [name,data] of Object.entries(JSON.parse(pack(process.cwd())).files)){
 const f=path.join(root,'releases',id,name);fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,Buffer.from(data,'base64'));
}
const keys=['DATA_ENCRYPTION_KEY','AUTH_TOKEN_SECRET','BACKUP_ENCRYPTION_KEY','ADMIN_PASSWORD'].map(k=>k+'='+randomBytes(32).toString('hex'));
const dbCfg=[
  'DB_TYPE=mysql',
  'DB_HOST='+(process.env.TEST_MYSQL_HOST||'127.0.0.1'),
  'DB_PORT='+(process.env.TEST_MYSQL_PORT||'3306'),
  'DB_NAME='+(process.env.TEST_MYSQL_NAME||'smarttech_passenger'),
  'DB_USER='+(process.env.TEST_MYSQL_USER||'root'),
  'DB_PASSWORD='+(process.env.TEST_MYSQL_PASSWORD||''),
  'SETUP_LOCKED=1',
];
fs.writeFileSync(path.join(root,'shared/.env'),['APP_URL=https://bebest.am','TRUST_PROXY=1',...dbCfg,...keys].join('\n'),{mode:0o600});
JS
(cd "$root/releases/$id" && node scripts/build.mjs)
sudo apt-get update -qq
sudo apt-get install -y apache2 libapache2-mod-passenger
sudo a2enmod passenger
sudo a2enmod rewrite
sudo tee /etc/apache2/sites-available/smarttech-ci.conf >/dev/null <<CONF
Listen 127.0.0.1:18765
<VirtualHost 127.0.0.1:18765>
ServerName bebest.am
DocumentRoot "$site"
PassengerEnabled on
PassengerAppRoot "$root"
PassengerAppType node
PassengerStartupFile app.js
PassengerNodejs "$(command -v node)"
PassengerUser $(id -un)
PassengerGroup $(id -gn)
PassengerAppEnv production
<Directory "$site">
Require all granted
AllowOverride All
Options -MultiViews
</Directory>
</VirtualHost>
CONF
sudo a2ensite smarttech-ci
sudo apachectl configtest
sudo systemctl restart apache2
url=http://127.0.0.1:18765
check() {
 local actual
 actual="$(curl --noproxy '*' --max-time 45 --silent --show-error -H "Host: $1" -H 'X-Forwarded-Proto: https' -o "$fixture/response" -w '%{http_code}' "$url$2")"
 [[ "$actual" == "$3" ]] || { echo "FAIL $2 expected $3 received $actual"; sudo tail -40 /var/log/apache2/error.log | grep -E 'AH[0-9]+|Cannot spawn|Missing active|Permission denied|Cannot find module' || true; exit 1; }
 echo "PASS $2 returned $actual"
}
check bebest.am /api/v1/health 200

# R45: Concurrent Apache/Passenger burst verification (40 parallel requests, concurrency 10)
seq 1 40 | xargs -n1 -P10 -I{} bash -c '
  code="$(curl --noproxy "*" --max-time 30 --silent -H "Host: bebest.am" -H "X-Forwarded-Proto: https" -o /dev/null -w "%{http_code}" "'"$url"'/api/v1/health")"
  [[ "$code" == "200" ]] || { echo "CONCURRENCY_FAIL:$code"; exit 1; }
'
echo "PASS R45 concurrent Passenger health burst (40/40 x HTTP 200)"
[[ -f "$root/active.json" ]] || { echo "FAIL active.json was not auto-generated"; exit 1; }
node -e "const fs=require('fs'),r=JSON.parse(fs.readFileSync(process.argv[1],'utf8')),a=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));if(!r.ok||r.status!=='healthy'||Object.keys(r).length!==2||a.current!==process.argv[3])process.exit(1)" "$fixture/response" "$root/active.json" "$id"
check bebest.am / 200
check bebest.am /mail 200
check bebest.am /mail-manifest.webmanifest 200
check bebest.am /mail-logo.svg 200
check bebest.am /mail-sw.js 200
check bebest.am /.well-known/acme-challenge/test-token 200
check bebest.am /.well-known/oauth-protected-resource 200
check bebest.am /.well-known/oauth-protected-resource/mcp 200
check bebest.am /.well-known/oauth-authorization-server 200
check bebest.am /.well-known/openid-configuration 200
check bebest.am /mcp 401
mcp_post_code="$(curl --noproxy '*' --max-time 30 --silent -D "$fixture/mcp_headers" -H "Host: bebest.am" -H 'X-Forwarded-Proto: https' -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"ci","version":"1.0"}}}' -o "$fixture/mcp_body" -w '%{http_code}' "$url/mcp")"
[[ "$mcp_post_code" == "401" ]] || { echo "FAIL POST /mcp expected 401 received $mcp_post_code"; exit 1; }
grep -qi 'www-authenticate:.*resource_metadata="https://bebest\.am/\.well-known/oauth-protected-resource/mcp"' "$fixture/mcp_headers" || { echo "FAIL POST /mcp missing RFC 9728 WWW-Authenticate"; cat "$fixture/mcp_headers"; exit 1; }
mcp_opt_code="$(curl --noproxy '*' --max-time 30 --silent -X OPTIONS -D "$fixture/mcp_opt_headers" -H "Host: bebest.am" -H 'X-Forwarded-Proto: https' -H 'Origin: https://claude.ai' -H 'Access-Control-Request-Method: POST' -o /dev/null -w '%{http_code}' "$url/mcp")"
[[ "$mcp_opt_code" == "204" ]] || { echo "FAIL OPTIONS /mcp expected 204 received $mcp_opt_code"; exit 1; }
grep -qi 'access-control-allow-origin: https://claude\.ai' "$fixture/mcp_opt_headers" || { echo "FAIL OPTIONS /mcp missing Claude CORS header"; cat "$fixture/mcp_opt_headers"; exit 1; }
echo "PASS Claude MCP discovery, 401 WWW-Authenticate, and CORS through Apache/Passenger + .htaccess"
check bebest.am /.env 403
check wrong.example.invalid /api/v1/health 421

# A configured installation must fail closed when configuration disappears, never reopen Setup.
mv "$root/shared/.env" "$fixture/env.bak"
sudo systemctl restart apache2
check bebest.am /api/v1/health 500
check bebest.am /setup 500
mv "$fixture/env.bak" "$root/shared/.env"
sudo systemctl restart apache2
check bebest.am /api/v1/health 200

# R45: Concurrent Apache/Passenger burst verification (40 parallel requests, concurrency 10)
seq 1 40 | xargs -n1 -P10 -I{} bash -c '
  code="$(curl --noproxy "*" --max-time 30 --silent -H "Host: bebest.am" -H "X-Forwarded-Proto: https" -o /dev/null -w "%{http_code}" "'"$url"'/api/v1/health")"
  [[ "$code" == "200" ]] || { echo "CONCURRENCY_FAIL:$code"; exit 1; }
'
echo "PASS R45 concurrent Passenger health burst (40/40 x HTTP 200)"

if [[ -n "${TEST_MARIADB_HOST:-}" ]]; then
  mfixture="$(sudo mktemp -d /var/www/smarttech-mariadb.XXXXXX)"
  sudo chown "$(id -un):$(id -gn)" "$mfixture"
  chmod 755 "$mfixture"
  mroot="$mfixture/app"
  msite="$mfixture/docroot"
  mkdir -p "$mroot/shared/data" "$mroot/tmp" "$mroot/releases" "$msite"
  cp deploy/cpanel-security.htaccess "$msite/.htaccess"
  sudo tee /etc/apache2/sites-available/smarttech-mariadb-ci.conf >/dev/null <<CONF
Listen 127.0.0.1:18766
<VirtualHost 127.0.0.1:18766>
ServerName bebest.am
DocumentRoot "$msite"
PassengerEnabled on
PassengerAppRoot "$mroot"
PassengerAppType node
PassengerStartupFile app.js
PassengerNodejs "$(command -v node)"
PassengerUser $(id -un)
PassengerGroup $(id -gn)
PassengerAppEnv production
<Directory "$msite">
Require all granted
AllowOverride All
Options -MultiViews
</Directory>
</VirtualHost>
CONF
  sudo a2ensite smarttech-mariadb-ci
  sudo apachectl configtest
  sudo systemctl reload apache2
  MARIADB_PASSENGER_FIXTURE="$mfixture" \
  MARIADB_PASSENGER_ROOT="$mroot" \
  MARIADB_PASSENGER_URL="http://127.0.0.1:18766" \
  node tests/ci/mariadb-upgrade-ci.mjs
fi
