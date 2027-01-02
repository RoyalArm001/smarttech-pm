import '../helpers/isolated-env.mjs';
import test from 'node:test';
import { authenticateRequest, loginWithPassword, rotateRefreshToken, issueDirectWebSession } from '../../src/auth/auth.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../../src/db/db.mjs';
import { MysqlDatabase } from '../../src/db/mysql-db.mjs';
import { exportMysqlToSqliteSnapshot, initSqliteBackupSchema } from '../../src/db/sqlite-backup.mjs';
import { loadConfig } from '../../src/core/config.mjs';
import { hashPasswordSync } from '../../src/auth/crypto.mjs';
import { createEncryptedBackup } from '../../src/db/backup.mjs';
import { createRoutes } from '../../src/routes/routes.mjs';
import { registerSystemAdminRoutes } from '../../src/routes/system-admin-routes.mjs';
import { HttpError } from '../../src/core/validation.mjs';
import { openOperations, enqueue, save as saveSetting } from '../../lib/operations.mjs';
import { verifyInstalled } from '../../lib/recovery.mjs';
import { githubSource, inspect, pack } from '../../lib/release.mjs';
import { connectMysqlWire, MAX_WIRE_RESPONSE_BYTES } from '../../src/db/mysql-wire.mjs';
import { upsertIntegration } from '../../src/integrations/integrations-store.mjs';
import { runCpanelGitSync } from '../../lib/autoupdate.mjs';

function mkFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-sysadmin-'));
  const cfg = loadConfig({
    NODE_ENV: 'test',
    SMARTTECH_DATA_DIR: dir,
    SHARED_DIR: dir,
    DB_TYPE: 'mysql',
    DB_HOST: '127.0.0.1',
    DB_PORT: '3307',
    DB_NAME: 'cfg_only_sysadmin',
    DB_USER: 'root',
    DB_PASSWORD: 'MySuperDbPassword123',
    BACKUPS_DIR: path.join(dir, 'backups'),
    UPLOADS_DIR: path.join(dir, 'uploads'),
    LOGS_DIR: path.join(dir, 'logs'),
    APP_URL: 'https://pm.test.local',
  });
  const dbPath = path.join(dir, 'test.sqlite');
  const db = openDatabase(dbPath);
  initSqliteBackupSchema(db.raw);
  db.isConnected = () => true;
  db.serverVersion = '10.11.6-MariaDB-test';
  return {
    dir,
    cfg,
    db,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function seedUsers(db) {
  const saPass = 'SuperAdminPass!2026';
  const adminPass = 'AdminPass!2026';
  const empPass = 'EmpPass!2026';
  const saId = Number(db.run(
    "INSERT INTO users (name, title, email, password_hash, access, active, preferred_language, account_status) VALUES (?, ?, ?, ?, 'super_admin', 1, 'ru', 'active')",
    'Super Admin', 'CEO', 'sa@sysadmin.local', hashPasswordSync(saPass)
  ).lastInsertRowid);
  const adminId = Number(db.run(
    "INSERT INTO users (name, title, email, password_hash, access, active, preferred_language, account_status) VALUES (?, ?, ?, ?, 'admin', 1, 'en', 'active')",
    'Regular Admin', 'PM', 'admin@sysadmin.local', hashPasswordSync(adminPass)
  ).lastInsertRowid);
  const empId = Number(db.run(
    "INSERT INTO users (name, title, email, password_hash, access, active, preferred_language, account_status) VALUES (?, ?, ?, ?, 'employee', 1, 'hy', 'active')",
    'Worker', 'Dev', 'emp@sysadmin.local', hashPasswordSync(empPass)
  ).lastInsertRowid);
  return {
    sa: { id: saId, access: 'super_admin', email: 'sa@sysadmin.local', password: saPass },
    admin: { id: adminId, access: 'admin', email: 'admin@sysadmin.local', password: adminPass },
    emp: { id: empId, access: 'employee', email: 'emp@sysadmin.local', password: empPass },
  };
}

async function callRoute(routes, method, urlPath, { user, body, query = '' } = {}) {
  const fullUrl = new URL(`http://127.0.0.1${urlPath}${query ? '?' + query : ''}`);
  for (const r of routes) {
    if (r.method !== method) continue;
    const m = fullUrl.pathname.match(r.re);
    if (!m) continue;
    if (!r.public && (!user || !user.id)) throw new HttpError(401, 'Требуется вход');
    if (r.roles && !r.roles.includes(user.access)) throw new HttpError(403, 'Недостаточно прав');
    const captured = { status: null, headers: null, body: null };
    const mockRes = {
      writeHead(code, headers) {
        captured.status = code;
        captured.headers = headers;
      },
      end(chunk) {
        captured.body = chunk;
      },
    };
    const result = await r.handler({
      user,
      params: m.groups || {},
      body: body ?? {},
      url: fullUrl,
      ip: '127.0.0.1',
      userAgent: 'sysadmin-test',
      auth: { csrfCookie: 'csrf' },
      req: { headers: {} },
      res: mockRes,
    });
    return { result, captured };
  }
  throw new Error(`Route not found: ${method} ${urlPath}`);
}

test('System Overview enforces Super Admin RBAC, computes 8 update stages, and redacts failure secrets', async () => {
  const fx = mkFixture();
  try {
    const users = seedUsers(fx.db);
    const opsDb = openOperations(fx.cfg.sharedDir);
    try {
      const failedJobId = enqueue(opsDb, 'install', String(users.sa.id));
      opsDb.prepare('UPDATE jobs SET state = ?, progress = ?, step = ?, finished = CURRENT_TIMESTAMP WHERE id = ?').run(
        'failed',
        80,
        'Migration subprocess failed: DB_PASSWORD=SuperSecret123 token=abcdef0123456789abcdef0123456789',
        failedJobId
      );
      opsDb.prepare('INSERT INTO events(job, message) VALUES (?, ?)').run(failedJobId, 'migrate.mjs failed with exit code 1');
      saveSetting(opsDb, 'lastFailure', {
        at: '2026-12-15T10:00:00.000Z',
        version: '1.8.6',
        subprocess: 'scripts/migrate.mjs',
        reason: 'Access denied; password=SuperSecret123 Bearer abcdef0123456789abcdef0123456789',
        stderrTail: 'ERROR password=SuperSecret123 Authorization: Bearer tok_secret_9876543210abcdef',
      });
      saveSetting(opsDb, 'latest', {
        version: '1.8.6',
        digest: 'sha256:' + 'a'.repeat(64),
        published: '2026-12-15T09:00:00.000Z',
      });
    } finally {
      opsDb.close();
    }

    // Seed resolved (historical) and unresolved incidents
    fx.db.run(
      "INSERT INTO employee_incidents (incident_code, employee_id, component, category, severity, status, sanitized_message) VALUES ('INC-OLD', ?, 'database', 'system', 'critical', 'resolved', 'Old fixed db hiccup')",
      users.emp.id
    );
    fx.db.run(
      "INSERT INTO employee_incidents (incident_code, employee_id, component, category, severity, status, sanitized_message) VALUES ('INC-NEW', ?, 'database', 'system', 'high', 'new', 'Active issue')",
      users.emp.id
    );

    const routes = createRoutes(fx.db, fx.cfg);

    await assert.rejects(() => callRoute(routes, 'GET', '/api/admin/system/overview', { user: users.admin }), { status: 403 });
    await assert.rejects(() => callRoute(routes, 'GET', '/api/admin/system/overview', { user: users.emp }), { status: 403 });

    const { result: ov } = await callRoute(routes, 'GET', '/api/admin/system/overview', { user: users.sa });
    assert.ok(ov.app.version);
    assert.equal(ov.app.nodeVersion, process.version);
    assert.equal(ov.unresolvedErrorsCount, 1); // Only INC-NEW, not INC-OLD
    assert.equal(ov.updates.compatibility.sha256FormatValid, true);
    assert.equal(ov.updates.stageSteps.length, 8);
    const migStage = ov.updates.stageSteps.find(s => s.key === 'migration');
    assert.equal(migStage?.state, 'failed');
    assert.equal(ov.updates.failureDiagnostics.affectedStage, 'migration');
    assert.equal(ov.updates.failureDiagnostics.recommendedAction, 'action_check_db_migration');

    const serialized = JSON.stringify(ov);
    assert.doesNotMatch(serialized, /SuperSecret123/);
    assert.doesNotMatch(serialized, /MySuperDbPassword123/);
    assert.doesNotMatch(serialized, /tok_secret_9876543210abcdef/);
  } finally {
    fx.cleanup();
  }
});

test('Backup Center classifies verified/incomplete/failed/unverified entries and serves RBAC-checked download', async () => {
  const fx = mkFixture();
  try {
    const users = seedUsers(fx.db);
    const created = createEncryptedBackup(fx.db, fx.cfg, {
      kind: 'weekly',
      createdBy: users.sa.id,
      notes: 'verified weekly test',
    });

    // Incomplete temporary file + corrupted unverified file on disk
    fs.writeFileSync(path.join(fx.cfg.backupsDir, 'incomplete-job.tmp'), 'partial');
    const corruptFile = path.join(fx.cfg.backupsDir, 'corrupted-weekly-bad.db.gz.enc');
    fs.writeFileSync(corruptFile, Buffer.from('BADHDR123456789012345678901234567890'));
    fx.db.run(
      "INSERT INTO backup_history (backup_id, kind, file_path, sha256, format, size_bytes, encrypted, verified, schema_version, created_by, notes) VALUES (?, 'manual', ?, ?, 'sqlite_enc_v1', 36, 1, 0, 18, ?, 'bad file')",
      'corrupted-weekly-bad',
      corruptFile,
      '0'.repeat(64),
      users.sa.id
    );

    const routes = createRoutes(fx.db, fx.cfg);
    await assert.rejects(() => callRoute(routes, 'GET', '/api/admin/backups', { user: users.emp }), { status: 403 });

    const { result: listRes } = await callRoute(routes, 'GET', '/api/admin/backups', { user: users.admin });
    assert.ok(Array.isArray(listRes.entries));
    assert.ok(listRes.summary.availableStorage);
    assert.ok(listRes.summary.counts.verified >= 1);
    assert.ok(listRes.summary.counts.incomplete >= 1);
    assert.ok(listRes.summary.counts.failed >= 1);

    const verifiedItem = listRes.entries.find(e => e.backupId === created.backupId);
    const partialItem = listRes.entries.find(e => e.integrityStatus === 'incomplete');
    const corruptItem = listRes.entries.find(e => e.backupId === 'corrupted-weekly-bad');
    assert.equal(verifiedItem?.integrityStatus, 'verified');
    assert.equal(verifiedItem?.canDownload, true);
    assert.equal(partialItem?.canDownload, false);
    assert.equal(corruptItem?.integrityStatus, 'failed');

    await assert.rejects(() => callRoute(routes, 'GET', `/api/admin/backups/${created.backupId}/download`, { user: users.emp }), { status: 403 });
    await assert.rejects(() => callRoute(routes, 'GET', '/api/admin/backups/missing-id-999/download', { user: users.admin }), { status: 404 });

    const { captured } = await callRoute(routes, 'GET', `/api/admin/backups/${created.backupId}/download`, { user: users.admin });
    assert.equal(captured.status, 200);
    assert.equal(captured.headers['X-Content-Type-Options'], 'nosniff');
    assert.equal(captured.headers['Cache-Control'], 'no-store');
    assert.ok(Buffer.isBuffer(captured.body));
    assert.equal(captured.body.length, created.sizeBytes);

    const dlAudit = fx.db.get("SELECT action, status, target_id FROM audit_logs WHERE action = 'backup.download' AND target_id = ?", created.backupId);
    assert.equal(dlAudit?.status, 'success');
  } finally {
    fx.cleanup();
  }
});

test('Protected Recovery & Rollback endpoints enforce Super Admin role, confirmation flag, password verification, and audit logging', async () => {
  const fx = mkFixture();
  try {
    const users = seedUsers(fx.db);
    const triggeredCalls = [];
    const routes = [];
    const route = (method, pattern, opts, handler) => {
      const re = new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[A-Za-z0-9_-]+)') + '$');
      routes.push({ method, re, ...opts, handler });
    };

    const mockCfg = { ...fx.cfg, deploymentRoot: fx.dir };
    registerSystemAdminRoutes(route, {
      db: fx.db,
      cfg: mockCfg,
      readAppVersionInfo: () => ({ version: '1.10.0', schema: { target: 18 } }),
      setupStatusPayload: () => ({ setupLocked: true, database: { connected: true, schemaVersion: 18 } }),
      buildBackupGroups: () => ({ history: [], files: [], featuredWeekly: [], historyFiles: [], lastSuccessfulAt: null, weeklySchedule: {} }),
      loadOpsModule: async () => await import('../../lib/operations.mjs'),
      loadGitModule: async () => null,
      triggerDeploymentWorker: mode => { triggeredCalls.push(mode); return true; },
    });

    await assert.rejects(() => callRoute(routes, 'POST', '/api/admin/recovery/rollback', {
      user: users.admin,
      body: { confirm: true, currentPassword: users.admin.password },
    }), { status: 403 });

    await assert.rejects(() => callRoute(routes, 'POST', '/api/admin/recovery/rollback', {
      user: users.sa,
      body: { confirm: false, currentPassword: users.sa.password },
    }), { status: 400 });

    await assert.rejects(() => callRoute(routes, 'POST', '/api/admin/recovery/rollback', {
      user: users.sa,
      body: { confirm: true, currentPassword: 'WrongPassword!' },
    }), { status: 403 });

    const deniedAudit = fx.db.get("SELECT status, action FROM audit_logs WHERE action = 'system.recovery_denied'");
    assert.equal(deniedAudit?.status, 'denied');

    const { result: okRes } = await callRoute(routes, 'POST', '/api/admin/recovery/rollback', {
      user: users.sa,
      body: { confirm: true, currentPassword: users.sa.password },
    });
    assert.equal(okRes.ok, true);
    assert.ok(okRes.id > 0);
    assert.deepEqual(triggeredCalls, ['cron']);

    const opsDb = openOperations(fx.cfg.sharedDir);
    try {
      const queued = opsDb.prepare('SELECT action, state FROM jobs WHERE id = ?').get(okRes.id);
      assert.equal(queued?.action, 'rollback');
      assert.equal(queued?.state, 'queued');
    } finally {
      opsDb.close();
    }
  } finally {
    fx.cleanup();
  }
});

