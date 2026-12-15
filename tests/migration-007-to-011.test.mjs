import './isolated-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createEncryptedBackup, restoreEncryptedBackup } from '../src/backup.mjs';
import { loadConfig, MIGRATIONS_DIR } from '../src/config.mjs';
import { openDatabase } from '../src/db.mjs';
import { getMigrationFiles, runMigrations } from '../src/migrate.mjs';

function makeTestEnv(dir) {
  return {
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    PORT: '0',
    SMARTTECH_DATA_DIR: dir,
    DB_TYPE: 'mysql',
    DB_HOST: '127.0.0.1',
    DB_PORT: '3307',
    DB_NAME: 'cfg_only_placeholder',
    DB_USER: 'root',
    DB_PASSWORD: 'cfg-password',
    BACKUPS_DIR: path.join(dir, 'backups'),
    UPLOADS_DIR: path.join(dir, 'uploads'),
    LOGS_DIR: path.join(dir, 'logs'),
    DATA_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    AUTH_TOKEN_SECRET: crypto.randomBytes(32).toString('hex'),
    BACKUP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    ADMIN_EMAIL: 'sa@example.invalid',
    ADMIN_PASSWORD: 'StrongPassword!2026',
  };
}

function tableCounts(db) {
  const names = db.all("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").map(r => r.name);
  const out = {};
  for (const name of names) {
    if (name.startsWith('sqlite_')) continue;
    out[name] = db.get(`SELECT COUNT(*) AS n FROM "${name}"`).n;
  }
  return out;
}

function buildSyntheticV7Db(targetPath) {
  const db = new DatabaseSync(targetPath);
  try {
    const files = getMigrationFiles(MIGRATIONS_DIR).filter(f => Number(f.version) <= 7);
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        checksum TEXT NOT NULL,
        applied_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
    for (const mf of files) {
      const disablesFk = mf.sql.includes('foreign_keys=OFF');
      if (disablesFk) db.exec('PRAGMA foreign_keys = OFF;');
      db.exec('BEGIN IMMEDIATE');
      db.exec(mf.sql);
      db.prepare('INSERT INTO schema_migrations (version, name, checksum) VALUES (?, ?, ?)').run(mf.version, mf.name, mf.checksum);
      db.exec(`PRAGMA user_version = ${Number(mf.version)}`);
      db.exec('COMMIT');
      if (disablesFk) db.exec('PRAGMA foreign_keys = ON;');
    }
    db.prepare("INSERT INTO users (name, title, email, password_hash, access) VALUES ('Lead', 'CTO', 'lead@test.local', 'scrypt2$0011223344556677$8899aabbccddeeff', 'super_admin')").run();
    db.prepare("INSERT INTO users (name, title, email, password_hash, access) VALUES ('Dev', 'Eng', 'dev@test.local', 'scrypt2$0011223344556677$8899aabbccddeeff', 'employee')").run();
    db.prepare("INSERT INTO projects (name, client, owner_id) VALUES ('Legacy Project', 'ACME', 1)").run();
    db.prepare("INSERT INTO tasks (project_id, title, status, assignee_id, created_by) VALUES (1, 'Legacy Task', 'progress', 2, 1)").run();
    db.prepare("INSERT INTO comments (task_id, user_id, body) VALUES (1, 2, 'Historical comment stays intact')").run();
    db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;');
  } finally {
    db.close();
  }
}

async function safeRmDir(p) {
  for (let i = 0; i < 15; i++) {
    try {
      fs.rmSync(p, { recursive: true, force: true });
      return;
    } catch (err) {
      if ((err.code === 'EPERM' || err.code === 'EBUSY') && i < 14) {
        await new Promise(r => setTimeout(r, 40));
        continue;
      }
      throw err;
    }
  }
}

