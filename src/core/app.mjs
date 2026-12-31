import crypto from 'node:crypto';
import http from 'node:http';
import { cleanupExpiredAuthState } from '../auth/auth.mjs';
import { createEncryptedBackup, ensureWeeklyBackup } from '../db/backup.mjs';
import { loadConfig } from './config.mjs';
import { assertPasswordRuntimeCompatibility, hashPasswordSync } from '../auth/crypto.mjs';
import { createRequestHandler } from './http.mjs';
import { hydrateCentralGoogleConfig } from '../integrations/integrations-google.mjs';
import { cleanupExpiredIntegrationStates } from '../integrations/integrations-store.mjs';
import { bindNextcloudControlDb, cleanupNextcloudTelemetry } from '../integrations/nextcloud-control.mjs';
import { cleanupDiagnosticHistory, getDiagnosticSettings, runDiagnosticSuite, updateBackgroundJobTelemetry } from '../diagnostics/diagnostics.mjs';
import { bindPresenceDb, cleanupExpiredPresence } from '../routes/presence.mjs';
import { ensureVapidKeys } from '../mail/web-push.mjs';
import { createLiveMysqlDb, MYSQL_UNAVAILABLE_CODES } from '../db/mysql-db.mjs';
import { initializeMysqlSchema, MYSQL_SCHEMA_VERSION, syncSystemSettingsFromLiveConfig } from '../db/mysql-schema.mjs';
import { createRoutes } from '../routes/routes.mjs';
import { createPreDbSetupHandle, ensureSetupToken } from '../routes/setup.mjs';
import { runStorageCleanup } from '../storage/storage.mjs';
import { runTaskRemindersSweep } from '../routes/task-reminders.mjs';
import { runRecurringTasksSweep } from '../routes/recurring-tasks.mjs';