test('System Logs aggregates multi-component logs, filters, groups repeated errors, paginates, and redacts secrets', async () => {
  const fx = mkFixture();
  try {
    const users = seedUsers(fx.db);
    // Repeated database error rows + secret token in audit_logs details_json
    for (let i = 0; i < 3; i += 1) {
      fx.db.appendAuditLog({
        actorUserId: users.sa.id,
        actorRole: 'super_admin',
        action: 'backup.verify',
        status: 'failure',
        targetType: 'backup',
        targetId: String(i + 1),
        details: {
          smtpPass: 'TopSecretSmtp999',
          token: 'TopSecretToken888',
          error: 'Timeout reaching DB; password=LeakedInMsg777',
        },
      });
    }
    fx.db.run(
      "INSERT INTO employee_incidents (incident_code, employee_id, component, category, severity, status, sanitized_message) VALUES ('INC-NC', ?, 'nextcloud', 'integration', 'critical', 'new', 'Nextcloud auth failed')",
      users.emp.id
    );

    const routes = createRoutes(fx.db, fx.cfg);
    await assert.rejects(() => callRoute(routes, 'GET', '/api/admin/system/logs', { user: users.emp }), { status: 403 });

    // Admin has read access
    const { result: allLogs } = await callRoute(routes, 'GET', '/api/admin/system/logs', {
      user: users.admin,
      query: 'page=1&pageSize=10',
    });
    assert.ok(allLogs.total >= 4);
    assert.ok(allLogs.facets.components.backup >= 3);
    assert.ok(allLogs.facets.components.integration >= 1);

    const rawAll = JSON.stringify(allLogs);
    assert.doesNotMatch(rawAll, /TopSecretSmtp999/);
    assert.doesNotMatch(rawAll, /TopSecretToken888/);
    assert.doesNotMatch(rawAll, /LeakedInMsg777/);

    // Grouping repeated errors collapses 3 backup failures into 1 entry with occurrences = 3
    const { result: groupedBackup } = await callRoute(routes, 'GET', '/api/admin/system/logs', {
      user: users.sa,
      query: 'component=backup&status=failure&group=1',
    });
    assert.equal(groupedBackup.grouped, true);
    assert.equal(groupedBackup.items.length, 1);
    assert.equal(groupedBackup.items[0].occurrences, 3);

    // Filter by critical severity finds incident
    const { result: critOnly } = await callRoute(routes, 'GET', '/api/admin/system/logs', {
      user: users.sa,
      query: 'severity=critical&q=Nextcloud',
    });
    assert.equal(critOnly.items.length, 1);
    assert.equal(critOnly.items[0].component, 'integration');
  } finally {
    fx.cleanup();
  }
});