async function verifyUpgradeAndRollback(sourceDbPath, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-mig711-'));
  try {
    const env = makeTestEnv(dir);
    const cfg = loadConfig(env);
    const sqlitePath = path.join(dir, 'smarttech.db');

    //Snapshot source safely via read-only VACUUM INTO so WAL rows are captured without modifying source files
    const srcRo = new DatabaseSync(sourceDbPath, { readOnly: true });
    try {
      srcRo.prepare('VACUUM INTO ?').run(sqlitePath);
    } finally {
      srcRo.close();
    }

    const beforeDb = openDatabase(sqlitePath);
    let baselineCounts;
    let beforeVersion;
    try {
      beforeVersion = beforeDb.get('PRAGMA user_version').user_version;
      assert.equal(beforeVersion, 7, `${label}: expected source schema version 7`);
      baselineCounts = tableCounts(beforeDb);

      // Run incremental migration from 007 -> latest (includes mandatory pre-migration encrypted backup)
      const migRes = runMigrations(beforeDb, cfg);
      assert.equal(migRes.appliedCount, 10, `${label}: should apply 008, 009, 010, 011, 013, 014, 015, 016, 017, 018`);
      assert.equal(migRes.currentVersion, '018');
      assert.equal(beforeDb.get('PRAGMA user_version').user_version, 18);
      assert.equal(beforeDb.get('PRAGMA integrity_check').integrity_check, 'ok');
      assert.equal(beforeDb.get('PRAGMA foreign_key_check'), undefined);

      // All original workspace/control data rows are 100% preserved (metadata tables advance by design)
      const afterCounts = tableCounts(beforeDb);
      for (const [tbl, cnt] of Object.entries(baselineCounts)) {
        if (tbl === 'schema_migrations') assert.equal(afterCounts[tbl], cnt + 10, `${label}: 10 migrations recorded`);
        else if (tbl === 'backup_history' || tbl === 'audit_logs') assert.ok(afterCounts[tbl] >= cnt, `${label}: ${tbl} preserved`);
        else assert.equal(afterCounts[tbl], cnt, `${label}: preserved row count for table ${tbl}`);
      }
      assert.ok(afterCounts.user_integrations === 0);
      assert.ok(afterCounts.integration_oauth_states === 0);
      assert.ok(afterCounts.notifications === 0);
      assert.ok(afterCounts.user_preferences === 0);
      assert.ok(afterCounts.task_checklist_items === 0);
    } finally {
      beforeDb.close();
    }

    // Verify encrypted pre-migration backup exists and restores cleanly back to schema 7 (rollback test)
    const backups = fs.readdirSync(cfg.backupsDir).filter(f => f.endsWith('.db.gz.enc'));
    assert.ok(backups.length >= 1, `${label}: pre_migrate encrypted backup must exist`);
    const backupFile = path.join(cfg.backupsDir, backups[0]);

    // Simulate an extra backup right before rollback, add an integration row on v11, then roll back to pre-migration v7
    const postDb = openDatabase(sqlitePath);
    try {
      const firstUser = postDb.get('SELECT id FROM users ORDER BY id LIMIT 1');
      if (firstUser) {
        postDb.run(
          "INSERT INTO user_integrations (user_id, provider, base_url, auth_type, status) VALUES (?, 'nextcloud', 'https://cloud.example.com', 'login_flow_v2', 'connected')",
          firstUser.id
        );
      }
      const postBk = createEncryptedBackup(postDb, cfg, { kind: 'manual', verifyAfter: true });
      assert.equal(postBk.verified, true);
    } finally {
      postDb.close();
    }

    const rolledBack = restoreEncryptedBackup(backupFile, cfg, {
      legacySqliteTarget: sqlitePath,
      confirm: true,
      preserveNewerEmployees: true,
      forceOverwrite: true,
    });
    assert.equal(rolledBack.ok, true);

    const verifyRb = openDatabase(sqlitePath);
    try {
      assert.equal(verifyRb.get('PRAGMA user_version').user_version, 7, `${label}: rollback restores schema 7`);
      assert.equal(verifyRb.get('PRAGMA integrity_check').integrity_check, 'ok');
      assert.equal(verifyRb.get('PRAGMA foreign_key_check'), undefined);
      const rbCounts = tableCounts(verifyRb);
      assert.deepEqual(rbCounts, baselineCounts, `${label}: rollback preserves every pre-upgrade table and row`);
    } finally {
      verifyRb.close();
    }
  } finally {
    await safeRmDir(dir);
  }
}

test('SQLite schema migration from 7 to 11 and encrypted rollback on isolated copies', async () => {
  const synthDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-synth7-'));
  try {
    const synthPath = path.join(synthDir, 'synth-v7.db');
    buildSyntheticV7Db(synthPath);
    await verifyUpgradeAndRollback(synthPath, 'synthetic-v7');
  } finally {
    await safeRmDir(synthDir);
  }

  // Also test on an isolated read-only snapshot of local data/smarttech.db when present at v7 (never mutating data/smarttech.db)
  const localDbPath = path.resolve('data/smarttech.db');
  if (fs.existsSync(localDbPath)) {
    const probe = new DatabaseSync(localDbPath, { readOnly: true });
    let ver = 0;
    try {
      ver = probe.prepare('PRAGMA user_version').get().user_version;
    } finally {
      probe.close();
    }
    if (ver === 7) {
      const hashBefore = crypto.createHash('sha256').update(fs.readFileSync(localDbPath)).digest('hex');
      await verifyUpgradeAndRollback(localDbPath, 'isolated-local-v7-copy');
      const hashAfter = crypto.createHash('sha256').update(fs.readFileSync(localDbPath)).digest('hex');
      assert.equal(hashAfter, hashBefore, 'original data/smarttech.db must stay completely unmodified');
    }
  }
});