export function bootstrapInitialData(db, cfg) {
  if (!Number(db.get('SELECT COUNT(*) AS n FROM users')?.n || 0)) {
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
        "INSERT IGNORE INTO employee_profiles (user_id, department, employment_status) VALUES (?, 'IT / Security', 'active')",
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

  if (!cfg.isProduction && cfg.demoMode && !Number(db.get('SELECT COUNT(*) AS n FROM projects')?.n || 0)) {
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
          "INSERT IGNORE INTO employee_profiles (user_id, department, employment_status) VALUES (?, ?, 'active')",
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
        db.run("INSERT IGNORE INTO project_members (project_id, user_id, role) VALUES (?, ?, 'lead')", pid, ppl[o]);
        db.run("INSERT IGNORE INTO project_members (project_id, user_id, role) VALUES (?, ?, 'member')", pid, ppl[1]);
        db.run("INSERT IGNORE INTO project_members (project_id, user_id, role) VALUES (?, ?, 'member')", pid, ppl[2]);
        return pid;
      });

      [
        [0, 'Спроектировать схему БД', 'done', 2, 'high', -20, 16],
        [0, 'API для клиентов и сделок', 'progress', 2, 'high', 5, 24],
        [0, 'Экран списка клиентов', 'progress', 1, 'medium', 7, 12],
        [1, 'Макеты основных экранов', 'done', 1, 'high', -7, 20],
        [1, 'Интеграция с картой и геолокацией', 'review', 2, 'critical', 3, 24],
        [1, 'Push-уведомления о заказе', 'todo', 1, 'high', 10, 14],
        [2, 'Техническое задание', 'todo', 0, 'medium', 12, 8],
      ].forEach(([pi, title, status, ai, priority, d, estimate]) => {
        db.run(
          `INSERT INTO tasks (project_id, title, status, priority, assignee_id, due_date, estimate, created_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          proj[pi], title, status, priority, ppl[ai], day(d), estimate, ppl[0]
        );
      });
    });
  }
}

/**
 * Creates the SmartTech PM HTTP application using MySQL/MariaDB as the exclusive live database.
 * When Setup Mode is active without MySQL credentials configured yet, uses an isolated in-memory setup handle
 * (never creating or falling back to a live SQLite database).
 */
export function createApp(env = process.env, { allowSetupMode = false, strictSmtp = false, skipMigrationBackup = false } = {}) {
  const cfg = loadConfig(env, { allowSetupMode, lenientSmtp: !strictSmtp });

  if (!cfg.isTest && cfg.smtp?.error) {
    console.warn(`[SMTP WARNING] Некорректная необязательная конфигурация SMTP: ${cfg.smtp.error}. Приложение продолжит работу с отключённой почтой.`);
  }

  if (cfg.setupMode) {
    const token = ensureSetupToken(cfg);
    if (!cfg.isTest && token) {
      const reasons = [
        ...cfg.setupDetails.placeholderKeys,
        ...cfg.setupDetails.missingKeys,
        ...cfg.setupDetails.invalidKeys,
      ].join(', ');
      console.warn(`\n[SETUP MODE] Активен режим первичной настройки (.env: ${reasons || 'отсутствует'}).`);
      console.warn(`[SETUP MODE] Одноразовый Setup Token сохранён в файле: ${cfg.sharedDir || cfg.dataRoot}/.setup-token\n`);
    }
  }

  function makeLiveDbForConfig(activeCfg) {
    let bootstrapped = false;
    return createLiveMysqlDb(activeCfg, {
      ensureSchemaFn: mdb => {
        // M05: Require a verified pre-upgrade encrypted backup whenever an existing populated MySQL schema upgrades.
        if (!skipMigrationBackup && !activeCfg.setupMode && activeCfg.backupKey && activeCfg.backupsDir) {
          const hasUsers = Boolean(
            mdb.get("SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'users'")
          );
          const userCount = hasUsers ? Number(mdb.get('SELECT COUNT(*) AS n FROM users')?.n || 0) : 0;
          if (userCount > 0) {
            const hasLedger = Boolean(
              mdb.get("SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'schema_migrations'")
            );
            const maxRow = hasLedger
              ? mdb.get('SELECT MAX(CAST(version AS UNSIGNED)) AS v FROM schema_migrations')
              : null;
            if (!hasLedger || Number(maxRow?.v || 0) < Number(MYSQL_SCHEMA_VERSION)) {
              const bk = createEncryptedBackup(mdb, activeCfg, { kind: 'pre_migrate', verifyAfter: true });
              if (!bk?.verified) {
                throw new Error('Pre-upgrade encrypted backup verification failed; aborting MySQL schema upgrade.');
              }
            }
          }
        }
        const initRes = initializeMysqlSchema(mdb, activeCfg.mysqlConfig?.database || '');
        if (!activeCfg.setupMode) {
          assertPasswordRuntimeCompatibility(mdb);
          syncSystemSettingsFromLiveConfig(mdb, activeCfg, initRes);
          activeCfg.setupLocked = true;
          if (!bootstrapped) {
            bootstrapInitialData(mdb, activeCfg);
            bootstrapped = true;
          }
        }
      },
    });
  }

  let currentDb = (cfg.setupMode && (!cfg.mysqlConfig?.database || !cfg.mysqlConfig?.user))
    ? createPreDbSetupHandle(cfg)
    : makeLiveDbForConfig(cfg);

  // Eagerly establish MySQL connection on boot when MySQL is configured; tolerate only transient network outage
  // (returning fail-closed HTTP 503 DATABASE_UNAVAILABLE rather than falling back to SQLite).
  if (!currentDb.isSetupMemory) {
    try {
      currentDb.connect({ initializeSchema: true });
      if (!cfg.setupMode) {
        hydrateCentralGoogleConfig(currentDb, cfg);
        ensureVapidKeys(currentDb, cfg);
      }
    } catch (err) {
      if (!MYSQL_UNAVAILABLE_CODES.has(err?.code) && err?.code !== 'DATABASE_UNAVAILABLE') {
        currentDb.close();
        throw err;
      }
      if (!cfg.isTest) {
        console.warn('[DATABASE] MySQL/MariaDB временно недоступна при старте; сервер работает в fail-closed режиме (503) до восстановления соединения.');
      }
    }
  }

  // Hot-swappable DB proxy lets Setup Mode atomically promote to live MySQL once saved via UI/API.
  const dbProxy = {
    get engine() { return currentDb.engine; },
    get isSetupMemory() { return Boolean(currentDb.isSetupMemory); },
    get serverVersion() { return currentDb.serverVersion || ''; },
    get raw() { return currentDb.raw; },
    isConnected: () => currentDb.isConnected(),
    all: (sql, ...params) => currentDb.all(sql, ...params),
    get: (sql, ...params) => currentDb.get(sql, ...params),
    run: (sql, ...params) => currentDb.run(sql, ...params),
    tx: fn => currentDb.tx(fn),
    recordExists: (table, id) => currentDb.recordExists(table, id),
    ping: () => currentDb.ping(),
    clearStmtCache: () => currentDb.clearStmtCache(),
    appendAuditLog: details => currentDb.appendAuditLog(details),
    setAdmin: info => (currentDb.setAdmin ? currentDb.setAdmin(info) : null),
    getSeededAdmin: () => (currentDb.getSeededAdmin ? currentDb.getSeededAdmin() : null),
    close: () => currentDb.close(),
  };

  function activateConfiguredDatabase(nextCfg) {
    const prev = currentDb;
    const nextLive = makeLiveDbForConfig(nextCfg);
    nextLive.connect({ initializeSchema: true });
    currentDb = nextLive;
    Object.assign(cfg, nextCfg);
    cfg.setupMode = false;
    cfg.setupLocked = true;
    bindNextcloudControlDb(currentDb, cfg.sharedDir || cfg.dataRoot || null);
    bindPresenceDb(currentDb);
    hydrateCentralGoogleConfig(currentDb, cfg);
    ensureVapidKeys(currentDb, cfg);
    try { prev.close(); } catch { /* ignore */ }
    return dbProxy;
  }

  let cleanupTimer = null;
  let startupBackupTimer = null;
  let reminderTimer = null;
  let startupReminderTimer = null;
  let monitoringTimer = null;
  let startupWebmailSyncTimer = null;
  let diagnosticsTimer = null;
  let startupAutoUpdateTimer = null;
  let autoUpdateTimer = null;
  let lastDiagRunMs = 0;
  const routes = createRoutes(dbProxy, cfg, { activateConfiguredDatabase });
  bindNextcloudControlDb(dbProxy, cfg.sharedDir || cfg.dataRoot || null);
  bindPresenceDb(dbProxy);
  if (!cfg.isTest) {
    // On cPanel/Passenger where workers recycle when idle, check the 7-day weekly backup schedule shortly after boot.
    startupBackupTimer = setTimeout(() => {
      try {
        if (cfg.setupMode || !currentDb.isConnected()) return;
        ensureWeeklyBackup(dbProxy, cfg);
      } catch { /* non-fatal when DB temporarily unavailable */ }
    }, 15_000);
    startupBackupTimer.unref();

    const triggerReminders = () => {
      if (cfg.setupMode || !currentDb.isConnected()) return;
      runRecurringTasksSweep(dbProxy, cfg, {
        sendNotification: routes.sendTaskNotifications,
      }).catch(() => { /* non-fatal periodic sweep when DB temporarily down */ });
      runTaskRemindersSweep(dbProxy, cfg, {
        sendNotification: routes.sendTaskNotifications,
      }).catch(() => { /* non-fatal periodic sweep when DB temporarily down */ });
    };
    startupReminderTimer = setTimeout(triggerReminders, 20_000);
    startupReminderTimer.unref();

    reminderTimer = setInterval(triggerReminders, 300_000);
    reminderTimer.unref();

    monitoringTimer = setInterval(() => {
      if (cfg.setupMode || !currentDb.isConnected()) return;
      routes.runIntegrationMonitoringSweep().catch(() => { /* non-fatal */ });
      routes.runWebmailInboxSyncSweep?.().catch(() => { /* non-fatal */ });
    }, 60_000);
    monitoringTimer.unref();

    startupWebmailSyncTimer = setTimeout(() => {
      if (cfg.setupMode || !currentDb.isConnected()) return;
      routes.runWebmailInboxSyncSweep?.().catch(() => { /* non-fatal */ });
    }, 25_000);
    startupWebmailSyncTimer.unref();

    diagnosticsTimer = setInterval(() => {
      if (cfg.setupMode || !currentDb.isConnected()) return;
      try {
        const dSettings = getDiagnosticSettings(dbProxy);
        if (!dSettings.scheduledLocalEnabled || dSettings.pauseBackgroundDiagnostics) return;
        const intervalMs = Math.max(300, dSettings.diagnosticIntervalSeconds) * 1000;
        const nowMs = Date.now();
        if (lastDiagRunMs && (nowMs - lastDiagRunMs) < intervalMs) return;
        lastDiagRunMs = nowMs;
        updateBackgroundJobTelemetry('scheduledDiagnostics', { nextRunAt: new Date(nowMs + intervalMs).toISOString() });
        runDiagnosticSuite(dbProxy, cfg, {
          mode: dSettings.externalVerificationEnabled ? 'full' : 'local',
          triggerSource: 'scheduled',
          allowExternal: dSettings.externalVerificationEnabled,
          autoRecover: dSettings.autoRecoveryEnabled,
        }).catch(() => { /* non-fatal scheduled diagnostics */ });
      } catch { /* non-fatal */ }
    }, 60_000);
    diagnosticsTimer.unref();

    cleanupTimer = setInterval(() => {
      try {
        if (cfg.setupMode || !currentDb.isConnected()) return;
        cleanupExpiredAuthState(dbProxy);
        cleanupExpiredIntegrationStates(dbProxy);
        cleanupNextcloudTelemetry(dbProxy);
        cleanupDiagnosticHistory(dbProxy);
        cleanupExpiredPresence(dbProxy);
        runStorageCleanup(dbProxy, cfg, { reason: 'hourly_maintenance' });
        routes.cleanupExpiredIncidents();
        ensureWeeklyBackup(dbProxy, cfg);
      } catch { /* non-fatal periodic sweep when DB temporarily down */ }
    }, 3600_000);
    cleanupTimer.unref();

    // Run scheduled auto-update checks/installs and rescue queued deployment jobs even if cPanel Cron is absent or delayed.
    const triggerAutoUpdate = () => {
      if (cfg.setupMode || !cfg.deploymentRoot) return;
      routes.triggerAutoUpdateSweep?.().catch(() => { /* non-fatal periodic auto-update sweep */ });
    };
    startupAutoUpdateTimer = setTimeout(triggerAutoUpdate, 45_000);
    startupAutoUpdateTimer.unref();

    autoUpdateTimer = setInterval(triggerAutoUpdate, 300_000);
    autoUpdateTimer.unref();
  }

  const handler = createRequestHandler({ db: dbProxy, cfg, routes });
  const server = http.createServer(handler);
  // Protect standalone/upstream listeners from Slowloris and hung sockets while allowing slow authenticated transfers.
  server.headersTimeout = 15_000;
  server.requestTimeout = 120_000;
  server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 64;
  server.maxRequestsPerSocket = 1000;
  server.maxConnections = 512;
  server.setTimeout(30_000);

  return {
    cfg,
    db: dbProxy,
    handler,
    server,
    get migrationStatus() {
      const ver = Number(MYSQL_SCHEMA_VERSION) || 13;
      return {
        engine: 'mysql',
        currentVersion: currentDb.isSetupMemory ? 0 : ver,
        appliedCount: currentDb.isSetupMemory ? 0 : ver,
      };
    },
    start(port = cfg.port, host = cfg.host) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.removeListener('error', reject);
          resolve(server.address());
        });
      });
    },
    stop() {
      if (startupBackupTimer) clearTimeout(startupBackupTimer);
      if (startupReminderTimer) clearTimeout(startupReminderTimer);
      if (reminderTimer) clearInterval(reminderTimer);
      if (monitoringTimer) clearInterval(monitoringTimer);
      if (startupWebmailSyncTimer) clearTimeout(startupWebmailSyncTimer);
      if (diagnosticsTimer) clearInterval(diagnosticsTimer);
      if (cleanupTimer) clearInterval(cleanupTimer);
      if (startupAutoUpdateTimer) clearTimeout(startupAutoUpdateTimer);
      if (autoUpdateTimer) clearInterval(autoUpdateTimer);
      return new Promise(resolve => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          try { dbProxy.close(); } catch { /* ignore */ }
          resolve();
        };
        const forceTimer = setTimeout(() => {
          try { server.closeAllConnections?.(); } catch { /* ignore */ }
          finish();
        }, 3000);
        forceTimer.unref();
        server.close(() => {
          clearTimeout(forceTimer);
          finish();
        });
        try { server.closeIdleConnections?.(); } catch { /* ignore */ }
      });
    },
  };
}