test('MySQL wire reader streams >32MB multi-row responses without dropping connection & snapshot exports batched keyset pages', async () => {
  assert.ok(MAX_WIRE_RESPONSE_BYTES >= 256 * 1024 * 1024);

  const pkt = (seq, payload) => {
    const hdr = Buffer.allocUnsafe(4);
    hdr.writeUIntLE(payload.length, 0, 3);
    hdr[3] = seq & 0xff;
    return Buffer.concat([hdr, payload]);
  };
  const lenStr = s => {
    const b = Buffer.from(s, 'utf8');
    if (b.length < 251) return Buffer.concat([Buffer.from([b.length]), b]);
    const h = Buffer.allocUnsafe(4);
    h[0] = 0xfd;
    h.writeUIntLE(b.length, 1, 3);
    return Buffer.concat([h, b]);
  };

  let queryStage = 0;
  const server = net.createServer(sock => {
    const ver = Buffer.from('8.4.0\0');
    const greet = Buffer.concat([
      Buffer.from([10]),
      ver,
      Buffer.from([1, 0, 0, 0]),
      Buffer.alloc(8, 1),
      Buffer.from([0]),
      Buffer.from([0x0f, 0xa2]), // CLIENT_LONG_PASSWORD | LONG_FLAG | CONNECT_WITH_DB | PROTOCOL_41 | TRANSACTIONS | SECURE_CONNECTION
      Buffer.from([45]),
      Buffer.from([0x02, 0x00]),
      Buffer.from([0x08, 0x00]), // CLIENT_PLUGIN_AUTH
      Buffer.from([21]),
      Buffer.alloc(10, 0),
      Buffer.alloc(13, 2),
      Buffer.from('mysql_native_password\0'),
    ]);
    sock.write(pkt(0, greet));

    let inBuf = Buffer.alloc(0);
    sock.on('data', chunk => {
      inBuf = Buffer.concat([inBuf, chunk]);
      while (inBuf.length >= 4) {
        const l = inBuf.readUIntLE(0, 3);
        if (inBuf.length < 4 + l) break;
        const seq = inBuf[3];
        const body = inBuf.subarray(4, 4 + l);
        inBuf = inBuf.subarray(4 + l);
        if (queryStage === 0) {
          queryStage = 1;
          sock.write(pkt(seq + 1, Buffer.from([0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00])));
        } else if (body[0] === 0x03) {
          const sql = body.subarray(1).toString('utf8');
          if (sql.includes('SELECT val FROM big')) {
            const colDef = Buffer.concat([
              lenStr('def'), lenStr('d'), lenStr('big'), lenStr('big'), lenStr('val'), lenStr('val'),
              Buffer.from([0x0c, 0x2d, 0x00, 0x00, 0x00, 0x00, 0x00, 0xfc, 0x00, 0x00, 0x00, 0x00, 0x00]),
            ]);
            const eof = Buffer.from([0xfe, 0x00, 0x00, 0x02, 0x00]);
            sock.write(pkt(1, Buffer.from([1])));
            sock.write(pkt(2, colDef));
            sock.write(pkt(3, eof));
            const nineMb = 'X'.repeat(9 * 1024 * 1024);
            for (let r = 0; r < 4; r++) sock.write(pkt(4 + r, lenStr(nineMb)));
            sock.write(pkt(8, eof)); // 36 MB total > previous 32 MB limit
          } else {
            sock.write(pkt(1, Buffer.from([0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00])));
          }
        }
      }
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const wire = await connectMysqlWire({ host: '127.0.0.1', port: server.address().port, user: 'root', database: 'd' });
    const rows = await wire.query('SELECT val FROM big', 20000);
    assert.equal(rows.length, 4);
    assert.equal(rows[3].val.length, 9 * 1024 * 1024);
    await wire.close();
  } finally {
    server.close();
  }

  // Verify keyset batching inside exportMysqlToSqliteSnapshot across >30 audit_logs & documents rows (batch size 25)
  const fx = mkFixture();
  try {
    const users = seedUsers(fx.db);
    for (let i = 0; i < 32; i++) {
      fx.db.appendAuditLog({
        actorUserId: users.sa.id,
        actorRole: 'super_admin',
        action: `batch.test.${i}`,
        status: 'success',
        details: { idx: i },
      });
    }
    const sqOut = path.join(fx.dir, 'batched-snap.db');
    const seenBatchSql = [];
    const runMapped = (sql, params = []) => {
      if (sql.includes('information_schema.tables')) {
        return fx.db.all("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?", params[0]);
      }
      if (sql.includes('information_schema.columns')) {
        return fx.db.all(`PRAGMA table_info("${String(params[0]).replace(/"/g, '')}")`);
      }
      return fx.db.all(sql.replace(/`/g, '"'), ...params);
    };
    const mockMysql = {
      engine: 'mysql',
      tx: fn => fx.db.tx(fn),
      get: (sql, ...p) => runMapped(sql, p)[0],
      all: (sql, ...p) => runMapped(sql, p),
      raw: {
        query(sql, cleanParams = []) {
          if (sql.includes('audit_logs') && sql.includes('LIMIT 25')) seenBatchSql.push(sql);
          return runMapped(sql, cleanParams);
        },
      },
    };
    const res = exportMysqlToSqliteSnapshot(mockMysql, sqOut);
    assert.equal(res.tableCounts.audit_logs, 32);
    assert.ok(seenBatchSql.length >= 2, `Expected multiple keyset batches for 32 audit_logs rows, got ${seenBatchSql.length}`);
  } finally {
    fx.cleanup();
  }
});

test('runCpanelGitSync reports quarantined failedRelease accurately instead of claiming no updates', async () => {
  const fx = mkFixture();
  try {
    const relDir = path.join(fx.dir, 'releases', '00000000-0000-4000-8000-000000000001');
    fs.mkdirSync(relDir, { recursive: true });
    fs.writeFileSync(path.join(relDir, 'version.json'), JSON.stringify({ version: '1.8.5', api: 1, schema: { target: 18, min: 11, max: 18 } }));
    fs.writeFileSync(path.join(fx.dir, 'active.json'), JSON.stringify({ current: '00000000-0000-4000-8000-000000000001', previous: null }));

    const digest = 'sha256:' + 'b'.repeat(64);
    const opsDb = openOperations(fx.dir);
    try {
      saveSetting(opsDb, 'failedRelease', { version: '9.9.9', digest, reason: 'MySQL transaction connection lost' });
    } finally {
      opsDb.close();
    }

    await runCpanelGitSync(
      { root: fx.dir, shared: fx.dir, releases: path.join(fx.dir, 'releases'), pointer: path.join(fx.dir, 'active.json') },
      { latest: async () => ({ version: '9.9.9', digest, published: '2026-12-15T12:00:00Z', notes: '' }) },
      { actor: '1' }
    );

    const checkDb = openOperations(fx.dir);
    try {
      const latestJob = checkDb.prepare('SELECT step FROM jobs ORDER BY id DESC LIMIT 1').get();
      assert.match(latestJob?.step || '', /Релиз v9\.9\.9 пропущен \(карантин после сбоя\)/);
    } finally {
      checkDb.close();
    }
  } finally {
    fx.cleanup();
  }
});

test('MysqlDatabase options API preserves non-enumerable mysqlConfig.password and zero mysqlConfig spreads remain', async () => {
  // 1. Static guard: no source file in src/, lib/, scripts/ may spread mysqlConfig
  const walkMjs = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walkMjs(path.join(d, e.name)) : (e.name.endsWith('.mjs') ? [path.join(d, e.name)] : []));
  for (const dir of ['src', 'lib', 'scripts']) {
    for (const fullFile of walkMjs(path.join(process.cwd(), dir))) {
      const file = path.relative(path.join(process.cwd(), dir), fullFile);
      const code = fs.readFileSync(fullFile, 'utf8');
      assert.doesNotMatch(
        code,
        /\{\s*\.\.\.[a-zA-Z0-9_$.]*mysqlConfig/,
        `Unsafe object spread on mysqlConfig found in ${dir}/${file} (drops non-enumerable password)`
      );
    }
  }

  // 2. Spawn an out-of-process mock MySQL wire server (MysqlDatabase uses synchronous Atomics.wait)
  const serverScript = `
    const net = require('node:net');
    const crypto = require('node:crypto');
    const pkt = (seq, body) => {
      const h = Buffer.alloc(4);
      h.writeUIntLE(body.length, 0, 3);
      h[3] = seq & 0xff;
      return Buffer.concat([h, body]);
    };
    const lenStr = s => { const b = Buffer.from(s, 'utf8'); return Buffer.concat([Buffer.from([b.length]), b]); };
    const scramble1 = Buffer.from('12345678');
    const scramble2 = Buffer.from('abcdefghijkl');
    const fullScramble = Buffer.concat([scramble1, scramble2]);
    const s1 = crypto.createHash('sha1').update('MySuperDbPassword123').digest();
    const s2 = crypto.createHash('sha1').update(s1).digest();
    const digest = crypto.createHash('sha1').update(Buffer.concat([fullScramble, s2])).digest();
    const expectedToken = Buffer.alloc(20);
    for (let i = 0; i < 20; i++) expectedToken[i] = s1[i] ^ digest[i];

    const server = net.createServer(sock => {
      const plugin = Buffer.from('mysql_native_password\\0');
      const ver = Buffer.from('10.11.6-MariaDB\\0');
      const caps = 0x00000200 | 0x00008000 | 0x00080000;
      const greet = Buffer.concat([
        Buffer.from([10]), ver, Buffer.from([1, 0, 0, 0]), scramble1, Buffer.from([0]),
        Buffer.from([caps & 0xff, (caps >> 8) & 0xff, 33, 2, 0, (caps >> 16) & 0xff, (caps >> 24) & 0xff, 21]),
        Buffer.alloc(10, 0), scramble2, Buffer.from([0]), plugin,
      ]);
      sock.write(pkt(0, greet));
      let inBuf = Buffer.alloc(0);
      let authed = false;
      sock.on('data', chunk => {
        inBuf = Buffer.concat([inBuf, chunk]);
        while (inBuf.length >= 4) {
          const l = inBuf.readUIntLE(0, 3);
          if (inBuf.length < 4 + l) break;
          const seq = inBuf[3];
          const body = inBuf.subarray(4, 4 + l);
          inBuf = inBuf.subarray(4 + l);
          if (!authed) {
            let off = 32;
            const nul = body.indexOf(0x00, off);
            off = nul + 1;
            const authLen = body[off++];
            const tok = body.subarray(off, off + authLen);
            if (tok.length === 0 || !tok.equals(expectedToken)) {
              const msg = Buffer.from('#28000Access denied for user (using password: ' + (tok.length ? 'YES' : 'NO') + ')');
              sock.write(pkt(seq + 1, Buffer.concat([Buffer.from([0xff, 0x15, 0x04]), msg])));
              return;
            }
            authed = true;
            sock.write(pkt(seq + 1, Buffer.from([0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00])));
          } else if (body[0] === 0x03) {
            const sql = body.subarray(1).toString('utf8');
            if (/SELECT VERSION\\(\\)/i.test(sql)) {
              const colDef = Buffer.concat([
                lenStr('def'), lenStr(''), lenStr(''), lenStr(''), lenStr('version'), lenStr('version'),
                Buffer.from([0x0c, 0x2d, 0x00, 0x40, 0x00, 0x00, 0x00, 0xfd, 0x00, 0x00, 0x00, 0x00, 0x00]),
              ]);
              const eof = Buffer.from([0xfe, 0x00, 0x00, 0x02, 0x00]);
              sock.write(pkt(1, Buffer.from([1])));
              sock.write(pkt(2, colDef));
              sock.write(pkt(3, eof));
              sock.write(pkt(4, lenStr('10.11.6-MariaDB')));
              sock.write(pkt(5, eof));
            } else {
              sock.write(pkt(1, Buffer.from([0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00])));
            }
          }
        }
      });
    });
    server.listen(0, '127.0.0.1', () => {
      process.stdout.write(String(server.address().port) + '\\n');
    });
  `;
  const child = spawn(process.execPath, ['-e', serverScript], { stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    const port = await new Promise((resolve, reject) => {
      let buf = '';
      child.stdout.on('data', d => {
        buf += d.toString('utf8');
        const m = /^(\d+)/.exec(buf.trim());
        if (m) resolve(Number(m[1]));
      });
      child.once('error', reject);
      child.once('exit', code => reject(new Error(`Mock MySQL server exited early (${code})`)));
    });
    const cfg = loadConfig({
      NODE_ENV: 'test',
      DB_TYPE: 'mysql',
      DB_HOST: '127.0.0.1',
      DB_PORT: String(port),
      DB_NAME: 'cfg_only_auth_check',
      DB_USER: 'root',
      DB_PASSWORD: 'MySuperDbPassword123',
      APP_URL: 'https://pm.test.local',
    });
    assert.equal(Object.keys(cfg.mysqlConfig).includes('password'), false, 'password must stay non-enumerable on cfg.mysqlConfig');
    assert.equal(JSON.stringify(cfg.mysqlConfig).includes('MySuperDbPassword123'), false, 'JSON.stringify must never serialize password');
    assert.equal(cfg.mysqlConfig.password, 'MySuperDbPassword123');

    const mdb = new MysqlDatabase(cfg.mysqlConfig, { queryTimeoutMs: 120000 });
    try {
      assert.equal(mdb.defaultTimeoutMs, 120000);
      assert.equal(mdb.serverVersion, '10.11.6-MariaDB');
    } finally {
      mdb.close();
    }
  } finally {
    child.kill('SIGTERM');
  }
});

test('SQLite backup accepts admin_preconfigured & expanded integration statuses while keeping CHECK constraints, and retained legacy recovery preserves releases', async () => {
  const fx = mkFixture();
  try {
    const users = seedUsers(fx.db);
    upsertIntegration(fx.db, fx.cfg, {
      userId: users.sa.id,
      provider: 'nextcloud',
      baseUrl: 'https://cloud.bebest.am',
      authType: 'admin_preconfigured',
      accountId: 'boss',
      loginName: 'boss',
      accessSecret: 'PreconfiguredNextcloudSecret!99',
      status: 'disconnected',
    });
    upsertIntegration(fx.db, fx.cfg, {
      userId: users.admin.id,
      provider: 'google_drive',
      authType: 'oauth2',
      accountId: 'g-admin',
      accessSecret: 'GoogleOAuthAccess',
      refreshSecret: 'GoogleOAuthRefresh',
      status: 'unknown',
    });

    const sqOut = path.join(fx.dir, 'admin-preconf-snap.db');
    const runMapped = (sql, params = []) => {
      if (sql.includes('information_schema.tables')) {
        return fx.db.all("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?", params[0]);
      }
      if (sql.includes('information_schema.columns')) {
        return fx.db.all(`PRAGMA table_info("${String(params[0]).replace(/"/g, '')}")`);
      }
      return fx.db.all(sql.replace(/`/g, '"'), ...params);
    };
    const mockMysql = {
      engine: 'mysql',
      tx: fn => fx.db.tx(fn),
      get: (sql, ...p) => runMapped(sql, p)[0],
      all: (sql, ...p) => runMapped(sql, p),
      raw: { query: (sql, clean = []) => runMapped(sql, clean) },
    };

    const res = exportMysqlToSqliteSnapshot(mockMysql, sqOut);
    assert.equal(res.tableCounts.user_integrations, 2);

    const { DatabaseSync } = await import('node:sqlite');
    const checkSq = new DatabaseSync(sqOut);
    try {
      const ncRow = checkSq.prepare("SELECT auth_type, status, access_secret_enc FROM user_integrations WHERE provider = 'nextcloud'").get();
      assert.equal(ncRow?.auth_type, 'admin_preconfigured');
      assert.equal(ncRow?.status, 'disconnected');
      assert.ok(ncRow?.access_secret_enc);

      // Invalid auth_type / status must still be rejected by CHECK constraint
      assert.throws(() => {
        checkSq.prepare(
          "INSERT INTO user_integrations (user_id, provider, auth_type, status) VALUES (?, 'nextcloud', 'invalid_auth', 'connected')"
        ).run(users.admin.id);
      }, /CHECK constraint failed/);
      assert.throws(() => {
        checkSq.prepare(
          "INSERT INTO user_integrations (user_id, provider, auth_type, status) VALUES (?, 'google_drive', 'oauth2', 'bogus_status')"
        ).run(users.sa.id);
      }, /CHECK constraint failed/);
    } finally {
      checkSq.close();
    }

    // Retained legacy release verification: accepts v1.8.3-style retained bundle with robots.txt/security.txt via local receipt,
    // still rejects them on requireCurrentManifest=true, and reports exact tampered path without deleting the release dir.
    const retCtx = {
      root: fx.dir,
      shared: path.join(fx.dir, 'shared-ret'),
      releases: path.join(fx.dir, 'releases-ret'),
    };
    const relId = '11111111-1111-4111-8111-111111111111';
    const relDir = path.join(retCtx.releases, relId);
    const verifiedDir = path.join(retCtx.shared, 'verified');
    fs.mkdirSync(verifiedDir, { recursive: true });
    const reqList = [
      'app.js', 'server.mjs', 'package.json', 'package-lock.json', 'version.json',
      'public/index.html', 'public/app.js', 'public/app.css', 'public/logo.svg',
      'scripts/build.mjs', 'scripts/migrate.mjs', 'scripts/backup.mjs', 'scripts/verify-backup.mjs',
      'lib/schema.mjs', 'lib/operations.mjs', 'src/app.mjs', 'src/config.mjs', 'src/db.mjs', 'src/migrate.mjs', 'src/routes.mjs',
      'public/robots.txt', 'public/.well-known/security.txt',
    ];
    const fileMap = {};
    for (const f of reqList) {
      let body = `// ${f}\n`;
      if (f === 'version.json') body = JSON.stringify({ version: '1.8.3', api: 1, schema: { min: 11, target: 18, max: 18 } });
      if (f === 'package.json') body = JSON.stringify({ name: 'smarttech-pm', version: '1.8.3', engines: { node: '>=22.0.0' }, dependencies: {} });
      if (f === 'package-lock.json') body = JSON.stringify({ name: 'smarttech-pm', version: '1.8.3', lockfileVersion: 3, packages: { '': { version: '1.8.3', dependencies: {} } } });
      const buf = Buffer.from(body, 'utf8');
      fileMap[f] = buf.toString('base64');
      for (const dest of [path.join(relDir, f), ...(f.startsWith('public/') ? [path.join(relDir, 'dist', f)] : [])]) {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, buf);
      }
    }
    const bytes = Buffer.from(JSON.stringify({ format: 1, files: fileMap }));
    const digest = 'sha256:' + crypto.createHash('sha256').update(bytes).digest('hex');
    fs.writeFileSync(path.join(verifiedDir, `${relId}.json`), bytes);

    const currentPacked = JSON.parse(pack(process.cwd()).toString('utf8'));
    currentPacked.files['public/robots.txt'] = Buffer.from('User-agent: *\nDisallow: /\n').toString('base64');
    const badCurrentBytes = Buffer.from(JSON.stringify(currentPacked));
    const badCurrentDigest = 'sha256:' + crypto.createHash('sha256').update(badCurrentBytes).digest('hex');
    assert.throws(() => inspect(badCurrentBytes, { version: '1.10.7', digest: badCurrentDigest }, { requireCurrentManifest: true }), /Invalid release file/);

    const opsDb = openOperations(retCtx.shared);
    try {
      const meta = await verifyInstalled(retCtx, relId, {
        byVersion: async () => ({ version: '1.8.3', digest }),
        download: async () => { throw new Error('Should use local verified receipt without network call'); },
      }, opsDb, false);
      assert.equal(meta.version, '1.8.3');

      fs.writeFileSync(path.join(relDir, 'server.mjs'), 'tampered');
      await assert.rejects(
        () => verifyInstalled(retCtx, relId, { byVersion: async () => ({ version: '1.8.3', digest }), download: async () => bytes }, opsDb, false),
        /Release contains unexpected or modified files \(server\.mjs\)/
      );
      assert.equal(fs.existsSync(relDir), true, 'Retained release directory must never be deleted during failed verification');
    } finally {
      opsDb.close();
    }
  } finally {
    fx.cleanup();
  }
});

test('UI stability guards prevent periodic full-page wipes on #users and #system and include all scripts in buildHash', () => {
  const appJs = fs.readFileSync(path.join(process.cwd(), 'public', 'js', 'core', 'app.js'), 'utf8');
  const sysAdminJs = fs.readFileSync(path.join(process.cwd(), 'public', 'js', 'admin', 'system-admin.js'), 'utf8');
  const empMonJs = fs.readFileSync(path.join(process.cwd(), 'public', 'js', 'admin', 'employee-monitoring.js'), 'utf8');
  const httpMjs = fs.readFileSync(path.join(process.cwd(), 'src', 'core', 'http.mjs'), 'utf8');

  assert.equal(
    /if\s*\(\s*view\s*===\s*['"]system['"]/.test(appJs),
    false,
    'Obsolete 5-second unconditional renderSystem interval must not exist in app.js'
  );
  assert.match(appJs, /function hasBlockingUiInteraction\(\)/);
  assert.match(appJs, /document\.querySelector\('dialog\[open\]'\)/);
  assert.match(appJs, /\$\('#empActionMenu'\)/);
  assert.match(appJs, /BACKGROUND_PRESERVE_DOM_VIEWS/);
  assert.match(appJs, /window\.SmartTechSystemAdmin\?\.stopPolling\?\.\(\)/);
  assert.match(appJs, /const managing = view\.split\('\/'\)\[0\] === 'users' && canManageUsers\(\);/);
  assert.equal(
    appJs.includes('nextcloudLogin || \'\').trim().toLowerCase()'),
    false,
    'editUser must preserve Nextcloud login case'
  );

  assert.match(sysAdminJs, /function stopPolling\(\)/);
  assert.match(sysAdminJs, /stopPolling,\s*\r?\n\s*\};/);
  assert.match(sysAdminJs, /silent\s*=\s*false/);
  assert.match(sysAdminJs, /if\s*\(\s*!silent\s*\)/);
  assert.match(sysAdminJs, /id="sysUpdateBanner"/);
  assert.match(sysAdminJs, /id="sysUpdateProgressWrap"/);
  assert.match(sysAdminJs, /id="sysUpdateHistoryHost"/);
  assert.match(sysAdminJs, /document\.getElementById\('sysUpdateProgressWrap'\)/);

  assert.match(empMonJs, /let loadSeq = 0;/);
  assert.match(empMonJs, /seq !== loadSeq/);

  assert.match(httpMjs, /'employee-monitoring\.js',\s*'system-admin\.js'/);
});

test('SQLite backup exports historical warning/error/info audit_logs with valid hash chain, rate_limited integrations, and reports exact table & constraint on failure', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { insertHashedAuditLog, verifyAuditLogChain } = await import('../../src/auth/audit-integrity.mjs');
  const fx = mkFixture();
  try {
    const users = seedUsers(fx.db);

    // Seed historical audit_logs rows covering all legitimate production statuses including 'warning', 'error', 'info'
    for (const [act, st] of [
      ['auth.login', 'success'],
      ['auth.login_denied', 'denied'],
      ['auth.login_failed', 'failure'],
      ['integration.test_connection', 'warning'],
      ['system.backup_note', 'error'],
      ['system.info_event', 'info'],
    ]) {
      insertHashedAuditLog(fx.db, {
        actorUserId: users.sa.id,
        actorRole: 'super_admin',
        action: act,
        targetType: 'user_integration',
        targetId: String(users.emp.id),
        status: st,
        ipAddress: '127.0.0.1',
        userAgent: 'v1.10.1-audit-test',
        details: { testStatus: st },
      });
    }
    const chainBefore = verifyAuditLogChain(fx.db);
    assert.equal(chainBefore.ok, true);
    assert.equal(chainBefore.checked, 6);

    // Seed user_integrations & integration_connection_history with expanded statuses + admin_preconfigured
    upsertIntegration(fx.db, fx.cfg, {
      userId: users.emp.id,
      provider: 'nextcloud',
      baseUrl: 'https://cloud.bebest.am',
      authType: 'admin_preconfigured',
      accountId: 'emp1',
      loginName: 'emp1',
      accountEmail: users.emp.email,
      accessSecret: 'PreconfiguredSecret!1101',
      status: 'connected',
    });
    fx.db.run(
      `INSERT INTO integration_connection_history (user_id, provider, status, sanitized_error, error_code, trigger_source)
       VALUES (?, 'nextcloud', 'rate_limited', 'HTTP 429', 'UPSTREAM_RATE_LIMIT', 'scheduled'),
              (?, 'nextcloud', 'temporarily_unavailable', 'HTTP 503', 'UPSTREAM_UNAVAILABLE', 'scheduled')`,
      users.emp.id,
      users.emp.id
    );
    // Seed a >10MB document record (valid in MySQL BIGINT, previously blocked by SQLite <= 10485760 CHECK)
    fx.db.run(
      `INSERT INTO documents (uuid, scope, owner_user_id, uploaded_by, original_name, stored_name, mime_type, size_bytes, sha256, encrypted)
       VALUES ('doc-large-1101', 'employee_self', ?, ?, 'archive.pdf', 'doc-large-1101.bin.enc', 'application/pdf', 15728640, ?, 1)`,
      users.emp.id,
      users.sa.id,
      'a'.repeat(64)
    );
    // Seed MCP/OAuth record
    fx.db.run(
      `INSERT INTO mcp_oauth_clients (client_id, client_name, redirect_uris_json, grant_types_json, scope, token_endpoint_auth_method, is_dynamic, is_verified_claude)
       VALUES ('claude-test-client', 'Claude AI', '["https://claude.ai/api/mcp/auth_callback"]', '["authorization_code","refresh_token"]', 'pm.read', 'none', 1, 1)`
    );

    // Export through exportMysqlToSqliteSnapshot via a MySQL-compatible facade over the seeded DB
    const fakeMysql = {
      engine: 'mysql',
      tx(fn) { return fn(); },
      get(sql, ...params) {
        if (/information_schema\.tables/i.test(sql)) {
          const tbl = params[0];
          return fx.db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?", tbl);
        }
        return fx.db.get(sql, ...params);
      },
      all(sql, ...params) {
        if (/information_schema\.columns/i.test(sql)) {
          const tbl = params[0];
          return fx.db.raw.prepare(`PRAGMA table_info("${tbl}")`).all().map(c => ({ name: c.name }));
        }
        return fx.db.all(sql.replace(/`/g, '"'), ...params);
      },
    };
    const outPath = path.join(fx.dir, 'exported-v1101.sqlite');
    const exp = exportMysqlToSqliteSnapshot(fakeMysql, outPath);
    assert.equal(exp.tableCounts.audit_logs, 6);
    assert.equal(exp.tableCounts.user_integrations, 1);
    assert.equal(exp.tableCounts.integration_connection_history, 2);
    assert.equal(exp.tableCounts.documents, 1);
    assert.equal(exp.tableCounts.mcp_oauth_clients, 1);

    // Verify exported SQLite preserves every audit_logs status verbatim AND passes verifyAuditLogChain()
    const exportedDb = openDatabase(outPath);
    try {
      const statuses = exportedDb.all('SELECT status FROM audit_logs ORDER BY id ASC').map(r => r.status);
      assert.deepEqual(statuses, ['success', 'denied', 'failure', 'warning', 'error', 'info']);
      const chainAfter = verifyAuditLogChain(exportedDb);
      assert.equal(chainAfter.ok, true, 'Audit log SHA-256 hash chain must remain 100% valid in exported SQLite backup');
      assert.equal(chainAfter.checked, 6);
    } finally {
      exportedDb.close();
    }

    // Verify exact table & constraint diagnostics when a genuinely invalid CHECK value is encountered
    const badMysql = {
      ...fakeMysql,
      all(sql, ...params) {
        const rows = fakeMysql.all(sql, ...params);
        if (/FROM\s+`?audit_logs`?/i.test(sql)) {
          return rows.map((r, idx) => (idx === 0 ? { ...r, status: 'bogus_invalid_status' } : r));
        }
        return rows;
      },
    };
    assert.throws(
      () => exportMysqlToSqliteSnapshot(badMysql, path.join(fx.dir, 'bad-export.sqlite')),
      err => err.phase === 'backup'
        && err.table === 'audit_logs'
        && /CHECK constraint failed/i.test(err.constraint)
        && /table "audit_logs"/i.test(err.message)
    );

    // Verify /api/admin/system/overview surfaces failingTable & failingConstraint cleanly
    const opsDb = openOperations(fx.cfg.sharedDir);
    try {
      const jid = enqueue(opsDb, 'install', String(users.sa.id));
      opsDb.prepare('UPDATE jobs SET state = ?, progress = ?, step = ?, finished = CURRENT_TIMESTAMP WHERE id = ?')
        .run('failed', 74, 'SQLite backup export failed on table "audit_logs": CHECK constraint failed: status', jid);
      saveSetting(opsDb, 'lastFailure', {
        at: '2026-12-16T12:52:46.000Z',
        version: '1.10.0',
        phase: 'backup',
        table: 'audit_logs',
        constraint: "CHECK constraint failed: status IN ('success', 'denied', 'failure')",
        reason: 'SQLite backup export failed on table "audit_logs": CHECK constraint failed: status',
      });
    } finally {
      opsDb.close();
    }
    const routes = createRoutes(fx.db, fx.cfg);
    const { result: ov } = await callRoute(routes, 'GET', '/api/admin/system/overview', { user: users.sa });
    assert.equal(ov.updates.failureDiagnostics.affectedStage, 'backup');
    assert.equal(ov.updates.failureDiagnostics.failingTable, 'audit_logs');
    assert.match(ov.updates.failureDiagnostics.failingConstraint, /CHECK constraint failed/i);
  } finally {
    fx.cleanup();
  }
});

test('Remote update check runs inline without deploymentRoot, expires stale queued jobs, ignores companion-app latest release, and serves platform installers', async () => {
  // 1. githubSource().latest() ignores companion-app releases when /releases/latest is non-PM tag
  const validPacked = pack(process.cwd());
  const validDigest = 'sha256:' + crypto.createHash('sha256').update(validPacked).digest('hex');
  const companionFallback = githubSource('RoyalArm001/smarttech-pm', '', {
    fetchImpl: async url => {
      if (url.endsWith('/releases/latest')) {
        return new Response(JSON.stringify({ tag_name: 'mail-windows', assets: [] }), { status: 200 });
      }
      if (url.includes('/releases?per_page=15')) {
        return new Response(JSON.stringify([
          { tag_name: 'mail-windows', prerelease: true, draft: false, assets: [] },
          {
            tag_name: 'v2.6',
            prerelease: false,
            draft: false,
            published_at: '2027-01-01T00:00:00Z',
            assets: [{ id: 10, state: 'uploaded', name: 'smarttech-pm.json', size: validPacked.length, digest: validDigest }],
          },
          {
            tag_name: 'v2.7',
            prerelease: false,
            draft: false,
            published_at: '2027-01-02T00:00:00Z',
            assets: [{ id: 11, state: 'uploaded', name: 'smarttech-pm.json', size: validPacked.length, digest: validDigest }],
          },
        ]), { status: 200 });
      }
      return new Response('', { status: 404 });
    },
  });
  const scanned = await companionFallback.latest();
  assert.equal(scanned.version, '2.7');
  assert.equal(scanned.asset, 11);

  // 2. Inline remote update check & stale queued job recovery + app download routes
  const fx = mkFixture();
  try {
    const users = seedUsers(fx.db);
    assert.equal(Boolean(fx.cfg.deploymentRoot), false, 'Standalone fixture has no deploymentRoot');

    let nextVer = '9.9';
    let shouldFailRemote = false;
    const routes = createRoutes(fx.db, fx.cfg, {
      githubSourceFactory: () => ({
        async latest() {
          if (shouldFailRemote) {
            throw Object.assign(new Error('GitHub returned HTTP 404'), { code: 'GITHUB_HTTP_404' });
          }
          return {
            version: nextVer,
            published: '2027-01-02T00:00:00Z',
            notes: 'Inline check release',
            asset: 99,
            digest: validDigest,
          };
        },
      }),
      appReleaseResolver: async kind => (kind === 'windows'
        ? { kind, redirectUrl: 'https://github.com/RoyalArm001/smarttech-pm/releases/download/mail-windows/BebestPM-win.msi', filename: 'BebestPM-win.msi', version: '2.7', sizeBytes: 123456, source: 'github' }
        : { kind, redirectUrl: 'https://github.com/RoyalArm001/smarttech-pm/releases/download/mail-android/MailBebest-V2.7.apk', filename: 'MailBebest-V2.7.apk', version: '2.7', sizeBytes: 65432, source: 'github' }),
    });

    // Inline check succeeds without 503 even when deploymentRoot is unset
    const { result: chk1 } = await callRoute(routes, 'POST', '/api/system/check', { user: users.sa, body: {} });
    assert.equal(chk1.ok, true);
    assert.equal(chk1.checkedInline, true);
    assert.equal(chk1.available, true);
    assert.equal(chk1.latest.version, '9.9');
    assert.equal(chk1.remoteCheckError, null);

    // Offline / 404 records sanitized remoteCheckError without losing cached offer or throwing 503
    shouldFailRemote = true;
    const { result: chkErr } = await callRoute(routes, 'POST', '/api/system/check', { user: users.sa, body: {} });
    assert.equal(chkErr.ok, false);
    assert.equal(chkErr.checkedInline, true);
    assert.match(chkErr.error, /HTTP 404/);
    const { result: sysErr } = await callRoute(routes, 'GET', '/api/system', { user: users.sa });
    assert.match(sysErr.remoteCheckError?.message || '', /HTTP 404/);

    // Fresh queued job enforces 409 BUSY, whereas stale >15m queued job expires cleanly and lets check run
    const opsDb = openOperations(fx.cfg.sharedDir);
    let freshId;
    try {
      freshId = enqueue(opsDb, 'backup', String(users.sa.id));
    } finally {
      opsDb.close();
    }
    await assert.rejects(
      () => callRoute(routes, 'POST', '/api/system/check', { user: users.sa, body: {} }),
      err => err.status === 409
    );
    const opsDb2 = openOperations(fx.cfg.sharedDir);
    try {
      opsDb2.prepare("UPDATE jobs SET created = datetime('now', '-25 minutes') WHERE id = ?").run(freshId);
    } finally {
      opsDb2.close();
    }
    shouldFailRemote = false;
    const { result: chkRecovered } = await callRoute(routes, 'POST', '/api/system/check', { user: users.sa, body: {} });
    assert.equal(chkRecovered.ok, true);
    assert.equal(chkRecovered.remoteCheckError, null);

    // Platform app downloads enforce auth and return catalog + download stream / redirect
    await assert.rejects(() => callRoute(routes, 'GET', '/api/apps/downloads', {}), err => err.status === 401);
    const { result: catalog } = await callRoute(routes, 'GET', '/api/apps/downloads', { user: users.emp });
    assert.deepEqual(catalog.modules, ['Bebest PM', 'Mail Bebest']);
    assert.equal(catalog.windows.filename, 'BebestPM-win.msi');
    assert.equal(catalog.mac.downloadUrl, '/api/apps/mac/download');
    assert.equal(catalog.linux.downloadUrl, '/api/apps/linux/download');
    assert.equal(catalog.android.filename, 'BebestPM.apk');
    assert.equal(catalog.windows.available, true);
    assert.equal(catalog.windows.downloadUrl, '/api/apps/windows/download');
    assert.equal(catalog.windows.installLocation, 'Program Files');
    assert.equal(catalog.android.available, true);
    assert.equal(catalog.android.downloadUrl, '/api/apps/android/download');
    assert.equal(catalog.pwa.mailUrl, '/mail');
  } finally {
    fx.cleanup();
  }
});

test('remembered device survives four days, other logins and isolated logout without bypassing revocation', async () => {
  const fx = mkFixture();
  const { db, cfg } = fx;
  try {
    const { emp } = seedUsers(db);
    const credentials = { email: emp.email, password: emp.password, ip: '127.0.0.1' };
    const login = async (clientType, staySignedIn) =>
      (await loginWithPassword(db, cfg, { ...credentials, clientType, staySignedIn })).issued;
    const auth = sid => authenticateRequest(db, cfg, { headers: { cookie: 'sid=' + sid }, url: '/api/state' });
    const a = await login('web', true);
    const b = await login('web', true);
    const short = await login('web', false);
    const mobile = await login('mobile', true);
    assert.notEqual(a.sessionId, b.sessionId);
    assert.equal(auth('r1.' + short.rawSessionSecret), null);
    const restricted = issueDirectWebSession(db, cfg, { user: emp, restricted: true }).issued;
    assert.equal(restricted.refreshToken, null);
    const elapsed = 4 * 86400000;
    db.run('UPDATE sessions SET created_at=created_at-?, last_used_at=last_used_at-?, expires_at=expires_at-?, refresh_expires_at=refresh_expires_at-? WHERE user_id=?',
      elapsed, elapsed, elapsed, elapsed, emp.id);
    assert.equal(auth(short.rawSessionSecret), null);
    assert.equal(auth(restricted.rawSessionSecret), null);
    assert.equal(auth(a.rawSessionSecret)?.sessionId, a.sessionId);
    assert.equal(auth(b.rawSessionSecret)?.sessionId, b.sessionId);
    const renewed = rotateRefreshToken(db, cfg, mobile.refreshToken);
    assert.ok(renewed.refreshToken);
    db.run("UPDATE sessions SET revoked_at=?, revoked_reason='logout' WHERE id=?", Date.now(), b.sessionId);
    assert.equal(auth(b.rawSessionSecret), null);
    assert.equal(auth(a.rawSessionSecret)?.sessionId, a.sessionId);
    db.run('UPDATE sessions SET refresh_expires_at=? WHERE id=?', Date.now()-1, a.sessionId);
    assert.equal(auth(a.rawSessionSecret), null);
    assert.ok(rotateRefreshToken(db, cfg, renewed.refreshToken).accessToken);
  } finally { fx.cleanup(); }
});
