import './isolated-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../src/db.mjs';
import { initSqliteBackupSchema } from '../src/sqlite-backup.mjs';
import { loadConfig } from '../src/config.mjs';
import { hashPasswordSync } from '../src/crypto.mjs';
import { createEncryptedBackup } from '../src/backup.mjs';
import { createRoutes } from '../src/routes.mjs';
import { registerSystemAdminRoutes } from '../src/system-admin-routes.mjs';
import { HttpError } from '../src/validation.mjs';
import { openOperations, enqueue, save as saveSetting } from '../lib/operations.mjs';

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
      readAppVersionInfo: () => ({ version: '1.8.5', schema: { target: 18 } }),
      setupStatusPayload: () => ({ setupLocked: true, database: { connected: true, schemaVersion: 18 } }),
      buildBackupGroups: () => ({ history: [], files: [], featuredWeekly: [], historyFiles: [], lastSuccessfulAt: null, weeklySchedule: {} }),
      loadOpsModule: async () => await import('../lib/operations.mjs'),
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
