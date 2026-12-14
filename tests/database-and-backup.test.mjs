import './isolated-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createTestMysqlDb, openTestMysqlDb } from './helpers.mjs';
import { execFileSync } from 'node:child_process';
import { APP_ROOT, loadConfig } from '../src/config.mjs';
import { openDatabase, utcShiftSql } from '../src/db.mjs';
import { runMigrations } from '../src/migrate.mjs';
import { applyRetentionPolicy, createEncryptedBackup, ensureWeeklyBackup, restoreEncryptedBackup, verifyEncryptedBackup } from '../src/backup.mjs';

function mkTempDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `smarttech-${name}-`));
}

function testEnv(dir, extra = {}) {
  return {
    ...process.env,
    NODE_ENV: 'test',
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
    ...extra,
  };
}

test('Production config enforces external storage and explicit encryption keys', () => {
  assert.throws(() => {
    loadConfig({
      NODE_ENV: 'production',
      DATA_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
      AUTH_TOKEN_SECRET: crypto.randomBytes(32).toString('hex'),
      BACKUP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    });
  }, /OUTSIDE the application code directory/);

  const ext = mkTempDir('prod-cfg');
  try {
    assert.throws(() => {
      loadConfig({ NODE_ENV: 'production', SMARTTECH_DATA_DIR: ext });
    }, /DATA_ENCRYPTION_KEY is required/);

    const valid = loadConfig({
      NODE_ENV: 'production',
      SMARTTECH_DATA_DIR: ext,
      DB_TYPE: 'mysql',
      DB_HOST: '127.0.0.1',
      DB_PORT: '3306',
      DB_NAME: 'smarttech_prod',
      DB_USER: 'prod_user',
      DB_PASSWORD: 'StrongDbPassword#2026',
      DATA_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
      AUTH_TOKEN_SECRET: crypto.randomBytes(32).toString('hex'),
      BACKUP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    });
    assert.equal(valid.isProduction, true);
    assert.equal(valid.dbType, 'mysql');
    assert.equal(valid.cookieSecure, true);
    assert.ok(!valid.backupsDir.startsWith(APP_ROOT));
  } finally {
    fs.rmSync(ext, { recursive: true, force: true });
  }
});

