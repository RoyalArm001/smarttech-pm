import crypto from 'node:crypto';
import http from 'node:http';
import { cleanupExpiredAuthState } from './auth.mjs';
import { loadConfig } from './config.mjs';
import { hashPasswordSync } from './crypto.mjs';
import { openDatabase } from './db.mjs';
import { DualDatabaseManager } from './dual-db.mjs';
import { createRequestHandler } from './http.mjs';
import { cleanupExpiredIntegrationStates } from './integrations-store.mjs';
import { runMigrations } from './migrate.mjs';
import { createRoutes } from './routes.mjs';
import { ensureSetupToken } from './setup.mjs';

export function bootstrapInitialData(db, cfg) {
  if (!db.get('SELECT COUNT(*) AS n FROM users').n) {
    db.tx(() => {
      if (db.get('SELECT 1 FROM users LIMIT 1')) return;
      const generated = !cfg.adminPassword;
      if (cfg.isProduction && generated) {
        if (cfg.setupMode) return;
        throw new Error('ADMIN_PASSWORD required for empty production users table');
      }
      const pw = cfg.adminPassword || `${crypto.randomBytes(10).toString('base64url')}!A9`;
      const pwHash = hashPasswordSync(pw);
      const r = db.run(
        `INSERT INTO users (name, title, email, password_hash, access, must_change_password)
         VALUES (?, ?, ?, ?, 'super_admin', ?)`,
        'Супер Администратор',
        'Руководитель системы',
        cfg.adminEmail,
        pwHash,
        generated ? 1 : 0
      );
      db.run(
        "INSERT OR IGNORE INTO employee_profiles (user_id, department, employment_status) VALUES (?, 'IT / Security', 'active')",
        Number(r.lastInsertRowid)
      );
      if (!cfg.isTest) {
        console.log('\n=== Создан Super Admin ===');
        console.log(`Email:  ${cfg.adminEmail}`);
        console.log(generated ? `Пароль: ${pw}\n(обязательная смена при первом входе; сохраните пароль безопасно)` : 'Пароль: из переменной ADMIN_PASSWORD');
        console.log('==========================\n');
      }
    });
  }

  if (!cfg.isProduction && cfg.demoMode && !db.get('SELECT COUNT(*) AS n FROM projects').n) {
    const demoPw = `${crypto.randomBytes(8).toString('base64url')}!A9`;
    const demoHash = hashPasswordSync(demoPw);
    const day = n => {
      const d = new Date();
      d.setDate(d.getDate() + n);
      return d.toISOString().slice(0, 10);
    };
    db.tx(() => {
      const ppl = [
        ['Арам Петросян', 'Руководитель проектов', 'aram', 'manager', 'Engineering'],
        ['Анна Саргсян', 'Frontend-разработчик', 'anna', 'employee', 'Engineering'],
        ['Давид Акопян', 'Backend-разработчик', 'david', 'employee', 'Engineering'],
        ['Мариам Григорян', 'HR-менеджер', 'mariam', 'hr', 'Human Resources'],
        ['Левон Манукян', 'Администратор систем', 'levon', 'admin', 'Operations'],
      ].map(([n, t, e, a, dept]) => {
        const ex = db.get('SELECT id FROM users WHERE email = ?', `${e}@smarttech.local`);
        if (ex) return ex.id;
        const uid = Number(
          db.run(
            'INSERT INTO users (name, title, email, password_hash, access, must_change_password) VALUES (?, ?, ?, ?, ?, 0)',
            n, t, `${e}@smarttech.local`, demoHash, a
          ).lastInsertRowid
        );
        db.run(
          "INSERT OR IGNORE INTO employee_profiles (user_id, department, employment_status) VALUES (?, ?, 'active')",
          uid, dept
        );
        return uid;
      });

      const proj = [
        ['CRM для клиента', 'Внутренний', 'Система учёта клиентов и сделок', 'active', 'high', -30, 25, 0, 12000],
        ['Мобильное приложение доставки', 'ООО «Экспресс»', 'iOS/Android приложение', 'active', 'critical', -14, 10, 0, 25000],
        ['Редизайн корпоративного сайта', 'Smart Tech', 'Новый дизайн и CMS', 'planning', 'medium', 5, 60, 0, 5000],
      ].map(([n, c, d, s, p, a, b, o, bud]) => {
        const pid = Number(
          db.run(
            `INSERT INTO projects (name, client, description, status, priority, start_date, deadline, owner_id, budget)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            n, c, d, s, p, day(a), day(b), ppl[o], bud
          ).lastInsertRowid
        );
        db.run("INSERT OR IGNORE INTO project_members (project_id, user_id, role) VALUES (?, ?, 'lead')", pid, ppl[o]);
        db.run("INSERT OR IGNORE INTO project_members (project_id, user_id, role) VALUES (?, ?, 'member')", pid, ppl[1]);
        db.run("INSERT OR IGNORE INTO project_members (project_id, user_id, role) VALUES (?, ?, 'member')", pid, ppl[2]);
        return pid;
      });

      [
        [0, 'Спроектировать схему БД', 'done', 2, 'high', -20, 16],
        [0, 'API для клиентов и сделок', 'progress', 2, 'high', 5, 24],
        [0, 'Экран списка клиентов', 'progress', 1, 'medium', 7, 12],
        [1, 'Макеты основных экранов', 'done', 1, 'high', -7, 20],
        [1, 'Авторизация по SMS', 'review', 2, 'critical', -1, 10],
        [1, 'Трекинг курьера на карте', 'todo', 1, 'high', 6, 30],
        [2, 'Сбор требований', 'todo', 0, 'medium', 8, 6],
      ].forEach(([p, t, s, a, pr, d, e]) =>
        db.run(
          `INSERT INTO tasks (project_id, title, status, assignee_id, priority, due_date, estimate, created_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          proj[p], t, s, ppl[a], pr, day(d), e, ppl[0]
        )
      );
    });
    if (!cfg.isTest) {
      console.log(`Демо-данные добавлены (aram@, anna@, david@, mariam@, levon@smarttech.local), пароль: ${demoPw}\n`);
    }
  }
}

export function createApp(env = process.env, { skipMigrationBackup = false, allowSetupMode = false } = {}) {
  const cfg = loadConfig(env, { allowSetupMode: Boolean(allowSetupMode || env.SMARTTECH_ALLOW_SETUP === '1') });
  if (cfg.isProduction && !cfg.appOrigin) throw new Error('APP_URL is required for the production HTTP server');
  const db = openDatabase(cfg.dbPath);
  let migrationStatus = { appliedCount: 0, currentVersion: '000' };
  const hasUsers = Boolean(db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='users'") && db.get('SELECT COUNT(*) AS n FROM users').n);
  if (cfg.setupMode && hasUsers && !cfg.setupDetails?.hasValidBackupKey) {
    // Do not apply pending schema-changing migrations on an existing DB before original encryption/backup keys are restored.
    const curVer = db.get('PRAGMA user_version')?.user_version || 0;
    migrationStatus = { appliedCount: 0, currentVersion: String(curVer).padStart(3, '0') };
  } else {
    migrationStatus = runMigrations(db, cfg, { skipBackup: skipMigrationBackup || cfg.setupMode });
  }
  bootstrapInitialData(db, cfg);
  if (cfg.setupMode) {
    ensureSetupToken(cfg);
    if (!cfg.isTest) {
      const reasons = [...cfg.setupDetails.placeholderKeys, ...cfg.setupDetails.missingKeys, ...cfg.setupDetails.invalidKeys];
      console.warn(`[SETUP MODE] Активен режим настройки (.env требует завершения: ${reasons.join(', ') || 'отсутствует .env'}).`);
      // Never print the token itself: application logs are readable by more people than shared/.
      console.warn(`[SETUP MODE] Одноразовый Setup Token сохранён в файле: ${cfg.dataRoot}/.setup-token`);
    }
  }

  const dualDb = new DualDatabaseManager(db, cfg);
  // Seed/import plaintext DB_PASSWORD from .env if present without saving plaintext permanently
  if (cfg.dbType === 'mysql' && !cfg.setupMode && cfg.mysqlConfig?.database && cfg.mysqlConfig?.password) {
    const curS = dualDb.getSettings();
    if (!curS.hasEncryptedPassword) {
      try {
        dualDb.saveMysqlSettings({
          dbMode: curS.dbMode === 'dual_mysql' ? 'dual_mysql' : curS.dbMode,
          host: cfg.mysqlConfig.host,
          port: cfg.mysqlConfig.port,
          database: cfg.mysqlConfig.database,
          user: cfg.mysqlConfig.user,
          password: cfg.mysqlConfig.password,
          caFile: cfg.mysqlConfig.caFile,
        });
      } catch { /* non-fatal on read-only/legacy boot */ }
    }
  }

  const routes = createRoutes(db, cfg, dualDb);
  const requestHandler = createRequestHandler({ db, cfg, routes });
  const server = http.createServer(requestHandler);

  // Protect against Slowloris header attacks while permitting large streaming file transfers
  server.requestTimeout = 10 * 60_000;
  server.headersTimeout = 15_000;
  server.keepAliveTimeout = 5_000;

  const cleanupTimer = setInterval(() => {
    try { cleanupExpiredAuthState(db); } catch { /* ignore */ }
    try { cleanupExpiredIntegrationStates(db); } catch { /* ignore */ }
  }, 3600_000);
  cleanupTimer.unref();

  return {
    cfg,
    db,
    dualDb,
    server,
    migrationStatus,
    async start(port = cfg.port, host = cfg.host) {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, resolve);
      });
      return server.address();
    },
    async stop() {
      clearInterval(cleanupTimer);
      await new Promise(resolve => server.close(() => resolve()));
      dualDb.close();
      db.close();
    },
  };
}