test('Migration upgrades legacy v1.0.0 database safely without data loss and enforces constraints', () => {
  const dir = mkTempDir('mig-legacy');
  try {
    const env = testEnv(dir);
    const cfg = loadConfig(env);
    const sqlitePath = path.join(dir, 'db', 'smarttech.db');
    fs.mkdirSync(path.dirname(sqlitePath), { recursive: true });

    // Create authentic v1.0.0 SQLite database
    const legacy = new DatabaseSync(sqlitePath);
    legacy.exec(`
      CREATE TABLE users (
        id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, title TEXT NOT NULL DEFAULT '',
        email TEXT NOT NULL UNIQUE COLLATE NOCASE, password_hash TEXT NOT NULL,
        access TEXT NOT NULL DEFAULT 'member', active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL);
      CREATE TABLE projects (
        id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, client TEXT NOT NULL DEFAULT '',
        description TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'planning',
        priority TEXT NOT NULL DEFAULT 'medium', start_date TEXT, deadline TEXT,
        owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL, budget REAL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'todo',
        priority TEXT NOT NULL DEFAULT 'medium', assignee_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        due_date TEXT, estimate REAL, created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE comments (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, user_id INTEGER REFERENCES users(id) ON DELETE SET NULL, body TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')));
      CREATE TABLE task_members (task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, role TEXT NOT NULL CHECK (role IN ('coassignee', 'watcher')), PRIMARY KEY (task_id, user_id, role));
    `);
    const salt = crypto.randomBytes(16);
    const scryptHash = `scrypt$${salt.toString('hex')}$${crypto.scryptSync('LegacyPass123!', salt, 64).toString('hex')}`;
    legacy.prepare('INSERT INTO users (name, email, password_hash, access) VALUES (?, ?, ?, ?)').run('Admin One', 'admin@legacy.local', scryptHash, 'admin');
    legacy.prepare('INSERT INTO users (name, email, password_hash, access) VALUES (?, ?, ?, ?)').run('Member Two', 'emp@legacy.local', scryptHash, 'member');
    legacy.prepare('INSERT INTO projects (name, client, owner_id, budget) VALUES (?, ?, ?, ?)').run('Legacy Proj', 'ACME', 1, 5000);
    legacy.prepare('INSERT INTO tasks (project_id, title, assignee_id, created_by) VALUES (?, ?, ?, ?)').run(1, 'Legacy Task', 2, 1);
    legacy.close();

    const db = openDatabase(sqlitePath);
    try {
      const res = runMigrations(db, cfg);
      assert.equal(res.appliedCount, 15);
      assert.equal(res.currentVersion, '016');

      const u1 = db.get('SELECT access FROM users WHERE id = 1');
      const u2 = db.get('SELECT access FROM users WHERE id = 2');
      assert.equal(u1.access, 'super_admin');
      assert.equal(u2.access, 'employee');
      assert.equal(db.get('SELECT name FROM projects WHERE id = 1').name, 'Legacy Proj');
      assert.equal(db.get('SELECT title FROM tasks WHERE id = 1').title, 'Legacy Task');

      // Pre-migration backup must exist
      const backups = fs.readdirSync(cfg.backupsDir).filter(f => f.endsWith('.db.gz.enc'));
      assert.ok(backups.length >= 1, 'Expected pre-migration encrypted backup');

      // Constraints verification: invalid role, negative budget, duplicate project, dual task_member, audit immutability
      assert.throws(() => db.run("INSERT INTO users (name, email, password_hash, access) VALUES ('Bad', 'bad@x.am', '12345678901234567890', 'root')"));
      assert.throws(() => db.run("INSERT INTO projects (name, client, budget) VALUES ('Neg', 'C', -10)"));
      assert.throws(() => db.run("INSERT INTO projects (name, client) VALUES ('legacy proj', 'acme')"));
      assert.throws(() => db.run("INSERT INTO task_members (task_id, user_id, role) VALUES (1, 2, 'coassignee')"));
      assert.throws(() => db.run("INSERT INTO comments (task_id, user_id, body) VALUES (1, 1, '   ')"));

      db.appendAuditLog({ actorUserId: 1, action: 'test.event', status: 'success' });
      assert.throws(() => db.run("UPDATE audit_logs SET action = 'tampered' WHERE id = 1"), /append-only/);
      assert.throws(() => db.run('DELETE FROM audit_logs WHERE id = 1'), /cannot be deleted/);
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('MySQL encrypted SQLite backup, tamper detection, weekly 28d/4-keep & pre-update retention, safe restore & rollback preservation', () => {
  const dir = mkTempDir('bk-test');
  const { db, mysql, cleanup } = openTestMysqlDb({ prefix: 'bk' });
  try {
    const env = testEnv(dir, mysql.env);
    const cfg = loadConfig(env);

    db.run(
      "INSERT INTO users (name, email, password_hash, access) VALUES ('Super', 'sa@st.am', '123456789012345678901234', 'super_admin')"
    );
    db.run("INSERT INTO projects (name, client, owner_id) VALUES ('P1', 'C1', 1)");

    const bk = createEncryptedBackup(db, cfg, { kind: 'pre_update', verifyAfter: true });
    assert.equal(bk.verified, true);
    assert.equal(bk.format, 'sqlite_enc_v1');
    const rawBundle = fs.readFileSync(bk.filePath);
    assert.equal(rawBundle.includes('SQLite format 3'), false, 'Backup on disk must be encrypted, not plaintext SQLite');
    assert.equal(rawBundle.includes('sa@st.am'), false, 'Backup must not leak plaintext emails');

    const vOk = verifyEncryptedBackup(bk.filePath, cfg, db);
    assert.equal(vOk.ok, true);
    assert.equal(vOk.counts.users, 1);

    // Tamper test on copy
    const tamperedPath = bk.filePath.replace('.db.gz.enc', '-tampered.db.gz.enc');
    const badBytes = Buffer.from(rawBundle);
    badBytes[badBytes.length - 5] ^= 0xff;
    fs.writeFileSync(tamperedPath, badBytes);
    const vBad = verifyEncryptedBackup(tamperedPath, cfg);
    assert.equal(vBad.ok, false);
    fs.rmSync(tamperedPath, { force: true });

    // Weekly backup (7-day cadence) + 28d / keep latest 4 retention without deleting if replacement not verified
    const w1 = ensureWeeklyBackup(db, cfg);
    assert.equal(w1.created, true);
    assert.equal(w1.backup.verified, true);
    const w2 = ensureWeeklyBackup(db, cfg);
    assert.equal(w2.created, false, 'Weekly backup within 7 days must not duplicate');

    // Backdate w1 & verify expired backup is NOT deleted unless replacementVerified is true
    const oldIso = new Date(Date.now() - 35 * 86400_000).toISOString();
    const oldMeta = JSON.parse(fs.readFileSync(w1.backup.metaPath, 'utf8'));
    oldMeta.createdAt = oldIso;
    fs.writeFileSync(w1.backup.metaPath, JSON.stringify(oldMeta, null, 2));
    const deniedPrune = applyRetentionPolicy(cfg, 'weekly', { db, replacementVerified: false });
    assert.equal(deniedPrune.deleted.length, 0, 'Never delete expired backup before replacement is created and verified');
    assert.ok(fs.existsSync(w1.backup.filePath));

    // Create 3 newer verified weekly backups (total 4 including w1): minKeep=4 preserves all 4
    const newerWeekly = [];
    for (let i = 0; i < 3; i++) {
      const wn = createEncryptedBackup(db, cfg, { kind: 'weekly', verifyAfter: true });
      assert.equal(wn.verified, true);
      newerWeekly.push(wn);
    }
    assert.ok(fs.existsSync(w1.backup.filePath), 'Keep at least 4 latest weekly backups even if oldest is >28d');

    // Create 4th newer verified weekly backup -> now 4 fresh verified weekly backups exist, so expired w1 (>28d) is pruned!
    const w5 = createEncryptedBackup(db, cfg, { kind: 'weekly', verifyAfter: true });
    assert.equal(w5.verified, true);
    newerWeekly.push(w5);
    assert.equal(fs.existsSync(w1.backup.filePath), false, 'Expired >28d backup must be pruned once 4 verified replacements exist');
    for (const kept of newerWeekly) {
      assert.ok(fs.existsSync(kept.filePath), 'Latest 4 weekly backups must remain preserved');
    }
    // Pre-update backup before any newer completed update stays retained!
    assert.ok(fs.existsSync(bk.filePath), 'pre_update backup stays retained until at least next completed update');

    // Create a newer employee after backup, then verify restore protects newer employee unless forced
    db.run(
      "INSERT INTO users (name, email, password_hash, access) VALUES ('New Hire', 'newhire@st.am', '123456789012345678901234', 'employee')"
    );

    assert.throws(
      () => restoreEncryptedBackup(bk.filePath, cfg, { liveDb: db, confirm: false }),
      /подтверждения/
    );
    assert.throws(
      () => restoreEncryptedBackup(bk.filePath, cfg, { liveDb: db, confirm: true, preserveNewerEmployees: true, forceOverwrite: false }),
      /более новые/
    );

    // Verify pre-update / post-update / rollback-guard CLI scripts
    execFileSync(process.execPath, ['scripts/pre-update-check.mjs', '--authorized-by=sa@st.am', '--to-version=1.6.1'], {
      cwd: APP_ROOT,
      env,
      stdio: 'pipe',
    });
    // Concurrent update lock must reject a second pre-update-check
    assert.throws(() => {
      execFileSync(process.execPath, ['scripts/pre-update-check.mjs', '--authorized-by=sa@st.am', '--to-version=1.6.2'], {
        cwd: APP_ROOT,
        env,
        stdio: 'pipe',
      });
    });

    const rbOut = execFileSync(process.execPath, ['scripts/rollback-guard.mjs', '--reason=smoke_fail'], {
      cwd: APP_ROOT,
      env,
      encoding: 'utf8',
    });
    const rbParsed = JSON.parse(rbOut);
    assert.equal(rbParsed.dbPreserved, true);
    assert.equal(rbParsed.userCount, 2, 'Rollback must preserve newly created employee!');

    // Verify pre-update + post-update-verify full lifecycle
    execFileSync(process.execPath, ['scripts/pre-update-check.mjs', '--authorized-by=sa@st.am', '--to-version=1.6.3'], {
      cwd: APP_ROOT,
      env,
      stdio: 'pipe',
    });
    const postOut = execFileSync(process.execPath, ['scripts/post-update-verify.mjs'], {
      cwd: APP_ROOT,
      env,
      encoding: 'utf8',
    });
    const postParsed = JSON.parse(postOut);
    assert.equal(postParsed.ok, true);
    assert.equal(postParsed.integrity, 'ok');
    assert.equal(postParsed.schemaVersion, 16);

    // Forced disaster recovery test (SQLite -> MySQL) preserves pre_restore safety backup
    const forced = restoreEncryptedBackup(bk.filePath, cfg, {
      liveDb: db,
      confirm: true,
      preserveNewerEmployees: true,
      forceOverwrite: true,
    });
    assert.equal(forced.ok, true);
    assert.equal(forced.counts.users, 1);
    assert.ok(forced.safetyBackupId);
    assert.equal(db.get('SELECT COUNT(*) AS n FROM users').n, 1);

    // H05: Unverified / null-verified backup metadata must never block weekly creation or count toward minKeep
    const nullBackupsDir = path.join(dir, 'backups-null-check');
    fs.mkdirSync(nullBackupsDir, { recursive: true });
    const nullId = 'smarttech-weekly-20261201-010203';
    const nullFile = path.join(nullBackupsDir, `${nullId}.db.gz.enc`);
    fs.copyFileSync(bk.filePath, nullFile);
    fs.writeFileSync(path.join(nullBackupsDir, `${nullId}.meta.json`), JSON.stringify({
      backupId: nullId, kind: 'weekly', verified: null, createdAt: '2026-10-01T00:00:00Z',
    }));
    const oldDate = new Date('2026-10-01T00:00:00Z');
    fs.utimesSync(nullFile, oldDate, oldDate);
    const nullCfg = { ...cfg, backupsDir: nullBackupsDir };
    const createdWeekly = ensureWeeklyBackup(db, nullCfg);
    assert.equal(createdWeekly.verified, true);
    assert.ok(fs.existsSync(nullFile), 'existing unverified archive on disk must be preserved');
  } finally {
    cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
