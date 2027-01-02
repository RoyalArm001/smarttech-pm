import { healthDiagnostics } from '../core/health.mjs';
import { formatDisplayVersion } from '../../lib/versioning.mjs';
import { verifyHealthProbe } from '../../lib/health-protocol.mjs';
import { isReleaseQuarantined } from '../../lib/update-errors.mjs';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';
import { DIST_PUBLIC_DIR, PUBLIC_DIR, isSubpath, resolveLiveSmtpConfig } from '../core/config.mjs';
import { registerStorageRoutes } from '../storage/storage-routes.mjs';
import { registerSettingsRoutes } from './settings-routes.mjs';
import { registerWorkspaceCustomizationRoutes, normalizeAdminDefaults, normalizeOnboardingState } from './workspace-customization.mjs';
import { registerDiscussionRoutes } from './discussion-routes.mjs';
import { registerIntegrationRoutes } from '../integrations/integrations-routes.mjs';
import { registerWebmailRoutes } from '../webmail/webmail-routes.mjs';
import { runWebmailInboxSyncSweep } from '../webmail/webmail-notify.mjs';
import { buildLightWebmailFromRow, getLightWebmailSummary, MAILBOX_SUMMARY_SQL } from '../webmail/webmail-store.mjs';
import { getClientNextcloudPolicy, registerNextcloudControlRoutes } from '../integrations/nextcloud-control.mjs';
import { registerDiagnosticsRoutes } from '../diagnostics/diagnostics-routes.mjs';
import { buildPresenceSummary, getClientPresencePolicy, markPresenceSessionEnded, registerPresenceRoutes } from './presence.mjs';
import { registerRecurringTaskRoutes } from './recurring-tasks.mjs';
import { deriveWorkflowStatus, registerTaskWorkflowRoutes, TASK_WORKFLOW_STATUSES } from './task-workflow.mjs';
import { clearUpdatePauseCache, readMaintenance } from '../../lib/maintenance.mjs';
import { registerMcpManagementRoutes } from '../mcp/mcp-server.mjs';
import { revokeAllUserMcpConnections } from '../mcp/mcp-oauth.mjs';
import { registerInternalSupportRoutes, registerSupportRoutes } from './support-routes.mjs';
import {
  cleanupExpiredIncidents,
  recordEmployeeIncident,
  registerMonitoringAndIncidentRoutes,
  runIntegrationMonitoringSweep,
  sanitizeErrorMessage,
} from '../diagnostics/monitoring-and-incidents.mjs';
import { buildBackupCenterData, registerSystemAdminRoutes } from './system-admin-routes.mjs';
import {
  registerDepartmentRoutes,
  registerPositionRoutes,
  resolveDepartmentForUser,
  resolvePositionForUser,
  validateHierarchyLinks,
} from './positions.mjs';
import {
  bumpTaskReminderVersion,
  DEFAULT_REMINDER_TIMEZONE,
  evaluateDeadlineWindow,
  getReminderSettings,
  runTaskRemindersSweep,
  updateReminderSettings,
} from './task-reminders.mjs';
import { resolveExplicitAndTextMentions } from './mentions.mjs';
import { verifyAuditLogChain } from '../auth/audit-integrity.mjs';
import { formatAttachmentSuffixLocalized, normalizeServerLang, renderServerNotification } from '../core/i18n-server.mjs';
import {
  deletePushSubscription,
  ensureVapidKeys,
  getUserPushSubscriptionCount,
  sendWebPushBatch,
  upsertPushSubscription,
} from '../mail/web-push.mjs';
import {
  attachDeviceCookie,
  attachWebAuthCookies,
  buildActivationLink,
  clearLoginProtection,
  clearWebAuthCookies,
  confirmMfa,
  consumeActivationToken,
  consumePasswordResetToken,
  createActivationToken,
  disableMfa,
  exchangeMailAppAuthCode,
  inspectActivationToken,
  issueDirectWebSession,
  issueFullSessionAfterEnrollment,
  issueMailAppAuthCode,
  loginWithPassword,
  needsMfaEnrollment,
  piiSubkey,
  readDeviceToken,
  requestPasswordResetByEmail,
  resetUserMfa,
  revokeActivationTokenHash,
  revokeOtherActivationTokens,
  rotateRefreshToken,
  sendAdminPasswordReset,
  setupMfa,
  verifyMfaChallenge,
} from '../auth/auth.mjs';
import { isMailConfigured, getSmtpStatusSummary, sendMail, verifySmtpConnection } from '../mail/mail.mjs';
import { normalizeGender, normalizeNationality, normalizePreferredLanguage, resolveWelcomeLanguage, toDisplayEmailLanguageCode } from '../core/countries.mjs';
import { generateTemporaryPassword, normalizeInviteStatus, renderTestSmtpEmail, renderWelcomeEmail, sendWelcomeEmail } from '../mail/welcome-email.mjs';
import { displayUserEmail, getEmployeeDeletionSummary, isDeletedUser, softDeleteEmployee } from '../auth/user-deletion.mjs';
import {
  applyRetentionPolicy,
  createEncryptedBackup,
  listBackupFiles,
  restoreEncryptedBackup,
  shouldCreateWeeklyBackup,
  verifyEncryptedBackup,
} from '../db/backup.mjs';
import { createCsrfToken, decryptField, encryptField, hashPassword, randomToken, verifyPassword } from '../auth/crypto.mjs';
import { utcNowSql } from '../db/db.mjs';
import {
  applySetupConfiguration,
  clearSetupArtifacts,
  hasEncryptedRecords,
  legacySqliteCandidatePath,
  recoverSuperAdminAccess,
  testDatabaseConnection,
  verifySetupToken,
  consumeSetupToken,
} from './setup.mjs';
import {
  canAccessDocument,
  deleteStoredDocument,
  readDecryptedDocument,
  saveEncryptedDocument,
} from '../storage/files.mjs';
import { canUserAccessFile } from '../storage/storage.mjs';
import { MYSQL_UNAVAILABLE_CODES } from '../db/mysql-db.mjs';
import { migrateSqliteToMysql } from '../db/mysql-migrate.mjs';
import { MYSQL_SCHEMA_VERSION } from '../db/mysql-schema.mjs';
import { RAW_RESPONSE } from '../core/http.mjs';
import {
  accessibleProjectIds,
  canAccessProject,
  canActorManageSecurity,
  canActorManageUser,
  canActorRevokeSessions,
  canDeleteProject,
  canDeleteTask,
  canEditEmployeeHrFields,
  canEditProject,
  canEditTask,
  canViewEmployeeProfile,
  canViewSensitiveHrFields,
  canViewTask,
  isAdminOrAbove,
  isMissingSchemaError,
  hasPermission,
  resolveUserPermissions,
  sanitizePermissionsInput,
  ROLES,
} from '../auth/rbac.mjs';
import {
  dateStr,
  dueDateTimeStr,
  emailStr,
  HttpError,
  idList,
  num,
  oneOf,
  pickAllowed,
  refId,
  rejectUnknownFields,
  str,
  validatePassword,
} from '../core/validation.mjs';

const PSTATUS = ['planning', 'active', 'hold', 'done'];
const TSTATUS = ['todo', 'progress', 'review', 'done', 'cancelled'];
const PRIO = ['low', 'medium', 'high', 'critical'];
const EMP_STATUS = ['active', 'on_leave', 'terminated'];
const WORKFLOW_TYPES = ['task', 'ticket'];
const APPROVAL_ACTIONS = ['submit_manager', 'manager_approve', 'director_approve', 'reject', 'reopen'];

const PROJECT_COLS = `id, name, client, description, status, priority, start_date AS start, deadline,
  owner_id AS ownerId, budget, COALESCE(cloud_folder, '') AS cloudFolder, created_at AS createdAt, updated_at AS updatedAt`;
const TASK_COLS = `t.id, t.project_id AS projectId, t.title, t.description, t.status, t.priority, t.assignee_id AS assigneeId,
  t.due_date AS due, t.estimate, t.created_by AS createdBy, t.workflow_type AS workflowType,
  t.approval_stage AS approvalStage, t.manager_id AS managerId, t.director_id AS directorId,
  t.manager_approved_by AS managerApprovedBy, t.manager_approved_at AS managerApprovedAt,
  t.director_approved_by AS directorApprovedBy, t.director_approved_at AS directorApprovedAt,
  COALESCE(t.approval_note, '') AS approvalNote, t.checklist_total AS checklistTotal, t.checklist_done AS checklistDone,
  COALESCE(t.reminder_version, 1) AS reminderVersion,
  COALESCE((SELECT 1 FROM task_reminder_logs trl WHERE trl.task_id = t.id AND trl.due_date = t.due_date AND trl.reminder_version = COALESCE(t.reminder_version, 1) AND trl.recipient_role = 'manager' LIMIT 1), 0) AS managerNotified,
  COALESCE((SELECT 1 FROM task_reminder_logs trl WHERE trl.task_id = t.id AND trl.due_date = t.due_date AND trl.reminder_version = COALESCE(t.reminder_version, 1) AND trl.recipient_role IN ('director','escalation') LIMIT 1), 0) AS directorNotified,
  COALESCE((SELECT timezone FROM reminder_settings WHERE id = 1), 'Asia/Yerevan') AS reminderTz,
  t.completed_at AS completedAt, t.completed_by AS completedBy,
  COALESCE((SELECT name FROM users u_comp WHERE u_comp.id = t.completed_by LIMIT 1), '') AS completedByName,
  COALESCE(t.instructions, '') AS instructions,
  COALESCE(t.workflow_status, 'assigned') AS workflowStatus,
  t.reviewer_id AS reviewerId,
  t.started_at AS startedAt,
  t.submitted_at AS submittedAt,
  t.archived_at AS archivedAt,
  COALESCE((SELECT COUNT(*) FROM task_participant_progress tpp WHERE tpp.task_id = t.id AND tpp.status = 'submitted'), 0) AS submittedCount,
  COALESCE((SELECT COUNT(*) FROM task_participant_progress tpp WHERE tpp.task_id = t.id AND tpp.status = 'revision_required'), 0) AS revisionCount,
  COALESCE((SELECT COUNT(*) FROM task_participant_progress tpp WHERE tpp.task_id = t.id AND tpp.status = 'accepted'), 0) AS acceptedCount,
  COALESCE((SELECT COUNT(*) FROM task_participant_progress tpp WHERE tpp.task_id = t.id AND tpp.status = 'in_progress'), 0) AS workingCount,
  COALESCE((SELECT COUNT(*) FROM task_participant_progress tpp WHERE tpp.task_id = t.id), 0) AS responsibleCount,
  t.created_at AS createdAt, t.updated_at AS updatedAt`;
const LEGACY_TASK_COLS = `t.id, t.project_id AS projectId, t.title, t.description, t.status, t.priority, t.assignee_id AS assigneeId,
  t.due_date AS due, t.estimate, t.created_by AS createdBy, t.created_at AS createdAt, t.updated_at AS updatedAt`;

function hydrateTaskDefaults(t) {
  if (!t) return t;
  const { reminderTz, ...rest } = t;
  const doneOrCancelled = rest.status === 'done' || rest.status === 'cancelled' || rest.approvalStage === 'approved' || rest.workflowStatus === 'archived';
  const win = doneOrCancelled || !rest.due
    ? { state: 'none', overdueDays: 0, overdueMinutes: 0 }
    : evaluateDeadlineWindow(rest.due, Date.now(), reminderTz || DEFAULT_REMINDER_TIMEZONE);
  return {
    workflowType: 'task',
    approvalStage: 'none',
    managerId: null,
    directorId: null,
    managerApprovedBy: null,
    managerApprovedAt: null,
    directorApprovedBy: null,
    directorApprovedAt: null,
    completedAt: null,
    completedBy: null,
    completedByName: '',
    instructions: '',
    workflowStatus: '',
    reviewerId: null,
    startedAt: null,
    submittedAt: null,
    archivedAt: null,
    submittedCount: 0,
    revisionCount: 0,
    acceptedCount: 0,
    workingCount: 0,
    responsibleCount: 0,
    approvalNote: '',
    checklistTotal: 0,
    checklistDone: 0,
    reminderVersion: 1,
    ...rest,
    approvalNote: rest.approvalNote || '',
    completedByName: rest.completedByName || '',
    instructions: rest.instructions || '',
    workflowStatus: deriveWorkflowStatus(rest),
    submittedCount: Number(rest.submittedCount || 0),
    revisionCount: Number(rest.revisionCount || 0),
    acceptedCount: Number(rest.acceptedCount || 0),
    workingCount: Number(rest.workingCount || 0),
    responsibleCount: Number(rest.responsibleCount || 0),
    checklistTotal: Number(rest.checklistTotal || 0),
    checklistDone: Number(rest.checklistDone || 0),
    reminderVersion: Number(rest.reminderVersion || 1),
    managerNotified: Boolean(rest.managerNotified),
    directorNotified: Boolean(rest.directorNotified),
    deadlineState: win.state,
    overdueDays: win.overdueDays,
    overdueMinutes: win.overdueMinutes || 0,
  };
}

export function createRoutes(db, cfg, opts = {}) {
  const activateConfiguredDatabase = typeof opts === 'object' && opts !== null ? opts.activateConfiguredDatabase : null;
  const workDb = db;
  const routes = [];
  let workflowApi = null;
  const route = (method, pattern, opts, handler) => {
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[A-Za-z0-9_-]+)') + '$');
    routes.push({ method, re, ...opts, handler });
  };

  function inPlaceholders(list) {
    return list.map(() => '?').join(',');
  }

  function withMembers(tasks) {
    if (!tasks.length) return tasks;
    const ids = tasks.map(t => t.id);
    const rows = tasks.length === 1
      ? workDb.all('SELECT task_id AS t, user_id AS u, role FROM task_members WHERE task_id = ? ORDER BY task_id, user_id', ids[0])
      : workDb.all(
        `SELECT task_id AS t, user_id AS u, role FROM task_members WHERE task_id IN (${inPlaceholders(ids)}) ORDER BY task_id, user_id`,
        ...ids
      );
    const byId = new Map(tasks.map(t => [t.id, Object.assign(t, { coassignees: [], watchers: [] })]));
    for (const r of rows) {
      const t = byId.get(r.t);
      if (t) (r.role === 'coassignee' ? t.coassignees : t.watchers).push(r.u);
    }
    return tasks;
  }

  function getProjectOrThrow(id) {
    if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'Некорректный ID проекта');
    const p = workDb.get(`SELECT ${PROJECT_COLS} FROM projects WHERE id = ?`, id);
    if (!p) throw new HttpError(404, 'Проект не найден');
    return p;
  }

  function getTaskOrThrow(id) {
    const tid = Number(id);
    if (!Number.isInteger(tid) || tid <= 0) throw new HttpError(400, 'Некорректный ID задачи');
    let t;
    try {
      t = workDb.get(`SELECT ${TASK_COLS} FROM tasks t WHERE t.id = ?`, tid);
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
      t = workDb.get(`SELECT ${LEGACY_TASK_COLS} FROM tasks t WHERE t.id = ?`, tid);
    }
    if (!t) throw new HttpError(404, 'Задача не найдена');
    return withMembers([hydrateTaskDefaults(t)])[0];
  }

  function saveTaskMembers(taskId, t) {
    workDb.run('DELETE FROM task_members WHERE task_id = ?', taskId);
    for (const id of t.coassignees) {
      workDb.run("INSERT INTO task_members (task_id, user_id, role) VALUES (?, ?, 'coassignee')", taskId, id);
    }
    for (const id of t.watchers) {
      workDb.run("INSERT INTO task_members (task_id, user_id, role) VALUES (?, ?, 'watcher')", taskId, id);
    }
  }

  const DECRYPT_ERROR_SENTINEL = '[DECRYPT_ERROR]';

  function resolveEncryptedProfileField(incoming, { max, label, existingEnc, key, aad }) {
    if (incoming !== undefined) {
      const value = str(incoming, label, { max });
      if (value === DECRYPT_ERROR_SENTINEL) {
        throw new HttpError(400, `Поле «${label}» содержит повреждённый маркер и не может быть сохранено`);
      }
      return encryptField(value, key, aad);
    }
    if (typeof existingEnc === 'string' && existingEnc.length > 0) {
      return existingEnc;
    }
    return encryptField('', key, aad);
  }

  function formatEmployeeProfile(userRow, profRow, actor) {
    const key = piiSubkey(cfg);
    const aad = `emp:${userRow.id}`;
    const showSensitiveHr = canViewSensitiveHrFields(actor);
    const showPersonal = actor.id === userRow.id || showSensitiveHr;
    const dec = enc => {
      if (!enc) return '';
      try { return decryptField(enc, key, aad); } catch { return DECRYPT_ERROR_SENTINEL; }
    };

    const out = {
      userId: userRow.id,
      name: userRow.name,
      title: userRow.title,
      email: userRow.email,
      access: userRow.access,
      active: Boolean(userRow.active),
      gender: userRow.gender || 'unspecified',
      nationality: userRow.nationality || '',
      preferredLanguage: userRow.preferred_language || '',
      department: profRow?.department || '',
      hireDate: profRow?.hire_date || null,
      employmentStatus: profRow?.employment_status || (userRow.active ? 'active' : 'terminated'),
      updatedAt: profRow?.updated_at || null,
    };
    if (['super_admin', 'admin', 'hr'].includes(actor.access) || actor.id === userRow.id) {
      out.inviteStatus = userRow.invite_status || '';
      out.inviteLang = userRow.invite_lang || '';
      out.inviteSentAt = userRow.invite_sent_at || null;
      out.inviteError = userRow.invite_error || '';
      out.mustChangePassword = Boolean(userRow.must_change_password);
      out.accountStatus = userRow.account_status || 'active';
      out.activatedAt = userRow.activated_at || null;
    }
    if (showPersonal) {
      out.phone = dec(profRow?.phone_enc);
      out.address = dec(profRow?.address_enc);
      out.emergencyContact = dec(profRow?.emergency_contact_enc);
      out.nationalId = dec(profRow?.national_id_enc);
    }
    if (showSensitiveHr) {
      out.salary = dec(profRow?.salary_enc);
      out.hrNotes = dec(profRow?.hr_notes_enc);
    }
    return out;
  }

  function readAppVersionInfo() {
    const versionJsonPath = path.join(cfg.appRoot, 'version.json');
    if (fs.existsSync(versionJsonPath)) {
      try { return JSON.parse(fs.readFileSync(versionJsonPath, 'utf8')); } catch { /* fallback */ }
    }
    const pkg = JSON.parse(fs.readFileSync(path.join(cfg.appRoot, 'package.json'), 'utf8'));
    return {
      version: pkg.version || '1.1.0',
      mobile: {
        android: { latest: '1.0.0', minimum: '1.0.0' },
        ios: { latest: '1.0.0', minimum: '1.0.0' },
      },
    };
  }

  const SEMVER_RE = /^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/;
  function compareSemver(a, b) {
    const pb = b.split('.').map(Number);
    for (const [i, n] of a.split('.').map(Number).entries()) {
      if (n !== pb[i]) return Math.sign(n - pb[i]);
    }
    return 0;
  }

  async function loadOpsModule() {
    const opsFile = path.join(cfg.appRoot, 'lib', 'operations.mjs');
    if (!fs.existsSync(opsFile)) return null;
    return import(pathToFileURL(opsFile).href);
  }

  async function loadGitModule() {
    const gitFile = path.join(cfg.appRoot, 'lib', 'git.mjs');
    if (!fs.existsSync(gitFile)) return null;
    return import(pathToFileURL(gitFile).href);
  }

  async function loadReleaseModule() {
    const relFile = path.join(cfg.appRoot, 'lib', 'release.mjs');
    if (!fs.existsSync(relFile)) return null;
    return import(pathToFileURL(relFile).href);
  }

  function validateHttpsUrl(raw, allowedHost = null) {
    if (!raw) return null;
    const u = new URL(String(raw).trim());
    if (u.protocol !== 'https:' || u.username || u.password) {
      throw new Error('URL must be HTTPS without credentials');
    }
    if (allowedHost && u.hostname !== allowedHost) {
      throw new Error(`Invalid URL host (expected ${allowedHost})`);
    }
    return u.href;
  }

  function localApkDownloadPath() {
    for (const dir of [PUBLIC_DIR, DIST_PUBLIC_DIR]) {
      const candidate = path.join(dir, 'downloads', 'smarttech-pm.apk');
      if (fs.existsSync(candidate)) return '/downloads/smarttech-pm.apk';
    }
    return null;
  }

  function resolveMobileConfig() {
    const meta = readAppVersionInfo();
    const androidPolicy = meta.mobile?.android || { latest: '1.0.0', minimum: '1.0.0' };
    const iosPolicy = meta.mobile?.ios || { latest: '1.0.0', minimum: '1.0.0' };
    let androidStoreUrl = null;
    let iosStoreUrl = null;
    let androidDownloadUrl = null;
    let iosDownloadUrl = null;
    try {
      androidStoreUrl = validateHttpsUrl(process.env.ANDROID_STORE_URL, 'play.google.com');
      iosStoreUrl = validateHttpsUrl(process.env.IOS_STORE_URL, 'apps.apple.com');
      androidDownloadUrl = validateHttpsUrl(process.env.ANDROID_DOWNLOAD_URL) || localApkDownloadPath();
      iosDownloadUrl = validateHttpsUrl(process.env.IOS_DOWNLOAD_URL);
    } catch {
      throw new HttpError(500, 'Invalid store URL configuration');
    }
    return {
      appUrl: cfg.appOrigin || '',
      pwaEnabled: true,
      android: { ...androidPolicy, storeUrl: androidStoreUrl, downloadUrl: androidDownloadUrl },
      ios: { ...iosPolicy, storeUrl: iosStoreUrl, downloadUrl: iosDownloadUrl },
    };
  }

  /* ==================== Health, Setup & Auth ==================== */
  const isLegacyUpgradeProbeWindow = (reqUrl) => {
    const probe = reqUrl?.searchParams?.get('probe');
    if (!probe || !/^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d{13})$/i.test(probe)) return false;
    if (!cfg.deploymentRoot || !cfg.releaseInstance) return false;
    try {
      const ptrFile = path.join(cfg.deploymentRoot, 'active.json');
      const st = fs.statSync(ptrFile);
      if (Math.abs(Date.now() - st.mtimeMs) > 120_000) return false;
      const ptr = JSON.parse(fs.readFileSync(ptrFile, 'utf8'));
      if (!ptr || ptr.current !== cfg.releaseInstance || !ptr.previous || !/^[0-9a-f-]{36}$/i.test(ptr.previous)) return false;
      const prevDir = path.join(cfg.deploymentRoot, 'releases', ptr.previous);
      return fs.existsSync(prevDir) && !fs.existsSync(path.join(prevDir, 'lib', 'health-protocol.mjs'));
    } catch {
      return false;
    }
  };
  const writeHealth = (res, details, privateResponse = false, reqUrl = null) => {
    let payload;
    if (privateResponse) {
      payload = details;
    } else if (details.ok && isLegacyUpgradeProbeWindow(reqUrl)) {
      payload = { ok: true, status: 'healthy', instance: details.instance, version: details.version };
    } else {
      payload = { ok: details.ok, status: details.ok ? 'healthy' : 'unavailable' };
    }
    res.writeHead(details.ok ? 200 : 503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(payload));
    return RAW_RESPONSE;
  };
  route('GET', '/api/health', { public: true, skipAuth: true, allowDuringSetup: true }, ({ res, url }) =>
    writeHealth(res, healthDiagnostics(db, cfg), false, url));
  route('GET', '/api/internal/health', { public: true, skipAuth: true, allowDuringSetup: true }, ({ req, res, url }) => {
    if (!verifyHealthProbe(cfg.authSecret, req, url)) throw new HttpError(401, 'Authentication required');
    return writeHealth(res, healthDiagnostics(db, cfg), true);
  });
  route('GET', '/api/admin/health', { roles: ['super_admin', 'admin'], allowDuringSetup: true }, ({ res }) =>
    writeHealth(res, healthDiagnostics(db, cfg), true));
  // Only public UI version and an opaque asset revision, never infrastructure diagnostics.
  route('GET', '/api/client-version', { public: true, skipAuth: true, allowDuringSetup: true }, () => ({
    version: formatDisplayVersion(cfg.appVersion),
    displayVersion: formatDisplayVersion(cfg.appVersion),
    revision: cfg.webBuildId,
  }));

  function setupStatusPayload({ includeDefaults = true } = {}) {
    const hasUsers = db.isSetupMemory
      ? Boolean(db.getSeededAdmin())
      : Boolean(db.get('SELECT COUNT(*) AS n FROM users')?.n);

    let s = null;
    if (!db.isSetupMemory && db.isConnected()) {
      try {
        s = db.get(
          `SELECT db_mode, mysql_host, mysql_port, mysql_database, mysql_user, mysql_password_enc,
                  mysql_ssl_ca, mysql_server_version, mysql_initialized_at, mysql_schema_version,
                  setup_completed_at, setup_locked, last_migrated_at, last_migration_summary
           FROM system_settings WHERE id = 1`
        );
      } catch { s = null; }
    }

    let lastMigrationSummary = null;
    if (s?.last_migration_summary) {
      try { lastMigrationSummary = JSON.parse(s.last_migration_summary); } catch { /* ignore */ }
    }

    const dbHost = s?.mysql_host || cfg.mysqlConfig?.host || 'localhost';
    const dbPort = Number(s?.mysql_port || cfg.mysqlConfig?.port || 3306);
    const dbName = s?.mysql_database || cfg.mysqlConfig?.database || '';
    const dbUser = s?.mysql_user || cfg.mysqlConfig?.user || '';
    const dbSslCaFile = s?.mysql_ssl_ca || cfg.mysqlConfig?.caFile || '';

    const dbSummary = {
      engine: 'mysql',
      mode: 'mysql_only',
      configured: Boolean(!cfg.setupMode || (cfg.mysqlConfig?.database && cfg.mysqlConfig?.user)),
      connected: Boolean(!db.isSetupMemory && db.isConnected()),
      initialized: Boolean(s?.mysql_initialized_at || (!cfg.setupMode && hasUsers)),
      initializedAt: s?.mysql_initialized_at || null,
      schemaVersion: s?.mysql_schema_version || (!db.isSetupMemory ? MYSQL_SCHEMA_VERSION : ''),
      targetSchemaVersion: MYSQL_SCHEMA_VERSION,
      serverVersion: s?.mysql_server_version || db.serverVersion || '',
      host: dbHost,
      port: dbPort,
      database: dbName,
      user: dbUser,
      hasEncryptedPassword: Boolean(s?.mysql_password_enc),
      lastMigratedAt: s?.last_migrated_at || null,
      setupLocked: Boolean(cfg.setupLocked || s?.setup_locked),
      setupCompletedAt: s?.setup_completed_at || null,
      lastMigrationSummary,
    };

    if (!includeDefaults && !cfg.setupMode) {
      return {
        setupMode: false,
        setupLocked: dbSummary.setupLocked,
        hasUsers,
        initialized: true,
        dbEngine: 'mysql',
        database: dbSummary,
      };
    }

    const enc = db.isSetupMemory ? { any: false, profiles: 0, mfaUsers: 0, integrations: 0, documents: 0, files: 0 } : hasEncryptedRecords(db);
    // Presence of smarttech.db on disk is NEVER treated as pending migration once MySQL is configured and locked.
    const legacySqlite = cfg.setupMode ? legacySqliteCandidatePath(cfg) : null;
    const hasValidDataKey = Boolean(cfg.setupDetails?.hasValidDataKey || (!cfg.setupMode && cfg.dataKey));
    const hasValidAuthSecret = Boolean(cfg.setupDetails?.hasValidAuthSecret || (!cfg.setupMode && cfg.authSecret));
    const hasValidBackupKey = Boolean(cfg.setupDetails?.hasValidBackupKey || (!cfg.setupMode && cfg.backupKey));
    const appMeta = readAppVersionInfo();

    let backupSummary = {
      format: 'sqlite_enc_v1',
      totalCount: 0,
      verifiedCount: 0,
      latestAt: null,
      latestKind: null,
      latestVerified: null,
      latestSizeBytes: 0,
      weeklyScheduleActive: true,
      weeklyDue: true,
      weeklyCount: 0,
    };
    if (includeDefaults) {
      try {
        const files = listBackupFiles(cfg);
        const verified = files.filter(b => b.verified === true);
        const latest = files[0] || null;
        const weekly = shouldCreateWeeklyBackup(cfg);
        backupSummary = {
          format: 'sqlite_enc_v1',
          totalCount: files.length,
          verifiedCount: verified.length,
          latestAt: latest?.createdAt || null,
          latestKind: latest?.kind || null,
          latestVerified: latest ? latest.verified === true : null,
          latestSizeBytes: Number(latest?.sizeBytes || 0),
          weeklyScheduleActive: true,
          weeklyDue: Boolean(weekly.needed),
          weeklyCount: Number(weekly.latestCount || 0),
        };
      } catch { /* non-fatal backup directory inspection */ }
    }

    return {
      setupMode: Boolean(cfg.setupMode),
      setupLocked: dbSummary.setupLocked,
      configurationLocked: Boolean(dbSummary.setupLocked && !cfg.setupMode),
      appVersion: appMeta.version,
      hasUsers,
      hasEnvFile: cfg.setupDetails?.hasEnvFile ?? true,
      existingEncryptedData: enc.any,
      encryptedSummary: enc,
      encryption: {
        configured: Boolean(hasValidDataKey && hasValidAuthSecret && hasValidBackupKey),
        dataKey: hasValidDataKey,
        authSecret: hasValidAuthSecret,
        backupKey: hasValidBackupKey,
        encryptedRecords: enc,
      },
      backup: backupSummary,
      missingKeys: cfg.setupDetails?.missingKeys || [],
      placeholderKeys: cfg.setupDetails?.placeholderKeys || [],
      invalidKeys: cfg.setupDetails?.invalidKeys || [],
      hasValidDataKey,
      hasValidAuthSecret,
      hasValidBackupKey,
      dbEngine: 'mysql',
      database: dbSummary,
      ...(includeDefaults ? {
        defaults: {
          appUrl: cfg.appOrigin || 'https://bebest.am',
          dbType: 'mysql',
          dbHost,
          dbPort,
          dbName,
          dbUser,
          dbSslCaFile,
          adminEmail: cfg.adminEmail || 'admin@bebest.am',
        },
        legacySqliteAvailable: Boolean(legacySqlite),
        legacySqliteLabel: legacySqlite ? path.basename(legacySqlite) : '',
      } : {}),
    };
  }

  route('GET', '/api/setup/status', { public: true, skipAuth: true, allowDuringSetup: true }, () => {
    if (!cfg.setupMode || cfg.setupLocked) return { setupMode: false };
    const hasUsers = db.isSetupMemory ? Boolean(db.getSeededAdmin()) : Boolean(db.get('SELECT COUNT(*) AS n FROM users')?.n);
    return { setupMode: true, hasUsers };
  });

  route('POST', '/api/setup/bootstrap', { public: true, allowDuringSetup: true }, async ({ res, body, ip, userAgent }) => {
    if (!cfg.setupMode || cfg.setupLocked) throw new HttpError(403, 'Сервер уже настроен', 'SETUP_LOCKED');
    const clean = pickAllowed(body, ['setupToken', 'name', 'email', 'password']);
    const hasUsers = db.isSetupMemory
      ? Boolean(db.getSeededAdmin())
      : Boolean(db.get('SELECT COUNT(*) AS n FROM users')?.n > 0);
    if (hasUsers) throw new HttpError(409, 'Администратор уже существует; выполните вход или сброс по Setup Token');
    if (!verifySetupToken(cfg, clean.setupToken)) {
      db.appendAuditLog({ action: 'system.setup_bootstrap_denied', status: 'denied', ipAddress: ip, userAgent });
      throw new HttpError(403, 'Неверный или просроченный код настройки.');
    }
    const name = str(clean.name || 'Супер Администратор', 'Имя', { required: true, max: 120 });
    const email = emailStr(clean.email);
    const pw = validatePassword(clean.password, 'Пароль', { emailHint: email });
    if (!consumeSetupToken(cfg, clean.setupToken)) throw new HttpError(403, 'Неверный или просроченный код настройки.');
    const pwHash = await hashPassword(pw);
    let createdUser;
    if (db.isSetupMemory) {
      db.setAdmin({ id: 1, name, title: 'Руководитель системы', email, passwordHash: pwHash });
      createdUser = { id: 1, name, title: 'Руководитель системы', email, access: 'super_admin', mfaEnabled: false, mustChangePassword: false };
    } else {
      const nowSql = utcNowSql();
      createdUser = db.tx(() => {
        if (db.get('SELECT 1 FROM users LIMIT 1')) throw new HttpError(409, 'Пользователь уже создан');
        const r = db.run(
          "INSERT INTO users (name, title, email, password_hash, access, must_change_password, created_at, updated_at) VALUES (?, 'Руководитель системы', ?, ?, 'super_admin', 0, ?, ?)",
          name, email, pwHash, nowSql, nowSql
        );
        const id = Number(r.lastInsertRowid);
        db.run(
          "INSERT IGNORE INTO employee_profiles (user_id, department, employment_status, updated_at) VALUES (?, 'IT / Security', 'active', ?)",
          id, nowSql
        );
        return { id, name, title: 'Руководитель системы', email, access: 'super_admin', mfaEnabled: false, mustChangePassword: false };
      });
    }
    const session = issueDirectWebSession(db, cfg, { user: createdUser, ip, userAgent });
    attachWebAuthCookies(res, cfg, session.issued);
    attachDeviceCookie(res, cfg, session.deviceToken);
    db.appendAuditLog({ actorUserId: createdUser.id, actorRole: 'super_admin', action: 'system.setup_bootstrap', targetType: 'user', targetId: createdUser.id, status: 'success', ipAddress: ip, userAgent });
    return { ok: true, user: createdUser, csrfToken: session.issued.csrfToken };
  });

  route('POST', '/api/setup/recover-access', { public: true, allowDuringSetup: true }, async ({ res, body, ip, userAgent }) => {
    const clean = pickAllowed(body, ['setupToken', 'email', 'newPassword']);
    const updatedUser = await recoverSuperAdminAccess(db, cfg, {
      setupToken: clean.setupToken,
      email: clean.email,
      newPassword: clean.newPassword,
      ip,
      userAgent,
    });
    if (updatedUser.mfaEnabled) {
      clearWebAuthCookies(res, cfg);
      return { ok: true, user: updatedUser, mfaRequired: true };
    }
    const session = issueDirectWebSession(db, cfg, { user: updatedUser, ip, userAgent });
    attachWebAuthCookies(res, cfg, session.issued);
    attachDeviceCookie(res, cfg, session.deviceToken);
    return { ok: true, user: updatedUser, csrfToken: session.issued.csrfToken };
  });

  route('GET', '/api/setup/config', { roles: ['super_admin'], allowDuringSetup: true, allowRestricted: true }, () => ({
    ...setupStatusPayload({ includeDefaults: true }),
    smtp: getSmtpStatusSummary(cfg),
  }));

  route('GET', '/api/admin/smtp/status', { roles: ['super_admin'] }, async ({ url }) => {
    const verify = url.searchParams.get('verify') === '1';
    const liveCfg = resolveLiveSmtpConfig(cfg);
    const summary = getSmtpStatusSummary(liveCfg);
    if (!verify) return { smtp: summary };
    if (!summary.ready) {
      return { smtp: summary, verified: false, verifyError: summary.error || 'SMTP is not configured' };
    }
    try {
      const probe = await verifySmtpConnection(liveCfg);
      return { smtp: summary, verified: true, probe };
    } catch (err) {
      return { smtp: summary, verified: false, verifyError: String(err?.message || 'SMTP verification failed').slice(0, 240) };
    }
  });

  route('POST', '/api/admin/smtp/test', { roles: ['super_admin'] }, async ({ user, body, ip, userAgent }) => {
    const clean = pickAllowed(body || {}, ['to']);
    const targetEmail = clean.to ? emailStr(clean.to) : emailStr(user.email);
    const liveCfg = resolveLiveSmtpConfig(cfg);
    if (!isMailConfigured(liveCfg)) {
      throw new HttpError(503, 'SMTP не настроен (проверьте SMTP_HOST, SMTP_USER, SMTP_PASSWORD и SMTP_FROM_EMAIL в shared/.env).', 'SMTP_NOT_CONFIGURED');
    }
    const mailMsg = renderTestSmtpEmail({ platformUrl: liveCfg.appOrigin || 'https://bebest.am' });
    try {
      await sendMail(liveCfg, { to: targetEmail, subject: mailMsg.subject, text: mailMsg.text, html: mailMsg.html });
      db.appendAuditLog({
        actorUserId: user.id,
        actorRole: user.access,
        action: 'smtp.test_email',
        targetType: 'system',
        status: 'success',
        ipAddress: ip,
        userAgent,
        details: { host: liveCfg.smtp.host, port: liveCfg.smtp.port, security: liveCfg.smtp.security },
      });
      return { ok: true, to: targetEmail, host: liveCfg.smtp.host, port: liveCfg.smtp.port, security: liveCfg.smtp.security };
    } catch (err) {
      const safeErr = String(err?.message || 'SMTP test delivery failed').replace(/[\r\n]+/g, ' ').slice(0, 240);
      db.appendAuditLog({
        actorUserId: user.id,
        actorRole: user.access,
        action: 'smtp.test_email',
        targetType: 'system',
        status: 'failure',
        ipAddress: ip,
        userAgent,
        details: { host: liveCfg.smtp?.host || '', error: safeErr },
      });
      throw new HttpError(502, `Не удалось отправить тестовое письмо: ${safeErr}`, 'SMTP_DELIVERY_FAILED');
    }
  });

  route('POST', '/api/setup/test-db', { roles: ['super_admin'], allowDuringSetup: true, allowRestricted: true }, async ({ body }) => {
    const clean = pickAllowed(body, ['dbType', 'dbHost', 'dbPort', 'dbName', 'dbUser', 'dbPassword', 'dbSslCaFile']);
    return testDatabaseConnection(cfg, clean, db);
  });

  route('POST', '/api/setup/save', { roles: ['super_admin'], allowDuringSetup: true, allowRestricted: true }, async ({ res, auth, user, body, ip, userAgent }) => {
    const wasSetupMode = Boolean(cfg.setupMode);
    if (!wasSetupMode && auth.mfaRestricted) {
      throw new HttpError(403, 'Для изменения настроек системы сначала завершите настройку 2FA', 'MFA_SETUP_REQUIRED');
    }
    const clean = pickAllowed(body, [
      'appUrl', 'adminEmail', 'adminPassword', 'currentPassword',
      'dbType', 'dbHost', 'dbPort', 'dbName', 'dbUser', 'dbPassword', 'dbSslCaFile',
      'dataEncryptionKey', 'authTokenSecret', 'backupEncryptionKey', 'confirmNewKeysOnEncryptedDb',
      'confirmSystemSettingsChange', 'migrateToMysql', 'sqlitePath', 'conflictMode',
    ]);
    if (!cfg.setupMode) {
      if (clean.confirmSystemSettingsChange !== true) {
        db.appendAuditLog({
          actorUserId: user.id,
          actorRole: user.access,
          action: 'system.db_config_change_denied',
          targetType: 'system',
          status: 'denied',
          ipAddress: ip,
          userAgent,
          details: { reason: 'missing_confirmation' },
        });
        throw new HttpError(400, 'Конфигурация базы данных уже закреплена. Подтвердите изменение действия Super Admin.');
      }
      const userRow = db.get('SELECT password_hash FROM users WHERE id = ?', user.id);
      const pwValid = await verifyPassword(String(clean.currentPassword || ''), userRow?.password_hash || '');
      if (!pwValid?.valid) {
        db.appendAuditLog({
          actorUserId: user.id,
          actorRole: user.access,
          action: 'system.db_config_change_denied',
          targetType: 'system',
          status: 'denied',
          ipAddress: ip,
          userAgent,
          details: { reason: 'invalid_current_password' },
        });
        throw new HttpError(403, 'Для изменения закреплённой конфигурации БД введите действующий пароль Super Admin');
      }
    }

    const result = await applySetupConfiguration(db, cfg, clean, {
      actorUserId: user.id,
      ip,
      userAgent,
    });

    try {
      try { result._liveMysqlDb?.close(); } catch { /* ignore */ }
      if (activateConfiguredDatabase) {
        activateConfiguredDatabase(result.validatedCfg);
      }
    } catch (err) {
      try { result._liveMysqlDb?.close(); } catch { /* ignore */ }
      throw err;
    }

    const sessionUser = result.adminUser || user;
    let nextCsrf = createCsrfToken(auth.sessionId, cfg.authSecret);
    let mfaSetupRequired = false;
    let requiresLogin = false;
    if (auth.authType === 'cookie' && db.isConnected()) {
      if (sessionUser.mfaEnabled && wasSetupMode && auth.mfaRestricted) {
        clearWebAuthCookies(res, cfg);
        nextCsrf = '';
        requiresLogin = true;
      } else {
        const restricted = !sessionUser.mfaEnabled && needsMfaEnrollment(cfg, sessionUser);
        mfaSetupRequired = Boolean(restricted);
        const nextSess = issueDirectWebSession(db, cfg, { user: sessionUser, ip, userAgent, restricted });
        attachWebAuthCookies(res, cfg, nextSess.issued);
        if (!restricted && nextSess.deviceToken) attachDeviceCookie(res, cfg, nextSess.deviceToken);
        nextCsrf = nextSess.issued.csrfToken;
      }
    }

    clearSetupArtifacts(cfg);
    return {
      ok: result.ok,
      dbType: result.dbType,
      setupLocked: result.setupLocked,
      setupCompleted: result.setupCompleted,
      schemaVersion: result.schemaVersion,
      serverVersion: result.serverVersion,
      restartScheduled: result.restartScheduled,
      migrated: result.migrated,
      keySources: result.keySources,
      csrfToken: nextCsrf,
      ...(mfaSetupRequired ? { mfaSetupRequired: true } : {}),
      ...(requiresLogin ? { requiresLogin: true } : {}),
    };
  });

  route('POST', '/api/setup/migrate-sqlite', { roles: ['super_admin'], allowDuringSetup: true }, async ({ user, body, ip, userAgent }) => {
    if (db.isSetupMemory || !db.isConnected()) {
      throw new HttpError(400, 'Сначала сохраните и активируйте подключение к MySQL/MariaDB');
    }
    const clean = pickAllowed(body || {}, ['sqlitePath', 'dryRun', 'conflictMode', 'confirmRecovery', 'currentPassword']);
    const conflictMode = oneOf(clean.conflictMode, ['fail', 'skip', 'overwrite'], 'fail', 'Режим конфликтов');
    const dryRun = clean.dryRun !== false;
    if (!cfg.setupMode && !dryRun) {
      if (clean.confirmRecovery !== true) {
        db.appendAuditLog({
          actorUserId: user.id,
          actorRole: user.access,
          action: 'migration.sqlite_recovery_denied',
          targetType: 'system',
          status: 'denied',
          ipAddress: ip,
          userAgent,
          details: { reason: 'missing_recovery_confirmation' },
        });
        throw new HttpError(400, 'Импорт из SQLite после настройки разрешён только как операция восстановления (confirmRecovery).');
      }
      const userRow = db.get('SELECT password_hash FROM users WHERE id = ?', user.id);
      const pwValid = await verifyPassword(String(clean.currentPassword || ''), userRow?.password_hash || '');
      if (!pwValid?.valid) {
        db.appendAuditLog({
          actorUserId: user.id,
          actorRole: user.access,
          action: 'migration.sqlite_recovery_denied',
          targetType: 'system',
          status: 'denied',
          ipAddress: ip,
          userAgent,
          details: { reason: 'invalid_current_password' },
        });
        throw new HttpError(403, 'Для операции восстановления требуется действующий пароль главного администратора');
      }
    }
    let sourcePath = legacySqliteCandidatePath(cfg);
    if (clean.sqlitePath) {
      const requested = path.resolve(str(clean.sqlitePath, 'Путь к SQLite файлу', { max: 512 }));
      const inAllowedRoot = isSubpath(requested, cfg.dataRoot) || (cfg.sharedDir && isSubpath(requested, cfg.sharedDir));
      if (!inAllowedRoot && !cfg.isTest) {
        throw new HttpError(403, 'Разрешена миграция только из каталога данных приложения (shared/data)');
      }
      sourcePath = requested;
    }
    if (!sourcePath || !fs.existsSync(sourcePath)) {
      throw new HttpError(404, 'Резервный или legacy файл SQLite (smarttech.db) не найден');
    }

    const report = migrateSqliteToMysql(sourcePath, db, cfg, { dryRun, conflictMode });
    if (!dryRun) {
      const nowSql = utcNowSql();
      const summaryJson = JSON.stringify({
        source: path.basename(sourcePath),
        importedRows: report.totalInserted || 0,
        updatedRows: report.totalUpdated || 0,
        skippedRows: report.totalSkipped || 0,
        conflictsCount: report.conflicts?.length || 0,
        verifiedTables: report.verifiedTables || 0,
        at: new Date().toISOString(),
      });
      db.run(
        `UPDATE system_settings
         SET last_migrated_at = ?, last_migration_summary = ?, setup_locked = 1, updated_at = ?
         WHERE id = 1`,
        nowSql, summaryJson, nowSql
      );
      clearSetupArtifacts(cfg);
      db.appendAuditLog({
        actorUserId: user.id,
        actorRole: user.access,
        action: 'migration.sqlite_to_mysql',
        targetType: 'system',
        targetId: cfg.mysqlConfig?.database || 'mysql',
        status: 'success',
        ipAddress: ip,
        userAgent,
        details: {
          dryRun: false,
          conflictMode,
          inserted: report.totalInserted,
          updated: report.totalUpdated,
          skipped: report.totalSkipped,
        },
      });
    }
    return {
      ok: report.ok !== false,
      dryRun,
      conflictMode,
      ...report,
    };
  });

  route('GET', '/api/mobile/version', { public: true }, ({ url }) => {
    const platform = url.searchParams.get('platform');
    const installed = url.searchParams.get('version');
    if (!['android', 'ios'].includes(platform) || !SEMVER_RE.test(installed || '')) {
      throw new HttpError(400, 'Invalid platform or version');
    }
    const mobileInfo = resolveMobileConfig();
    const policy = mobileInfo[platform];
    return {
      ...policy,
      updateAvailable: compareSemver(policy.latest, installed) > 0,
      required: compareSemver(policy.minimum, installed) > 0,
    };
  });

  route('GET', '/api/mobile/info', { public: true }, () => {
    return resolveMobileConfig();
  });

  function buildWorkerEnv(deploymentRoot, sharedDir, repoRoot) {
    const execDir = path.dirname(process.execPath);
    let realExecDir = execDir;
    try { realExecDir = path.dirname(fs.realpathSync(process.execPath)); } catch { /* ignore */ }
    let savedNodeDir = '';
    if (sharedDir) {
      try {
        const nodePathFile = path.join(sharedDir, 'node.path');
        if (fs.existsSync(nodePathFile)) {
          const savedBin = fs.readFileSync(nodePathFile, 'utf8').trim();
          if (savedBin) savedNodeDir = path.dirname(savedBin);
        }
      } catch { /* ignore */ }
    }
    const pathParts = [
      savedNodeDir,
      execDir,
      realExecDir,
      ...(process.env.PATH ? process.env.PATH.split(path.delimiter) : []),
      ...(process.platform === 'win32' ? [] : ['/usr/local/bin', '/usr/bin', '/bin']),
    ].filter(Boolean);
    return {
      ...process.env,
      HOME: process.env.HOME || os.homedir(),
      PATH: [...new Set(pathParts)].join(path.delimiter),
      SMARTTECH_ROOT: deploymentRoot,
      ...(repoRoot ? { SMARTTECH_REPO: repoRoot } : {}),
    };
  }

  function openWorkerLogFd(sharedDir) {
    if (!sharedDir) return null;
    try {
      const logsDir = path.join(sharedDir, 'logs');
      fs.mkdirSync(logsDir, { recursive: true, mode: 0o700 });
      const logPath = path.join(logsDir, 'worker.log');
      try {
        const st = fs.statSync(logPath);
        if (st.size > 512 * 1024) {
          const tail = fs.readFileSync(logPath);
          fs.writeFileSync(logPath, tail.subarray(Math.max(0, tail.length - 128 * 1024)), { mode: 0o600 });
        }
      } catch { /* log file does not exist yet */ }
      return fs.openSync(logPath, 'a', 0o600);
    } catch {
      return null;
    }
  }

  function triggerDeploymentWorker(mode = 'cron') {
    if (!cfg.deploymentRoot || process.env.SMARTTECH_DISABLE_AUTO_WORKER === '1') return false;
    // Only spawn detached deployment worker when running under an actual releases/shared deployment root.
    if (!fs.existsSync(path.join(cfg.deploymentRoot, 'shared')) || !fs.existsSync(path.join(cfg.deploymentRoot, 'releases'))) {
      return false;
    }
    if (!['cron', 'sync', 'recover'].includes(mode)) return false;
    const workerCandidates = [
      path.join(cfg.appRoot, 'scripts', 'worker.mjs'),
      cfg.repoRoot ? path.join(cfg.repoRoot, 'scripts', 'worker.mjs') : '',
    ].filter(Boolean);
    const workerScript = workerCandidates.find(p => fs.existsSync(p));
    if (!workerScript) return false;
    const sharedDir = cfg.sharedDir || path.join(cfg.deploymentRoot, 'shared');
    const logFd = openWorkerLogFd(sharedDir);
    try {
      const child = spawn(process.execPath, [workerScript, mode, cfg.deploymentRoot], {
        cwd: cfg.deploymentRoot,
        env: buildWorkerEnv(cfg.deploymentRoot, sharedDir, cfg.repoRoot),
        detached: true,
        stdio: logFd !== null ? ['ignore', logFd, logFd] : 'ignore',
        shell: false,
        windowsHide: true,
      });
      child.on('error', err => {
        console.error(`[WORKER SPAWN ERROR] mode=${mode}: ${err.message}`);
      });
      child.unref();
      return true;
    } catch (err) {
      console.error(`[WORKER SPAWN ERROR] mode=${mode}: ${err.message}`);
      return false;
    } finally {
      if (logFd !== null) {
        try { fs.closeSync(logFd); } catch { /* ignore */ }
      }
    }
  }

  async function triggerAutoUpdateSweep({ allowInTest = false } = {}) {
    if ((!allowInTest && cfg.isTest) || cfg.setupMode || !cfg.deploymentRoot || process.env.SMARTTECH_DISABLE_AUTO_WORKER === '1') {
      return { triggered: false, reason: 'disabled' };
    }
    if (!fs.existsSync(path.join(cfg.deploymentRoot, 'shared')) || !fs.existsSync(path.join(cfg.deploymentRoot, 'releases'))) {
      return { triggered: false, reason: 'not_managed' };
    }
    const opsMod = await loadOpsModule().catch(() => null);
    if (!opsMod) return { triggered: false, reason: 'no_ops_module' };
    const sharedDir = cfg.sharedDir || path.join(cfg.deploymentRoot, 'shared');
    let shouldTrigger = false;
    let triggerReason = 'not_due';
    const opsDb = opsMod.openOperations(sharedDir);
    try {
      const running = opsDb.prepare("SELECT id, created FROM jobs WHERE state='running' ORDER BY id DESC LIMIT 1").get();
      if (running) {
        const createdIso = opsMod.isoUtc(running.created);
        const ageMs = createdIso ? Date.now() - Date.parse(createdIso) : 0;
        if (ageMs < 15 * 60_000) {
          return { triggered: false, reason: 'running' };
        }
        shouldTrigger = true;
        triggerReason = 'recover_stale_running';
      } else {
        const queued = opsDb.prepare("SELECT id FROM jobs WHERE state='queued' LIMIT 1").get();
        if (queued) {
          shouldTrigger = true;
          triggerReason = 'queued_job';
        } else {
          const autoCfg = opsMod.getAutoUpdateSettings(opsDb);
          if (!autoCfg.enabled) {
            return { triggered: false, reason: 'auto_update_disabled' };
          }
          const due = opsMod.autoUpdateScheduleDue(autoCfg);
          if (due.checkDue) {
            shouldTrigger = true;
            triggerReason = 'check_due';
          } else if (due.installDue) {
            const st = opsMod.statusOf(opsDb);
            const hasWork = Boolean(st.available || (autoCfg.syncGit && st.git?.updateAvailable));
            const quarantined = isReleaseQuarantined(st.failedRelease, st.latest);
            if (hasWork && !quarantined) {
              shouldTrigger = true;
              triggerReason = 'install_due';
            }
          }
        }
      }
    } finally {
      opsDb.close();
    }
    if (!shouldTrigger) return { triggered: false, reason: triggerReason };
    const triggered = triggerDeploymentWorker('cron');
    return { triggered, reason: triggerReason };
  }

  function resolveWorkerRepoAndToken(sharedDir) {
    const wPath = path.join(sharedDir, 'worker.env');
    const wEnv = fs.existsSync(wPath) ? parseEnv(fs.readFileSync(wPath, 'utf8')) : {};
    return {
      repo: wEnv.GITHUB_REPOSITORY || process.env.GITHUB_REPOSITORY || 'RoyalArm001/smarttech-pm',
      token: wEnv.GITHUB_TOKEN || '',
    };
  }

  function expireStaleDeploymentJobs(opsDb, opsMod, staleMs = 15 * 60_000) {
    try {
      const pending = opsDb.prepare("SELECT id, created FROM jobs WHERE state IN ('queued','running')").all();
      const now = Date.now();
      for (const job of pending) {
        const createdIso = opsMod.isoUtc(job.created);
        const ageMs = createdIso ? (now - Date.parse(createdIso)) : 0;
        if (ageMs >= staleMs) {
          opsDb.prepare(
            "UPDATE jobs SET state = 'failed', progress = 0, step = ?, finished = CURRENT_TIMESTAMP WHERE id = ? AND state IN ('queued','running')"
          ).run('Операция превысила время ожидания (воркер не ответил)', job.id);
        }
      }
    } catch { /* ignore stale job cleanup errors */ }
  }

  async function runInlineRemoteUpdateCheck(opsDb, opsMod) {
    const sharedDir = cfg.sharedDir || cfg.dataRoot;
    const { repo, token } = resolveWorkerRepoAndToken(sharedDir);
    const nowIso = new Date().toISOString();
    let gitInfo = null;
    let errorInfo = null;
    const relMod = typeof opts.githubSourceFactory === 'function'
      ? { githubSource: opts.githubSourceFactory }
      : (cfg.isTest ? null : await loadReleaseModule().catch(() => null));

    const gitPromise = (async () => {
      if (!cfg.repoRoot) return null;
      const gitMod = await loadGitModule().catch(() => null);
      if (!gitMod?.inspectGitRepository) return null;
      return gitMod.inspectGitRepository(cfg.repoRoot, { fetch: !cfg.isTest }).catch(() => null);
    })();

    const ghPromise = (async () => {
      if (cfg.isTest && typeof opts.githubSourceFactory !== 'function') {
        return { error: null, latest: opsMod.setting(opsDb, 'latest') || null, skippedInTest: true };
      }
      if (!relMod?.githubSource) {
        return { error: { message: 'Модуль проверки релизов недоступен', code: 'NO_RELEASE_MODULE', at: nowIso }, latest: null };
      }
      try {
        const latest = await relMod.githubSource(repo, token).latest();
        return { error: null, latest };
      } catch (err) {
        const rawMsg = String(err?.message || 'Remote update check failed');
        const friendlyMsg = err?.code === 'GITHUB_HTTP_404'
          ? 'Стабильный релиз Smart Tech PM на GitHub пока не опубликован (HTTP 404)'
          : sanitizeErrorMessage(rawMsg, 260);
        return { error: { message: friendlyMsg, code: String(err?.code || 'REMOTE_CHECK_FAILED'), at: nowIso }, latest: null };
      }
    })();

    const [gitRes, ghRes] = await Promise.all([gitPromise, ghPromise]);
    gitInfo = gitRes;
    if (gitInfo) opsMod.save(opsDb, 'git', gitInfo);
    if (ghRes.latest) {
      opsMod.save(opsDb, 'latest', { ...ghRes.latest, checkedAt: nowIso });
      opsMod.save(opsDb, 'checkedAt', nowIso);
      opsMod.saveAutoUpdateSettings(opsDb, { lastCheckAt: nowIso });
      opsMod.save(opsDb, 'remoteCheckError', null);
    } else {
      errorInfo = ghRes.error;
      opsMod.save(opsDb, 'checkedAt', nowIso);
      opsMod.saveAutoUpdateSettings(opsDb, { lastCheckAt: nowIso });
      opsMod.save(opsDb, 'remoteCheckError', errorInfo);
    }
    return { status: opsMod.statusOf(opsDb), git: gitInfo, error: errorInfo };
  }

  /* ---------- Cross-Platform App Downloads (Windows / macOS / Linux / Android / PWA) ---------- */
  const appReleaseCache = new Map();
  const appRootDir = cfg.appRoot || path.resolve(PUBLIC_DIR, '..');

  function readAppPackageVersions() {
    let winVer = '2.8';
    try {
      const csproj = path.join(appRootDir, 'desktop/windows/MailBebest.csproj');
      if (fs.existsSync(csproj)) {
        const m = fs.readFileSync(csproj, 'utf8').match(/<Version>([^<]+)<\/Version>/i);
        if (m) winVer = formatDisplayVersion(m[1]) || winVer;
      }
    } catch { /* ignore */ }
    let macVer = formatDisplayVersion(cfg.appVersion) || '2.8';
    try {
      const plist = path.join(appRootDir, 'desktop/mac/Info.plist');
      if (fs.existsSync(plist)) {
        const m = fs.readFileSync(plist, 'utf8').match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/i);
        if (m) macVer = formatDisplayVersion(m[1]) || macVer;
      }
    } catch { /* ignore */ }
    let linuxVer = formatDisplayVersion(cfg.appVersion) || '2.8';
    try {
      const verFile = path.join(appRootDir, 'desktop/linux/VERSION');
      if (fs.existsSync(verFile)) {
        linuxVer = formatDisplayVersion(fs.readFileSync(verFile, 'utf8').trim()) || linuxVer;
      }
    } catch { /* ignore */ }
    let androidVer = '2.9';
    try {
      const am = path.join(appRootDir, 'mobile/mail-android/AndroidManifest.xml');
      if (fs.existsSync(am)) {
        const m = fs.readFileSync(am, 'utf8').match(/android:versionName="([^"]+)"/i);
        if (m) androidVer = formatDisplayVersion(m[1]) || androidVer;
      }
    } catch { /* ignore */ }
    return { winVer, macVer, linuxVer, androidVer };
  }

  function findLocalPlatformInstaller(kind, variant = 'default') {
    const sharedDl = cfg.sharedDir ? path.join(cfg.sharedDir, 'downloads') : '';
    const pubDl = path.join(PUBLIC_DIR, 'downloads');
    const distPubDl = path.join(DIST_PUBLIC_DIR, 'downloads');
    if (kind === 'windows') {
      const targetName = 'BebestPM-win.msi';
      const candidates = [
        sharedDl ? path.join(sharedDl, targetName) : '',
        path.join(appRootDir, 'dist/windows', targetName),
        path.join(pubDl, targetName),
        path.join(distPubDl, targetName),
      ].filter(Boolean);
      for (const filePath of candidates) {
        try {
          const st = fs.statSync(filePath);
          if (st.isFile() && st.size > 0) {
            let version = readAppPackageVersions().winVer;
            try {
              const idxPath = path.join(path.dirname(filePath), 'releases.win.json');
              if (fs.existsSync(idxPath)) {
                const j = JSON.parse(fs.readFileSync(idxPath, 'utf8'));
                if (j?.Assets?.[0]?.Version) version = formatDisplayVersion(j.Assets[0].Version) || version;
              }
            } catch { /* ignore */ }
            return {
              kind: 'windows',
              localPath: filePath,
              filename: path.basename(filePath),
              sizeBytes: st.size,
              version,
              contentType: 'application/x-msi',
              source: 'local',
            };
          }
        } catch { /* continue */ }
      }
      return null;
    }

    if (kind === 'mac') {
      const candidates = [];
      for (const targetName of ['BebestPM-mac.dmg', 'BebestPM.dmg', 'BebestPM-mac.zip']) {
        if (sharedDl) candidates.push(path.join(sharedDl, targetName));
        candidates.push(path.join(appRootDir, 'dist/mac', targetName));
        candidates.push(path.join(pubDl, targetName));
        candidates.push(path.join(distPubDl, targetName));
      }
      for (const filePath of candidates) {
        try {
          const st = fs.statSync(filePath);
          if (st.isFile() && st.size > 0) {
            let version = readAppPackageVersions().macVer;
            try {
              const idxPath = path.join(path.dirname(filePath), 'releases.mac.json');
              if (fs.existsSync(idxPath)) {
                const j = JSON.parse(fs.readFileSync(idxPath, 'utf8'));
                if (j?.version) version = formatDisplayVersion(j.version) || version;
              }
            } catch { /* ignore */ }
            return {
              kind: 'mac',
              localPath: filePath,
              filename: path.basename(filePath),
              sizeBytes: st.size,
              version,
              contentType: filePath.endsWith('.zip') ? 'application/zip' : 'application/x-apple-diskimage',
              source: 'local',
            };
          }
        } catch { /* continue */ }
      }
      return null;
    }

    if (kind === 'linux') {
      const candidates = [];
      for (const targetName of ['BebestPM-linux.deb', 'BebestPM-linux.AppImage', 'BebestPM-linux.tar.gz']) {
        if (sharedDl) candidates.push(path.join(sharedDl, targetName));
        candidates.push(path.join(appRootDir, 'dist/linux', targetName));
        candidates.push(path.join(pubDl, targetName));
        candidates.push(path.join(distPubDl, targetName));
      }
      for (const filePath of candidates) {
        try {
          const st = fs.statSync(filePath);
          if (st.isFile() && st.size > 0) {
            let version = readAppPackageVersions().linuxVer;
            try {
              const idxPath = path.join(path.dirname(filePath), 'releases.linux.json');
              if (fs.existsSync(idxPath)) {
                const j = JSON.parse(fs.readFileSync(idxPath, 'utf8'));
                if (j?.version) version = formatDisplayVersion(j.version) || version;
              }
            } catch { /* ignore */ }
            return {
              kind: 'linux',
              localPath: filePath,
              filename: path.basename(filePath),
              sizeBytes: st.size,
              version,
              contentType: filePath.endsWith('.deb')
                ? 'application/vnd.debian.binary-package'
                : 'application/octet-stream',
              source: 'local',
            };
          }
        } catch { /* continue */ }
      }
      return null;
    }

    if (kind === 'android') {
      const releaseDir = path.join(appRootDir, 'dist/android/release');
      let releaseMeta = null;
      try {
        releaseMeta = JSON.parse(fs.readFileSync(path.join(releaseDir, 'mail-android.json'), 'utf8'));
      } catch { /* optional release metadata */ }
      const candidates = [
        sharedDl ? path.join(sharedDl, 'BebestPM.apk') : '',
        path.join(appRootDir, 'dist/android/BebestPM.apk'),
        path.join(pubDl, 'BebestPM.apk'),
        path.join(distPubDl, 'BebestPM.apk'),
      ].filter(Boolean);
      for (const filePath of candidates) {
        try {
          const st = fs.statSync(filePath);
          if (st.isFile() && st.size > 0) {
            const version = formatDisplayVersion(releaseMeta?.versionName) || readAppPackageVersions().androidVer;
            return {
              kind: 'android',
              localPath: filePath,
              filename: path.basename(filePath),
              sizeBytes: st.size,
              version,
              contentType: 'application/vnd.android.package-archive',
              source: 'local',
            };
          }
        } catch { /* continue */ }
      }
      return null;
    }
    return null;
  }

  async function resolveRemotePlatformInstaller(kind, variant = 'default') {
    const tagByKind = {
      windows: 'mail-windows',
      mac: 'mail-mac',
      linux: 'mail-linux',
      android: 'mail-android',
    };
    const tag = tagByKind[kind] || 'mail-android';
    const vers = readAppPackageVersions();
    const fallbackVer = kind === 'windows'
      ? vers.winVer
      : (kind === 'mac' ? vers.macVer : (kind === 'linux' ? vers.linuxVer : vers.androidVer));
    const defaultName = kind === 'windows'
      ? 'BebestPM-win.msi'
      : (kind === 'mac' ? 'BebestPM-mac.dmg' : (kind === 'linux' ? 'BebestPM-linux.deb' : 'BebestPM.apk'));
    const envUrl = kind === 'windows'
      ? (variant === 'msi' ? process.env.MAIL_WINDOWS_MSI_URL : process.env.MAIL_WINDOWS_DOWNLOAD_URL)
      : (kind === 'mac'
        ? process.env.MAC_DOWNLOAD_URL
        : (kind === 'linux' ? process.env.LINUX_DOWNLOAD_URL : process.env.ANDROID_DOWNLOAD_URL));
    if (envUrl) {
      try {
        const cleanUrl = validateHttpsUrl(envUrl);
        if (cleanUrl) {
          return {
            kind,
            redirectUrl: cleanUrl,
            filename: defaultName,
            sizeBytes: null,
            version: fallbackVer,
            source: 'configured',
          };
        }
      } catch { /* ignore invalid override */ }
    }

    if (typeof opts.appReleaseResolver === 'function') {
      return opts.appReleaseResolver(kind, tag, variant);
    }
    if (cfg.isTest) return null;

    const cacheKey = `${kind}:${variant}`;
    const cached = appReleaseCache.get(cacheKey);
    if (cached && (Date.now() - cached.ts) < 10 * 60_000) return cached.value;

    const { repo, token } = resolveWorkerRepoAndToken(cfg.sharedDir || cfg.dataRoot);
    let resolved = null;
    try {
      const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'SmartTechPM-Apps' };
      if (token) headers.Authorization = `Bearer ${token}`;
      const r = await fetch(`https://api.github.com/repos/${repo}/releases/tags/${tag}`, {
        headers,
        signal: AbortSignal.timeout(8000),
      });
      if (r.ok) {
        const rel = await r.json();
        const assets = Array.isArray(rel?.assets) ? rel.assets.filter(a => a?.state === 'uploaded' && a?.browser_download_url) : [];
        let picked = null;
        let version = fallbackVer;
        if (kind === 'windows') {
          picked = assets.find(a => a.name === 'BebestPM-win.msi');
          const nupkg = assets.sort((a,b) => b.name.localeCompare(a.name, 'en', { numeric: true })).find(a => /^MailBebest-([0-9]+\.[0-9]+)(?:\.[0-9]+)?-full\.nupkg$/i.test(a.name || ''));
          if (nupkg) {
            const nm = String(nupkg.name).match(/^MailBebest-([0-9]+\.[0-9]+)/i);
            if (nm) version = nm[1];
          }
        } else if (kind === 'mac') {
          picked = assets.find(a => a.name === 'BebestPM-mac.dmg')
            || assets.find(a => /^BebestPM-.*\.(?:dmg|zip)$/i.test(a.name || ''));
        } else if (kind === 'linux') {
          picked = assets.find(a => a.name === 'BebestPM-linux.deb')
            || assets.find(a => /^BebestPM-.*\.(?:deb|AppImage|tar\.gz)$/i.test(a.name || ''));
        } else {
          // Preserve the original Android update URL for devices already on the legacy channel.
          picked = assets.filter(a => /^MailBebest-V[1-9]\d*\.\d\.apk$/.test(a.name || ''))
            .filter(a => a.name.localeCompare('MailBebest-V2.7.apk', 'en', { numeric: true }) >= 0)
            .sort((a, b) => b.name.localeCompare(a.name, 'en', { numeric: true }))[0] || null;
        }
        if (picked) {
          const vm = String(picked.name || '').match(/V([0-9]+\.[0-9])/i);
          if (vm) version = vm[1];
          resolved = {
            kind,
            redirectUrl: picked.browser_download_url,
            filename: picked.name,
            sizeBytes: Number(picked.size || 0) || null,
            version,
            source: 'github',
          };
        }
      } else {
        await r.body?.cancel();
      }
    } catch { /* offline or timeout */ }
    appReleaseCache.set(cacheKey, { ts: Date.now(), value: resolved });
    return resolved;
  }

  async function resolvePlatformInstaller(kind, variant = 'default') {
    return findLocalPlatformInstaller(kind, variant) || await resolveRemotePlatformInstaller(kind, variant);
  }

  function sendPlatformInstaller(res, info) {
    if (!info) throw new HttpError(404, 'Установщик приложения пока не опубликован');
    if (info.localPath) {
      res.writeHead(200, {
        'Content-Type': info.contentType,
        'Content-Length': String(info.sizeBytes),
        'Content-Disposition': `attachment; filename="${info.filename}"`,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      });
      const stream = fs.createReadStream(info.localPath);
      stream.on('error', () => {
        if (!res.writableEnded) res.end();
      });
      stream.pipe(res);
      return RAW_RESPONSE;
    }
    res.writeHead(302, {
      Location: info.redirectUrl,
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'no-store',
    });
    res.end();
    return RAW_RESPONSE;
  }

  route('GET', '/api/apps/downloads', {}, async () => {
    const [win, mac, linux, android] = await Promise.all([
      resolvePlatformInstaller('windows', 'msi').catch(() => null),
      resolvePlatformInstaller('mac').catch(() => null),
      resolvePlatformInstaller('linux').catch(() => null),
      resolvePlatformInstaller('android').catch(() => null),
    ]);
    const vers = readAppPackageVersions();
    return {
      product: 'Bebest PM',
      modules: ['Bebest PM', 'Mail Bebest'],
      windows: {
        available: Boolean(win),
        version: win?.version || vers.winVer,
        filename: 'BebestPM-win.msi',
        sizeBytes: win?.sizeBytes || null,
        source: win?.source || null,
        downloadUrl: '/api/apps/windows/download',
        msiAvailable: Boolean(win),
        msiFilename: 'BebestPM-win.msi',
        msiSizeBytes: win?.sizeBytes || null,
        msiDownloadUrl: win ? '/api/apps/windows/download?format=msi' : null,
        installLocation: 'Program Files',
      },
      mac: {
        available: Boolean(mac),
        version: mac?.version || vers.macVer,
        filename: mac?.filename || 'BebestPM-mac.dmg',
        sizeBytes: mac?.sizeBytes || null,
        source: mac?.source || null,
        downloadUrl: '/api/apps/mac/download',
      },
      linux: {
        available: Boolean(linux),
        version: linux?.version || vers.linuxVer,
        filename: linux?.filename || 'BebestPM-linux.deb',
        sizeBytes: linux?.sizeBytes || null,
        source: linux?.source || null,
        downloadUrl: '/api/apps/linux/download',
      },
      android: {
        available: Boolean(android),
        version: android?.version || vers.androidVer,
        filename: 'BebestPM.apk',
        sizeBytes: android?.sizeBytes || null,
        source: android?.source || null,
        downloadUrl: '/api/apps/android/download',
      },
      pwa: {
        version: formatDisplayVersion(cfg.appVersion),
        smartTechUrl: '/',
        mailUrl: '/mail',
      },
    };
  });

  route('GET', '/api/apps/windows/download', {}, async ({ user, url, res, ip, userAgent }) => {
    const info = await resolvePlatformInstaller('windows', 'msi');
    if (info) {
      db.appendAuditLog({
        actorUserId: user.id,
        actorRole: user.access,
        action: 'app.download_windows',
        targetType: 'app_package',
        targetId: info.filename,
        status: 'success',
        ipAddress: ip,
        userAgent,
      });
    }
    return sendPlatformInstaller(res, info);
  });

  route('GET', '/api/apps/mac/download', {}, async ({ user, res, ip, userAgent }) => {
    const info = await resolvePlatformInstaller('mac');
    if (info) {
      db.appendAuditLog({
        actorUserId: user.id,
        actorRole: user.access,
        action: 'app.download_mac',
        targetType: 'app_package',
        targetId: info.filename,
        status: 'success',
        ipAddress: ip,
        userAgent,
      });
    }
    return sendPlatformInstaller(res, info);
  });

  route('GET', '/api/apps/linux/download', {}, async ({ user, res, ip, userAgent }) => {
    const info = await resolvePlatformInstaller('linux');
    if (info) {
      db.appendAuditLog({
        actorUserId: user.id,
        actorRole: user.access,
        action: 'app.download_linux',
        targetType: 'app_package',
        targetId: info.filename,
        status: 'success',
        ipAddress: ip,
        userAgent,
      });
    }
    return sendPlatformInstaller(res, info);
  });

  route('GET', '/api/apps/android/download', {}, async ({ user, res, ip, userAgent }) => {
    const info = await resolvePlatformInstaller('android');
    if (info) {
      db.appendAuditLog({
        actorUserId: user.id,
        actorRole: user.access,
        action: 'app.download_android',
        targetType: 'app_package',
        targetId: info.filename,
        status: 'success',
        ipAddress: ip,
        userAgent,
      });
    }
    return sendPlatformInstaller(res, info);
  });

  route('GET', '/api/system', { roles: ['super_admin'] }, async () => {
    const opsMod = await loadOpsModule();
    if (!opsMod) throw new HttpError(503, 'Deployment operations module is not installed in this branch');
    const opsDb = opsMod.openOperations(cfg.sharedDir || cfg.dataRoot);
    let status;
    let remoteCheckError = null;
    try {
      expireStaleDeploymentJobs(opsDb, opsMod);
      status = opsMod.statusOf(opsDb);
      remoteCheckError = opsMod.setting(opsDb, 'remoteCheckError');
    } finally { opsDb.close(); }
    // Inspecting the checkout spawns git and may take seconds: do it after the operations DB is closed,
    // so a page poll never keeps operations.db open while the worker or shutdown needs it.
    if (!status.git && cfg.repoRoot) {
      const gitMod = await loadGitModule().catch(() => null);
      if (gitMod?.inspectGitRepository) {
        status.git = await gitMod.inspectGitRepository(cfg.repoRoot, { fetch: false, cacheMs: 15000 }).catch(() => null);
      }
    }
    return { ...status, remoteCheckError };
  });

  route('GET', '/api/system/offer', { roles: ['super_admin'] }, async ({ url }) => {
    const opsMod = await loadOpsModule();
    if (!opsMod) throw new HttpError(503, 'Deployment operations module is not installed in this branch');
    const sharedDir = cfg.sharedDir || cfg.dataRoot;
    let payload;
    let shouldTriggerAuto = false;
    const opsDb = opsMod.openOperations(sharedDir);
    try {
      expireStaleDeploymentJobs(opsDb, opsMod);
      let status = opsMod.statusOf(opsDb);
      const force = url.searchParams.get('force') === '1';
      const intervalMs = (status.autoUpdate?.intervalMinutes || 60) * 60_000;
      const lastMs = status.checkedAt ? Date.parse(status.checkedAt) : 0;
      const checkDue = !lastMs || Number.isNaN(lastMs) || (Date.now() - lastMs) >= intervalMs;
      const busy = status.history.some(j => ['queued', 'running'].includes(j.state));

      if (!busy && !cfg.isTest && process.env.SMARTTECH_DISABLE_AUTO_WORKER !== '1' && (force || (status.autoUpdate?.enabled && checkDue))) {
        const inlineRes = await runInlineRemoteUpdateCheck(opsDb, opsMod);
        status = inlineRes.status;
      } else if (!status.git && cfg.repoRoot) {
        const gitMod = await loadGitModule().catch(() => null);
        if (gitMod?.inspectGitRepository) {
          status.git = await gitMod.inspectGitRepository(cfg.repoRoot, { fetch: false, cacheMs: 15000 }).catch(() => null);
        }
      }
      shouldTriggerAuto = Boolean(
        !busy
        && !cfg.isTest
        && cfg.deploymentRoot
        && status.autoUpdate?.enabled
        && status.autoUpdate?.autoInstall
        && (status.available || (status.autoUpdate.syncGit && status.git?.updateAvailable))
        && !isReleaseQuarantined(status.failedRelease, status.latest)
      );
      payload = {
        current: status.current,
        available: status.available,
        latest: status.latest,
        checkedAt: status.checkedAt,
        git: status.git,
        autoUpdate: status.autoUpdate,
        previous: status.previous,
        canWorkerUpdate: Boolean(cfg.deploymentRoot),
        remoteCheckError: opsMod.setting(opsDb, 'remoteCheckError'),
      };
    } finally { opsDb.close(); }
    if (shouldTriggerAuto) {
      triggerAutoUpdateSweep().catch(() => {});
    }
    return payload;
  });

  route('PUT', '/api/system/settings', { roles: ['super_admin'] }, async ({ user, body, ip, userAgent }) => {
    const opsMod = await loadOpsModule();
    if (!opsMod) throw new HttpError(503, 'Deployment operations module is not installed in this branch');
    const clean = pickAllowed(body || {}, [
      'enabled', 'autoInstall', 'intervalMinutes', 'preferredHourLocal',
      'timezoneOffsetMin', 'windowMinutes', 'selfHeal', 'syncGit',
      'countdownSeconds', 'autoAnnounce',
    ]);
    let statusOut;
    let shouldTriggerAuto = false;
    const opsDb = opsMod.openOperations(cfg.sharedDir || cfg.dataRoot);
    try {
      const updated = opsMod.saveAutoUpdateSettings(opsDb, clean);
      db.appendAuditLog({
        actorUserId: user.id,
        actorRole: user.access,
        action: 'system.auto_update_settings',
        targetType: 'deployment_settings',
        targetId: 'autoUpdate',
        status: 'success',
        ipAddress: ip,
        userAgent,
        details: {
          enabled: updated.enabled,
          autoInstall: updated.autoInstall,
          intervalMinutes: updated.intervalMinutes,
          preferredHourLocal: updated.preferredHourLocal,
          timezoneOffsetMin: updated.timezoneOffsetMin,
          selfHeal: updated.selfHeal,
          syncGit: updated.syncGit,
          countdownSeconds: updated.countdownSeconds,
          autoAnnounce: updated.autoAnnounce,
        },
      });
      shouldTriggerAuto = Boolean(!cfg.isTest && cfg.deploymentRoot && updated.enabled && updated.autoInstall);
      statusOut = opsMod.statusOf(opsDb);
    } catch (e) {
      throw new HttpError(400, e.message);
    } finally {
      opsDb.close();
    }
    if (shouldTriggerAuto) {
      triggerAutoUpdateSweep().catch(() => {});
    }
    return statusOut;
  });

  for (const action of ['check', 'install', 'backup', 'rollback', 'sync', 'recover']) {
    route('POST', `/api/system/${action}`, { roles: ['super_admin'] }, async ({ user, body, ip, userAgent }) => {
      if (Object.keys(body).length) throw new HttpError(400, 'This action takes no arguments');
      if (action !== 'check' && !cfg.deploymentRoot) throw new HttpError(503, 'Deployment worker is not configured');
      const opsMod = await loadOpsModule();
      if (!opsMod) throw new HttpError(503, 'Deployment operations module is not installed in this branch');
      const opsDb = opsMod.openOperations(cfg.sharedDir || cfg.dataRoot);
      let jobId = 0;
      try {
        expireStaleDeploymentJobs(opsDb, opsMod);
        if (action === 'recover') {
          const busy = opsDb.prepare("SELECT id FROM jobs WHERE state IN ('queued','running')").get();
          if (busy) throw Object.assign(new Error('Another deployment action is pending'), { code: 'BUSY' });
          const spawned = triggerDeploymentWorker('recover');
          db.appendAuditLog({
            actorUserId: user.id,
            actorRole: user.access,
            action: 'system.enqueue_recover',
            targetType: 'deployment_job',
            targetId: spawned ? 'recover-worker' : 'recover-inline',
            status: 'success',
            ipAddress: ip,
            userAgent,
          });
          return { id: jobId, ok: true, triggered: spawned };
        }
        if (action === 'install') {
          const st = opsMod.statusOf(opsDb);
          const hasPointer = Boolean(cfg.deploymentRoot && fs.existsSync(path.join(cfg.deploymentRoot, 'active.json')));
          if (hasPointer && st.latest && !st.available) {
            return {
              id: 0,
              ok: true,
              skipped: true,
              noUpdateAvailable: true,
              reason: 'NO_UPDATE_AVAILABLE',
              message: 'Актуальная версия уже установлена',
              status: st,
            };
          }
        }
        if (action === 'check') {
          const busy = opsDb.prepare("SELECT id FROM jobs WHERE state IN ('queued','running')").get();
          if (busy) throw Object.assign(new Error('Another deployment action is pending'), { code: 'BUSY' });
          const hasManagedWorker = Boolean(
            cfg.deploymentRoot
            && !cfg.isTest
            && process.env.SMARTTECH_DISABLE_AUTO_WORKER !== '1'
            && fs.existsSync(path.join(cfg.deploymentRoot, 'shared'))
            && fs.existsSync(path.join(cfg.deploymentRoot, 'releases'))
          );
          if (hasManagedWorker) {
            jobId = opsMod.enqueue(opsDb, 'check', String(user.id));
            const workerTriggered = triggerDeploymentWorker('cron');
            if (workerTriggered) {
              db.appendAuditLog({
                actorUserId: user.id,
                actorRole: user.access,
                action: 'system.enqueue_check',
                targetType: 'deployment_job',
                targetId: jobId,
                status: 'success',
                ipAddress: ip,
                userAgent,
                details: { workerTriggered: true },
              });
              return { id: jobId, triggered: true };
            }
          }
          if (!jobId) jobId = opsMod.enqueue(opsDb, 'check', String(user.id));
          const inlineRes = await runInlineRemoteUpdateCheck(opsDb, opsMod);
          const stepMsg = inlineRes.error
            ? inlineRes.error.message
            : (inlineRes.status.available && inlineRes.status.latest?.version
              ? `Доступно обновление v${inlineRes.status.latest.version}`
              : 'Обновлений не найдено');
          opsDb.prepare(
            "UPDATE jobs SET state = ?, progress = 100, step = ?, finished = CURRENT_TIMESTAMP WHERE id = ?"
          ).run(inlineRes.error ? 'failed' : 'done', stepMsg.slice(0, 260), jobId);
          const updatedStatus = opsMod.statusOf(opsDb);
          db.appendAuditLog({
            actorUserId: user.id,
            actorRole: user.access,
            action: 'system.check_inline',
            targetType: 'deployment_job',
            targetId: jobId,
            status: inlineRes.error ? 'failure' : 'success',
            ipAddress: ip,
            userAgent,
            details: { checkedInline: true, available: updatedStatus.available, error: inlineRes.error?.message || null },
          });
          return {
            id: jobId,
            ok: !inlineRes.error,
            triggered: false,
            checkedInline: true,
            available: updatedStatus.available,
            current: updatedStatus.current,
            latest: updatedStatus.latest,
            checkedAt: updatedStatus.checkedAt,
            git: updatedStatus.git,
            error: inlineRes.error?.message || null,
            remoteCheckError: inlineRes.error,
            status: updatedStatus,
          };
        }
        jobId = opsMod.enqueue(opsDb, action, String(user.id));
        const workerTriggered = triggerDeploymentWorker(action === 'sync' ? 'sync' : 'cron');
        if (!workerTriggered && !cfg.isTest) {
          opsDb.prepare(
            "UPDATE jobs SET state = 'failed', progress = 0, step = ?, finished = CURRENT_TIMESTAMP WHERE id = ?"
          ).run('Воркер развёртывания недоступен (каталоги shared/releases не найдены)', jobId);
        }
        db.appendAuditLog({
          actorUserId: user.id,
          actorRole: user.access,
          action: `system.enqueue_${action}`,
          targetType: 'deployment_job',
          targetId: jobId,
          status: (!workerTriggered && !cfg.isTest) ? 'failure' : 'success',
          ipAddress: ip,
          userAgent,
          details: { workerTriggered },
        });
        return { id: jobId, triggered: workerTriggered };
      } catch (e) {
        if (e.code === 'BUSY') throw new HttpError(409, e.message);
        throw e;
      } finally {
        opsDb.close();
      }
    });
  }

  /* ---------- Super Admin Global Update Announcement, Countdown & Schedule Controls ---------- */
  function buildConnectedPresenceCounts() {
    try {
      const summary = buildPresenceSummary(db, { includeEmployees: false });
      return {
        online: Number(summary.online || 0),
        away: Number(summary.away || 0),
        offline: Number(summary.offline || 0),
        neverLoggedIn: Number(summary.neverLoggedIn || 0),
        totalConnected: Number(summary.online || 0) + Number(summary.away || 0),
        activeSessions: Number(summary.activeSessionsTotal || 0),
        totalEmployees: Number(summary.total || 0),
      };
    } catch {
      return { online: 0, away: 0, offline: 0, neverLoggedIn: 0, totalConnected: 0, activeSessions: 0, totalEmployees: 0 };
    }
  }

  function readLatestUpdateDiagnosticSummary() {
    try {
      const row = db.get(
        `SELECT baseline_uuid AS baselineUuid, from_version AS fromVersion, to_version AS toVersion,
                status, rollback_available AS rollbackAvailable, rollback_triggered AS rollbackTriggered,
                created_at AS createdAt, completed_at AS completedAt
         FROM update_diagnostics ORDER BY id DESC LIMIT 1`
      );
      return row || null;
    } catch {
      return null;
    }
  }

  route('GET', '/api/system/announcement', { roles: ['super_admin'] }, async () => {
    const opsMod = await loadOpsModule();
    if (!opsMod) throw new HttpError(503, 'Deployment operations module is not installed in this branch');
    const sharedDir = cfg.sharedDir || cfg.dataRoot;
    const opsDb = opsMod.openOperations(sharedDir);
    let announcement;
    let autoUpdate;
    let latest;
    let lastFailure;
    let recovery;
    try {
      announcement = opsMod.getUpdateAnnouncement(opsDb);
      autoUpdate = opsMod.getAutoUpdateSettings(opsDb);
      latest = opsMod.setting(opsDb, 'latest');
      lastFailure = opsMod.setting(opsDb, 'lastFailure');
      recovery = opsMod.setting(opsDb, 'recovery');
    } finally {
      opsDb.close();
    }
    const liveStatus = readMaintenance(sharedDir);
    const safeReason = announcement.sanitizedFailureReason || lastFailure?.reason
      ? sanitizeErrorMessage(announcement.sanitizedFailureReason || lastFailure?.reason, 300)
      : null;
    return {
      ok: true,
      currentVersion: opsMod.version,
      versionPolicy: opsMod.VERSIONING_POLICY,
      latestVersion: latest?.version || null,
      announcement: { ...announcement, sanitizedFailureReason: announcement.sanitizedFailureReason ? sanitizeErrorMessage(announcement.sanitizedFailureReason, 300) : null },
      liveStatus,
      autoUpdate,
      connectedEmployees: buildConnectedPresenceCounts(),
      latestDiagnostic: readLatestUpdateDiagnosticSummary(),
      recoveryStatus: announcement.recoveryStatus || (recovery?.status ? String(recovery.status) : 'none'),
      lastFailureReason: safeReason,
    };
  });

  route('POST', '/api/system/announcement/notify', { roles: ['super_admin'] }, async ({ user, body, ip, userAgent }) => {
    const opsMod = await loadOpsModule();
    if (!opsMod) throw new HttpError(503, 'Deployment operations module is not installed in this branch');
    rejectUnknownFields(body || {}, ['targetVersion']);
    const sharedDir = cfg.sharedDir || cfg.dataRoot;
    const opsDb = opsMod.openOperations(sharedDir);
    try {
      const latest = opsMod.setting(opsDb, 'latest');
      const targetVersion = body?.targetVersion ? String(body.targetVersion).replace(/^v/i, '').trim() : (latest?.version || opsMod.version);
      if (targetVersion && !opsMod.stable.test(targetVersion)) throw new HttpError(400, 'Invalid targetVersion');
      const updated = opsMod.saveUpdateAnnouncement(opsDb, {
        state: 'new_version_available',
        targetVersion,
        currentVersion: opsMod.version,
        announcedAt: new Date().toISOString(),
        countdownStartsAt: null,
        countdownEndsAt: null,
        scheduledFor: null,
        cancelledAt: null,
        postponeReason: 'none',
        updatedBy: String(user.id),
      });
      clearUpdatePauseCache(sharedDir);
      db.appendAuditLog({
        actorUserId: user.id,
        actorRole: user.access,
        action: 'system.announcement_notify',
        targetType: 'update_announcement',
        targetId: targetVersion,
        status: 'success',
        ipAddress: ip,
        userAgent,
        details: { targetVersion },
      });
      return { ok: true, announcement: updated, liveStatus: readMaintenance(sharedDir), connectedEmployees: buildConnectedPresenceCounts() };
    } finally {
      opsDb.close();
    }
  });

  route('POST', '/api/system/announcement/schedule', { roles: ['super_admin'] }, async ({ user, body, ip, userAgent }) => {
    const opsMod = await loadOpsModule();
    if (!opsMod) throw new HttpError(503, 'Deployment operations module is not installed in this branch');
    rejectUnknownFields(body || {}, ['targetVersion', 'scheduledFor', 'delayMinutes', 'countdownSeconds']);
    const sharedDir = cfg.sharedDir || cfg.dataRoot;
    const opsDb = opsMod.openOperations(sharedDir);
    try {
      const autoCfg = opsMod.getAutoUpdateSettings(opsDb);
      const latest = opsMod.setting(opsDb, 'latest');
      const targetVersion = body?.targetVersion ? String(body.targetVersion).replace(/^v/i, '').trim() : (latest?.version || opsMod.version);
      if (!opsMod.stable.test(targetVersion)) throw new HttpError(400, 'Invalid targetVersion');
      let scheduledIso = null;
      if (body?.scheduledFor) {
        const ms = Date.parse(String(body.scheduledFor));
        if (!Number.isFinite(ms) || ms <= Date.now() + 5000) throw new HttpError(400, 'scheduledFor must be a valid future timestamp');
        scheduledIso = new Date(ms).toISOString();
      } else {
        const delayMin = Number(body?.delayMinutes ?? 15);
        if (!Number.isFinite(delayMin) || delayMin < 1 || delayMin > 10080) throw new HttpError(400, 'delayMinutes must be 1..10080');
        scheduledIso = new Date(Date.now() + Math.round(delayMin * 60_000)).toISOString();
      }
      const cd = body?.countdownSeconds !== undefined ? Number(body.countdownSeconds) : autoCfg.countdownSeconds;
      if (!Number.isFinite(cd) || cd < 10 || cd > 300) throw new HttpError(400, 'countdownSeconds must be 10..300');
      const updated = opsMod.saveUpdateAnnouncement(opsDb, {
        state: 'update_scheduled',
        targetVersion,
        currentVersion: opsMod.version,
        countdownSeconds: Math.round(cd),
        announcedAt: new Date().toISOString(),
        scheduledFor: scheduledIso,
        countdownStartsAt: null,
        countdownEndsAt: null,
        cancelledAt: null,
        postponeReason: 'none',
        updatedBy: String(user.id),
      });
      clearUpdatePauseCache(sharedDir);
      db.appendAuditLog({
        actorUserId: user.id,
        actorRole: user.access,
        action: 'system.announcement_schedule',
        targetType: 'update_announcement',
        targetId: targetVersion,
        status: 'success',
        ipAddress: ip,
        userAgent,
        details: { targetVersion, scheduledFor: scheduledIso, countdownSeconds: Math.round(cd) },
      });
      return { ok: true, announcement: updated, liveStatus: readMaintenance(sharedDir), connectedEmployees: buildConnectedPresenceCounts() };
    } finally {
      opsDb.close();
    }
  });

  route('POST', '/api/system/announcement/start-countdown', { roles: ['super_admin'] }, async ({ user, body, ip, userAgent }) => {
    const opsMod = await loadOpsModule();
    if (!opsMod) throw new HttpError(503, 'Deployment operations module is not installed in this branch');
    rejectUnknownFields(body || {}, ['targetVersion', 'countdownSeconds', 'enqueueInstall']);
    const sharedDir = cfg.sharedDir || cfg.dataRoot;
    const opsDb = opsMod.openOperations(sharedDir);
    let jobId = null;
    let workerTriggered = false;
    try {
      const autoCfg = opsMod.getAutoUpdateSettings(opsDb);
      const latest = opsMod.setting(opsDb, 'latest');
      const targetVersion = body?.targetVersion ? String(body.targetVersion).replace(/^v/i, '').trim() : (latest?.version || opsMod.version);
      if (!opsMod.stable.test(targetVersion)) throw new HttpError(400, 'Invalid targetVersion');
      const cd = body?.countdownSeconds !== undefined ? Number(body.countdownSeconds) : autoCfg.countdownSeconds;
      if (!Number.isFinite(cd) || cd < 10 || cd > 300) throw new HttpError(400, 'countdownSeconds must be 10..300');
      const nowMs = Date.now();
      const startsIso = new Date(nowMs).toISOString();
      const endsIso = new Date(nowMs + Math.round(cd) * 1000).toISOString();
      if (body?.enqueueInstall === true && cfg.deploymentRoot) {
        const st = opsMod.statusOf(opsDb);
        if (st.available) {
          try {
            jobId = opsMod.enqueue(opsDb, 'install', String(user.id));
            workerTriggered = triggerDeploymentWorker('cron');
          } catch (e) {
            if (e.code !== 'BUSY') throw e;
          }
        }
      }
      const updated = opsMod.saveUpdateAnnouncement(opsDb, {
        state: Math.round(cd) <= 10 ? 'saving_work' : 'countdown_active',
        targetVersion,
        currentVersion: opsMod.version,
        countdownSeconds: Math.round(cd),
        announcedAt: startsIso,
        countdownStartsAt: startsIso,
        countdownEndsAt: endsIso,
        scheduledFor: null,
        cancelledAt: null,
        postponedCount: 0,
        postponeReason: 'none',
        recoveryStatus: 'none',
        sanitizedFailureReason: null,
        updatedBy: String(user.id),
        ...(jobId ? { jobId } : {}),
      });
      clearUpdatePauseCache(sharedDir);
      db.appendAuditLog({
        actorUserId: user.id,
        actorRole: user.access,
        action: 'system.announcement_start_countdown',
        targetType: 'update_announcement',
        targetId: targetVersion,
        status: 'success',
        ipAddress: ip,
        userAgent,
        details: { targetVersion, countdownSeconds: Math.round(cd), jobId, workerTriggered },
      });
      return {
        ok: true,
        announcement: updated,
        liveStatus: readMaintenance(sharedDir),
        connectedEmployees: buildConnectedPresenceCounts(),
        jobId,
        workerTriggered,
      };
    } finally {
      opsDb.close();
    }
  });

  route('POST', '/api/system/announcement/postpone', { roles: ['super_admin'] }, async ({ user, body, ip, userAgent }) => {
    const opsMod = await loadOpsModule();
    if (!opsMod) throw new HttpError(503, 'Deployment operations module is not installed in this branch');
    rejectUnknownFields(body || {}, ['addSeconds']);
    const addSec = Number(body?.addSeconds ?? 60);
    if (!Number.isFinite(addSec) || addSec < 10 || addSec > 3600) throw new HttpError(400, 'addSeconds must be 10..3600');
    const sharedDir = cfg.sharedDir || cfg.dataRoot;
    const opsDb = opsMod.openOperations(sharedDir);
    try {
      const cur = opsMod.getUpdateAnnouncement(opsDb);
      if (!['countdown_active', 'saving_work', 'update_scheduled'].includes(cur.state)) {
        throw new HttpError(409, 'No active update countdown or scheduled update to postpone');
      }
      const addMs = Math.round(addSec) * 1000;
      const patch = {
        postponedCount: (cur.postponedCount || 0) + 1,
        postponeReason: 'admin_postponed',
        updatedBy: String(user.id),
      };
      if (cur.state === 'update_scheduled') {
        const baseMs = Math.max(Date.now(), cur.scheduledFor ? Date.parse(cur.scheduledFor) : Date.now());
        patch.scheduledFor = new Date(baseMs + addMs).toISOString();
      } else {
        const baseMs = Math.max(Date.now(), cur.countdownEndsAt ? Date.parse(cur.countdownEndsAt) : Date.now());
        patch.state = 'countdown_active';
        patch.countdownEndsAt = new Date(baseMs + addMs).toISOString();
      }
      const updated = opsMod.saveUpdateAnnouncement(opsDb, patch);
      clearUpdatePauseCache(sharedDir);
      db.appendAuditLog({
        actorUserId: user.id,
        actorRole: user.access,
        action: 'system.announcement_postpone',
        targetType: 'update_announcement',
        targetId: updated.targetVersion || 'update',
        status: 'success',
        ipAddress: ip,
        userAgent,
        details: { addSeconds: Math.round(addSec), postponedCount: updated.postponedCount },
      });
      return { ok: true, announcement: updated, liveStatus: readMaintenance(sharedDir), connectedEmployees: buildConnectedPresenceCounts() };
    } finally {
      opsDb.close();
    }
  });

  route('POST', '/api/system/announcement/cancel', { roles: ['super_admin'] }, async ({ user, body, ip, userAgent }) => {
    const opsMod = await loadOpsModule();
    if (!opsMod) throw new HttpError(503, 'Deployment operations module is not installed in this branch');
    rejectUnknownFields(body || {}, []);
    const sharedDir = cfg.sharedDir || cfg.dataRoot;
    const opsDb = opsMod.openOperations(sharedDir);
    try {
      const live = readMaintenance(sharedDir);
      if (live.active) {
        throw new HttpError(409, 'Cannot cancel after maintenance cutover has already begun');
      }
      const updated = opsMod.saveUpdateAnnouncement(opsDb, {
        state: 'idle',
        scheduledFor: null,
        countdownStartsAt: null,
        countdownEndsAt: null,
        cancelledAt: new Date().toISOString(),
        postponeReason: 'none',
        updatedBy: String(user.id),
      });
      clearUpdatePauseCache(sharedDir);
      db.appendAuditLog({
        actorUserId: user.id,
        actorRole: user.access,
        action: 'system.announcement_cancel',
        targetType: 'update_announcement',
        targetId: updated.targetVersion || 'update',
        status: 'success',
        ipAddress: ip,
        userAgent,
      });
      return { ok: true, announcement: updated, liveStatus: readMaintenance(sharedDir), connectedEmployees: buildConnectedPresenceCounts() };
    } finally {
      opsDb.close();
    }
  });

  /**
   * Shapes a login result for web (cookies) or mobile (tokens). A restricted (MFA enrolment) session never
   * receives a refresh token and its access token lives at most cfg.restrictedSessionMinutes.
   */
  function loginResponse(res, clientType, user, issued, deviceToken, { mobileAlias = false } = {}) {
    const base = { ok: true, user, mfaSetupRequired: Boolean(issued.restricted) };
    if (clientType === 'web') {
      attachWebAuthCookies(res, cfg, issued);
      attachDeviceCookie(res, cfg, deviceToken);
      return { ...base, csrfToken: issued.csrfToken };
    }
    return {
      ...base,
      ...(mobileAlias ? { token: issued.accessToken } : {}),
      accessToken: issued.accessToken,
      ...(issued.refreshToken ? { refreshToken: issued.refreshToken } : {}),
      expiresIn: issued.expiresIn,
      ...(deviceToken ? { deviceToken } : {}),
    };
  }

  route('POST', '/api/login', { public: true, allowWhenMustChangePassword: true, allowDuringSetup: true }, async ({ req, res, body, ip, userAgent }) => {
    const clean = pickAllowed(body, ['email', 'password', 'clientType', 'deviceToken', 'staySignedIn']);
    const clientType = clean.clientType || 'web';
    const result = await loginWithPassword(db, cfg, {
      email: clean.email,
      password: clean.password,
      staySignedIn: clean.staySignedIn === true,
      clientType,
      ip,
      userAgent,
      deviceToken: readDeviceToken(req, clean),
    });
    if (result.mfaRequired) {
      return {
        mfaRequired: true,
        challengeId: result.challengeId,
        expiresIn: result.expiresIn,
        ...(result.setupMfaRecovery ? { setupMfaRecovery: true } : {}),
      };
    }
    return loginResponse(res, clientType, result.user, result.issued, result.deviceToken);
  });

  route('POST', '/api/mobile/login', { public: true, allowWhenMustChangePassword: true }, async ({ req, res, body, ip, userAgent }) => {
    const clean = pickAllowed(body, ['email', 'password', 'deviceToken']);
    const result = await loginWithPassword(db, cfg, {
      email: clean.email,
      password: clean.password,
      clientType: 'mobile',
      ip,
      userAgent,
      deviceToken: readDeviceToken(req, clean),
    });
    if (result.mfaRequired) {
      return { mfaRequired: true, challengeId: result.challengeId, expiresIn: result.expiresIn };
    }
    return loginResponse(res, 'mobile', result.user, result.issued, result.deviceToken, { mobileAlias: true });
  });

  route('POST', '/api/auth/mfa/verify', { public: true, allowDuringSetup: true }, ({ req, res, body, ip, userAgent }) => {
    const clean = pickAllowed(body, ['challengeId', 'code', 'recoveryCode', 'deviceToken', 'staySignedIn']);
    const result = verifyMfaChallenge(db, cfg, { ...clean, ip, userAgent, deviceToken: readDeviceToken(req, clean) });
    const user = {
      id: result.user.id,
      name: result.user.name,
      access: result.user.access,
      mustChangePassword: Boolean(result.user.must_change_password),
      mfaEnabled: true,
      hasCustomPermissions: Boolean(result.user.permissions_json),
      permissions: resolveUserPermissions(result.user.access, result.user.permissions_json),
    };
    return loginResponse(res, result.clientType, user, result.issued, result.deviceToken);
  });

  // Minimal identity endpoint that also works inside a restricted (MFA enrolment) session.
  route('GET', '/api/auth/me', { allowRestricted: true, allowWhenMustChangePassword: true, allowDuringSetup: true }, ({ auth, user }) => ({
    id: user.id,
    name: user.name,
    access: user.access,
    mfaEnabled: user.mfaEnabled,
    mustChangePassword: user.mustChangePassword,
    hasCustomPermissions: Boolean(user.hasCustomPermissions),
    permissions: user.permissions,
    mfaSetupRequired: Boolean(auth.restricted),
    csrfToken: auth.csrfCookie || undefined,
  }));

  route('POST', '/api/auth/refresh', { public: true }, ({ body, ip, userAgent }) => {
    const clean = pickAllowed(body, ['refreshToken']);
    return rotateRefreshToken(db, cfg, clean.refreshToken, ip, userAgent);
  });

  route('POST', '/api/auth/mail-app/authorize', {}, ({ user, body, ip, userAgent }) => {
    const fields = ['platform', 'redirectUri', 'codeChallenge', 'state'];
    rejectUnknownFields(body || {}, fields);
    const clean = pickAllowed(body || {}, fields);
    return issueMailAppAuthCode(db, { user, ...clean, ip, userAgent });
  });

  route('POST', '/api/auth/mail-app/exchange', { public: true }, ({ res, body, ip, userAgent }) => {
    const fields = ['platform', 'code', 'redirectUri', 'codeVerifier'];
    rejectUnknownFields(body || {}, fields);
    const clean = pickAllowed(body || {}, fields);
    const result = exchangeMailAppAuthCode(db, cfg, { ...clean, ip, userAgent });
    return loginResponse(res, 'mobile', result.user, result.issued, null, { mobileAlias: true });
  });

  route('POST', '/api/logout', { public: true, allowWhenMustChangePassword: true, allowDuringSetup: true }, ({ res, auth, ip, userAgent }) => {
    if (auth?.sessionId) {
      const now = Date.now();
      db.run("UPDATE sessions SET revoked_at = ?, revoked_reason = 'logout' WHERE id = ?", now, auth.sessionId);
      markPresenceSessionEnded(db, { sessionId: auth.sessionId, userId: auth.user?.id, reason: 'logout', nowMs: now });
      db.appendAuditLog({
        actorUserId: auth.user.id,
        actorRole: auth.user.access,
        action: 'auth.logout',
        targetType: 'session',
        targetId: auth.sessionId,
        status: 'success',
        ipAddress: ip,
        userAgent,
      });
    }
    clearWebAuthCookies(res, cfg);
    return { ok: true };
  });

  route('POST', '/api/auth/logout-all', { allowWhenMustChangePassword: true, allowRestricted: true }, ({ res, user, ip, userAgent }) => {
    const now = Date.now();
    db.run("UPDATE sessions SET revoked_at = ?, revoked_reason = 'logout_all' WHERE user_id = ? AND revoked_at IS NULL", now, user.id);
    revokeAllUserMcpConnections(db, user.id, 'logout_all', user.id, ip, userAgent);
    markPresenceSessionEnded(db, { userId: user.id, reason: 'logout_all', nowMs: now });
    clearWebAuthCookies(res, cfg);
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'auth.logout_all',
      targetType: 'user',
      targetId: user.id,
      status: 'success',
      ipAddress: ip,
      userAgent,
    });
    return { ok: true };
  });

  route('GET', '/api/auth/sessions', {}, ({ auth, user }) => {
    const rows = db.all(
      `SELECT id, client_type AS clientType, ip_address AS ipAddress, user_agent AS userAgent,
              created_at AS createdAt, last_used_at AS lastUsedAt, expires_at AS expiresAt
       FROM sessions
       WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?
       ORDER BY last_used_at DESC`,
      user.id, Date.now()
    );
    return rows.map(r => ({ ...r, current: r.id === auth.sessionId }));
  });

  route('DELETE', '/api/auth/sessions/:id', {}, ({ auth, user, params, ip, userAgent }) => {
    const sessId = String(params.id || '');
    const row = db.get('SELECT id, user_id FROM sessions WHERE id = ?', sessId);
    if (!row) throw new HttpError(404, 'Сессия не найдена');
    if (row.user_id !== user.id) {
      db.appendAuditLog({
        actorUserId: user.id,
        actorRole: user.access,
        action: 'auth.session_revoke_idor_denied',
        targetType: 'session',
        targetId: sessId,
        status: 'denied',
        ipAddress: ip,
        userAgent,
      });
      throw new HttpError(403, 'Нельзя управлять чужой сессией');
    }
    db.run("UPDATE sessions SET revoked_at = ?, revoked_reason = 'user_revoked' WHERE id = ? AND user_id = ?", Date.now(), sessId, user.id);
    if (sessId === auth.sessionId) {
      return { ok: true, revokedCurrent: true };
    }
    return { ok: true };
  });

  const mfaOpts = { allowRestricted: true, allowWhenMustChangePassword: true };

  // Step 1: requires the current password; replacing an active MFA also requires a valid current TOTP code.
  route('POST', '/api/auth/mfa/setup', mfaOpts, async ({ user, body, ip, userAgent }) => {
    const clean = pickAllowed(body, ['currentPassword', 'code']);
    return setupMfa(db, cfg, user, clean, ip, userAgent);
  });

  // Step 2: confirms the staged secret. A restricted enrolment session is replaced by a full session.
  route('POST', '/api/auth/mfa/confirm', mfaOpts, ({ req, res, auth, user, body, ip, userAgent }) => {
    const clean = pickAllowed(body, ['code', 'deviceToken']);
    const result = confirmMfa(db, cfg, auth, clean.code, ip, userAgent);
    const out = { mfaEnabled: true, recoveryCodes: result.recoveryCodes };
    if (!result.sessionReplaced) return out;
    const clientType = auth.authType === 'cookie' ? 'web' : 'mobile';
    const next = issueFullSessionAfterEnrollment(db, cfg, auth, clientType, ip, userAgent, readDeviceToken(req, clean));
    return { ...out, ...loginResponse(res, clientType, { id: user.id, name: user.name, access: user.access, mfaEnabled: true, mustChangePassword: user.mustChangePassword }, next.issued, next.deviceToken) };
  });

  route('POST', '/api/auth/mfa/disable', {}, async ({ auth, body, ip, userAgent }) => {
    const clean = pickAllowed(body, ['currentPassword', 'code']);
    await disableMfa(db, cfg, auth, clean, ip, userAgent);
    return { ok: true, mfaEnabled: false };
  });

  route('GET', '/api/auth/password-reset/status', { public: true }, () => ({ emailDelivery: isMailConfigured(cfg) }));

  route('POST', '/api/auth/password-reset/request', { public: true }, ({ body, ip, userAgent }) => {
    const clean = pickAllowed(body, ['email']);
    if (!isMailConfigured(cfg)) {
      // Do not pretend that an e-mail was sent. This answer does not depend on the address (no enumeration).
      throw new HttpError(503, 'Восстановление пароля по email не настроено. Обратитесь к администратору или HR.', 'SMTP_NOT_CONFIGURED');
    }
    requestPasswordResetByEmail(db, cfg, { email: clean.email, ip, userAgent });
    return { ok: true, message: 'Если этот адрес зарегистрирован и активен, на него отправлено письмо со ссылкой для сброса пароля.' };
  });

  route('POST', '/api/auth/password-reset/confirm', { public: true }, async ({ req, res, body, ip, userAgent }) => {
    const clean = pickAllowed(body, ['token', 'newPassword', 'deviceToken']);
    const result = await consumePasswordResetToken(db, {
      token: clean.token,
      newPassword: clean.newPassword,
      ip,
      userAgent,
      deviceToken: readDeviceToken(req, clean),
    });
    attachDeviceCookie(res, cfg, result.deviceToken);
    return { ok: true, deviceToken: result.deviceToken };
  });

  route('POST', '/api/auth/activate/inspect', { public: true }, ({ body }) => {
    const clean = pickAllowed(body || {}, ['token']);
    const info = inspectActivationToken(db, cfg, clean.token);
    return {
      valid: info.valid,
      name: info.name,
      email: info.email,
      expiresAt: info.expiresAt,
      mfaRequired: info.mfaRequired,
    };
  });

  route('POST', '/api/auth/activate', { public: true }, async ({ body, ip, userAgent }) => {
    rejectUnknownFields(body || {}, ['token', 'password', 'confirmPassword']);
    const clean = pickAllowed(body || {}, ['token', 'password', 'confirmPassword']);
    const res = await consumeActivationToken(db, cfg, {
      token: clean.token,
      password: clean.password,
      confirmPassword: clean.confirmPassword,
      ip,
      userAgent,
    });
    return res;
  });

  route('PUT', '/api/me/password', { allowWhenMustChangePassword: true, allowRestricted: true }, async ({ auth, user, body, ip, userAgent }) => {
    const clean = pickAllowed(body, ['current', 'next']);
    const row = db.get('SELECT password_hash, email FROM users WHERE id = ?', user.id);
    const ver = await verifyPassword(String(clean.current || ''), row.password_hash);
    if (!ver.valid) throw new HttpError(400, 'Текущий пароль указан неверно');
    const validNext = validatePassword(clean.next, 'Новый пароль', { emailHint: row.email });
    const nextHash = await hashPassword(validNext);
    db.tx(() => {
      db.run(
        "UPDATE users SET password_hash = ?, must_change_password = 0, password_changed_at = datetime('now'), updated_at = datetime('now') WHERE id = ?",
        nextHash, user.id
      );
      db.run(
        "UPDATE sessions SET revoked_at = ?, revoked_reason = 'password_changed' WHERE user_id = ? AND id <> ? AND revoked_at IS NULL",
        Date.now(), user.id, auth.sessionId
      );
      try { revokeAllUserMcpConnections(db, user.id, 'password_changed'); } catch { /* optional if MCP schema absent */ }
    });
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'auth.password_changed',
      targetType: 'user',
      targetId: user.id,
      status: 'success',
      ipAddress: ip,
      userAgent,
    });
    return { ok: true };
  });

  /* ==================== Scoped State ==================== */
  // Personal settings and profile photos (own account only); see settings-routes.mjs.
  const settings = registerSettingsRoutes(route, workDb, db, cfg);
  const wsCustom = registerWorkspaceCustomizationRoutes(route, { db, workDb, settings });

  route('GET', '/api/state', { allowDuringSetup: true }, ({ auth, user }) => {
    if (cfg.setupMode) {
      return {
        me: { ...user, superAdmin: user.access === 'super_admin', csrfToken: auth.csrfCookie || undefined },
        users: [],
        archivedUsers: [],
        projects: [],
        tasks: [],
        workLogs: [],
        setupMode: true,
        setupLocked: Boolean(cfg.setupLocked),
        dbEngine: 'mysql',
      };
    }
    const fullUsers = ['super_admin', 'admin', 'hr'].includes(user.access);
    const controlUsers = db.all('SELECT id, mfa_enabled, permissions_json FROM users');
    const mfaMap = fullUsers ? new Map(controlUsers.map(r => [r.id, Boolean(r.mfa_enabled)])) : null;
    const permMap = fullUsers ? new Map(controlUsers.map(r => [r.id, r.permissions_json || null])) : null;
    const allowTeam = fullUsers || hasPermission(user, 'team');
    const userSql = fullUsers
      ? `SELECT u.id, u.name, u.title, u.email, u.access, u.active,
                COALESCE(u.gender, 'unspecified') AS gender,
                COALESCE(u.nationality, '') AS nationality,
                COALESCE(u.preferred_language, '') AS preferredLanguage,
                COALESCE(u.invite_status, '') AS inviteStatus,
                COALESCE(u.invite_lang, '') AS inviteLang,
                u.invite_sent_at AS inviteSentAt,
                COALESCE(u.invite_error, '') AS inviteError,
                COALESCE(u.must_change_password, 0) AS mustChangePassword,
                COALESCE(u.account_status, 'active') AS accountStatus,
                u.activated_at AS activatedAt,
                u.deleted_at AS deletedAt{X}
         FROM users u{J}
         WHERE 1=1
         ORDER BY u.active DESC, u.name`
      : allowTeam
        ? `SELECT u.id, u.name, u.title,
                  CASE WHEN u.id = ? THEN u.email ELSE NULL END AS email,
                  u.access, u.active,
                  COALESCE(u.gender, 'unspecified') AS gender,
                  COALESCE(u.nationality, '') AS nationality,
                  CASE WHEN u.id = ? THEN COALESCE(u.preferred_language, '') ELSE NULL END AS preferredLanguage,
                  COALESCE(u.account_status, 'active') AS accountStatus,
                  u.deleted_at AS deletedAt{X}
           FROM users u{J}
           WHERE 1=1
           ORDER BY u.active DESC, u.name`
        : `SELECT u.id, u.name, u.title, u.email, u.access, u.active,
                  COALESCE(u.gender, 'unspecified') AS gender,
                  COALESCE(u.nationality, '') AS nationality,
                  COALESCE(u.preferred_language, '') AS preferredLanguage{X}
           FROM users u{J}
           WHERE u.id = ? AND u.deleted_at IS NULL AND COALESCE(u.account_status, 'active') <> 'deleted'`;
    const placeholders = sql => Array((sql.match(/\?/g) || []).length).fill(user.id);
    let rawUsers;
    let extras = true;
    let includesArchived = false;
    try {
      const sql035 = userSql
        .replace('{X}', ", u.position_id AS positionId, u.department_id AS departmentId, COALESCE(NULLIF(d.name, ''), u.department, '') AS department, u.manager_id AS managerId, u.director_id AS directorId, COALESCE(jp.name, '') AS positionName, COALESCE(ua.version, 0) AS avatar_version, up.prefs_json AS prefs_json, up.user_id AS prefs_user_id, COALESCE(uwb.version, 0) AS bg_version, uos.status AS onb_status, uos.current_step AS onb_step, (SELECT onboarding_enabled FROM workspace_admin_defaults WHERE id = 1) AS wad_onb_enabled, (SELECT enabled FROM mail_system_settings WHERE id = 1) AS wm_enabled, (SELECT COALESCE(mail_notify_enabled, 1) FROM mail_system_settings WHERE id = 1) AS wm_mail_notify, (SELECT COALESCE(force_notifications, 1) FROM mail_system_settings WHERE id = 1) AS wm_force_notif, (SELECT imap_host FROM mail_system_settings WHERE id = 1) AS wm_def_host, uma.email AS wm_email, uma.imap_host AS wm_host, uma.status AS wm_status, uma.last_error AS wm_last_error, uma.last_checked_at AS wm_checked_at, uma.connected_at AS wm_connected_at, uma.has_pw AS wm_has_pw")
        .replace('{J}', ' LEFT JOIN job_positions jp ON jp.id = u.position_id LEFT JOIN departments d ON d.id = u.department_id LEFT JOIN user_avatars ua ON ua.user_id = u.id LEFT JOIN user_preferences up ON up.user_id = u.id AND up.user_id = ? LEFT JOIN user_workspace_backgrounds uwb ON uwb.user_id = u.id AND uwb.user_id = ? LEFT JOIN user_onboarding_state uos ON uos.user_id = u.id AND uos.user_id = ? LEFT JOIN (' + MAILBOX_SUMMARY_SQL + ') uma ON uma.user_id = u.id');
      rawUsers = workDb.all(sql035, ...placeholders(sql035));
      includesArchived = fullUsers || allowTeam;
    } catch {
    try {
      const sql030 = userSql
        .replace('{X}', ", u.position_id AS positionId, u.department_id AS departmentId, COALESCE(NULLIF(d.name, ''), u.department, '') AS department, u.manager_id AS managerId, u.director_id AS directorId, COALESCE(jp.name, '') AS positionName, COALESCE(ua.version, 0) AS avatar_version, up.prefs_json AS prefs_json, up.user_id AS prefs_user_id, COALESCE(uwb.version, 0) AS bg_version, uos.status AS onb_status, uos.current_step AS onb_step, (SELECT onboarding_enabled FROM workspace_admin_defaults WHERE id = 1) AS wad_onb_enabled")
        .replace('{J}', ' LEFT JOIN job_positions jp ON jp.id = u.position_id LEFT JOIN departments d ON d.id = u.department_id LEFT JOIN user_avatars ua ON ua.user_id = u.id LEFT JOIN user_preferences up ON up.user_id = u.id AND up.user_id = ? LEFT JOIN user_workspace_backgrounds uwb ON uwb.user_id = u.id AND uwb.user_id = ? LEFT JOIN user_onboarding_state uos ON uos.user_id = u.id AND uos.user_id = ?');
      rawUsers = workDb.all(sql030, ...placeholders(sql030));
      includesArchived = fullUsers || allowTeam;
    } catch {
    try {
      const sql018 = userSql
        .replace('{X}', ", u.position_id AS positionId, u.department_id AS departmentId, COALESCE(NULLIF(d.name, ''), u.department, '') AS department, u.manager_id AS managerId, u.director_id AS directorId, COALESCE(jp.name, '') AS positionName, COALESCE(ua.version, 0) AS avatar_version, up.prefs_json AS prefs_json, up.user_id AS prefs_user_id")
        .replace('{J}', ' LEFT JOIN job_positions jp ON jp.id = u.position_id LEFT JOIN departments d ON d.id = u.department_id LEFT JOIN user_avatars ua ON ua.user_id = u.id LEFT JOIN user_preferences up ON up.user_id = u.id AND up.user_id = ?');
      rawUsers = workDb.all(sql018, ...placeholders(sql018));
      includesArchived = fullUsers || allowTeam;
    } catch {
      try {
        const sql017 = userSql
          .replace('{X}', ", u.position_id AS positionId, COALESCE(u.department, '') AS department, u.manager_id AS managerId, u.director_id AS directorId, COALESCE(jp.name, '') AS positionName, COALESCE(ua.version, 0) AS avatar_version, up.prefs_json AS prefs_json, up.user_id AS prefs_user_id")
          .replace('{J}', ' LEFT JOIN job_positions jp ON jp.id = u.position_id LEFT JOIN user_avatars ua ON ua.user_id = u.id LEFT JOIN user_preferences up ON up.user_id = u.id AND up.user_id = ?');
        rawUsers = workDb.all(sql017, ...placeholders(sql017));
        includesArchived = fullUsers || allowTeam;
      } catch {
        try {
          const sql = userSql
            .replace('{X}', ', COALESCE(ua.version, 0) AS avatar_version, up.prefs_json AS prefs_json, up.user_id AS prefs_user_id')
            .replace('{J}', ' LEFT JOIN user_avatars ua ON ua.user_id = u.id LEFT JOIN user_preferences up ON up.user_id = u.id AND up.user_id = ?');
          rawUsers = workDb.all(sql, ...placeholders(sql));
          includesArchived = fullUsers || allowTeam;
        } catch {
          extras = false;
          const basicSql = fullUsers
            ? 'SELECT u.id, u.name, u.title, u.email, u.access, u.active FROM users u ORDER BY u.active DESC, u.name'
            : allowTeam
              ? 'SELECT u.id, u.name, u.title, CASE WHEN u.id = ? THEN u.email ELSE NULL END AS email, u.access, u.active FROM users u ORDER BY u.active DESC, u.name'
              : 'SELECT u.id, u.name, u.title, u.email, u.access, u.active FROM users u WHERE u.id = ?';
          rawUsers = workDb.all(basicSql, ...placeholders(basicSql));
        }
      }
    }
    }
    }
    let archivedUsers = [];
    if (includesArchived) {
      const archivedRows = rawUsers.filter(u => u.deletedAt || u.accountStatus === 'deleted');
      rawUsers = rawUsers.filter(u => !u.deletedAt && u.accountStatus !== 'deleted');
      archivedUsers = archivedRows.map(u => ({
        id: u.id,
        name: u.name,
        title: u.title,
        access: u.access,
        gender: u.gender,
        nationality: u.nationality,
        accountStatus: u.accountStatus || 'deleted',
        deletedAt: u.deletedAt || null,
        active: 0,
        avatarVersion: Number(u.avatar_version || 0),
      }));
    } else {
      try {
        archivedUsers = workDb.all(
          `SELECT u.id, u.name, u.title, u.access,
                  COALESCE(u.gender, 'unspecified') AS gender,
                  COALESCE(u.nationality, '') AS nationality,
                  COALESCE(u.account_status, 'deleted') AS accountStatus,
                  u.deleted_at AS deletedAt,
                  COALESCE(ua.version, 0) AS avatarVersion
           FROM users u
           LEFT JOIN user_avatars ua ON ua.user_id = u.id
           WHERE u.deleted_at IS NOT NULL OR COALESCE(u.account_status, 'active') = 'deleted'
           ORDER BY u.name`
        ).map(u => ({ ...u, active: 0, avatarVersion: Number(u.avatarVersion || 0) }));
      } catch { /* pre-015 schema fallback */ }
    }
      const meRow = rawUsers.find(u => Number(u.id) === Number(user.id));
      const myPrefs = extras && meRow ? settings.prefsFromRow(meRow) : settings.readPrefsRow(user.id);
      const meOnbEnabled = meRow && 'wad_onb_enabled' in meRow ? Boolean(Number(meRow.wad_onb_enabled ?? 1)) : true;
      const meOnb = normalizeOnboardingState(
        meRow && 'onb_status' in meRow && meRow.onb_status ? { status: meRow.onb_status, current_step: meRow.onb_step } : null,
        user.access,
        normalizeAdminDefaults(null)
      );
      const enrichHierarchy = row => ({
        ...row,
        positionId: row.positionId ? Number(row.positionId) : null,
        positionName: row.positionName || '',
        departmentId: row.departmentId ? Number(row.departmentId) : null,
        department: row.department || '',
        managerId: row.managerId ? Number(row.managerId) : null,
        directorId: row.directorId ? Number(row.directorId) : null,
      });
      archivedUsers = archivedUsers.map(enrichHierarchy);
      rawUsers = rawUsers.map(({ avatar_version: av, prefs_json: _p, prefs_user_id: _pu, bg_version: _bg, onb_status: _os, onb_step: _ost, wad_onb_enabled: _wo, wm_enabled: _we, wm_mail_notify: _wmn, wm_force_notif: _wfn, wm_auto_mode: _wa, wm_def_host: _wdh, wm_email: _wem, wm_host: _wh, wm_status: _ws, wm_last_error: _wl, wm_checked_at: _wc, wm_connected_at: _wcn, wm_has_pw: _whp, deletedAt: _d, ...u }) => enrichHierarchy({ ...u, avatarVersion: Number(av || 0) }));
      const meWebmail = (meRow && 'wm_enabled' in meRow)
        ? buildLightWebmailFromRow(meRow, cfg)
        : getLightWebmailSummary(db, cfg, user.id);
      const users = rawUsers.map(u => (fullUsers
        ? {
            ...u,
            mfaEnabled: mfaMap.get(u.id) || false,
            hasCustomPermissions: Boolean(permMap.get(u.id)),
            permissions: resolveUserPermissions(u.access, permMap.get(u.id)),
          }
        : u));

      // Constant number of SQL queries regardless of project/task count (ANSI SQL compatible with SQLite & MySQL/MariaDB).
      const allowProjects = hasPermission(user, 'projects');
      const allowBoard = hasPermission(user, 'board');
      const visible = (allowProjects || allowBoard) ? accessibleProjectIds(workDb, user) : new Set(); // null => everything (admin / super_admin)
      let projects;
      let tasks;
      let workLogs = [];
      const queryTaskRows = (whereSql = '', legacyWhereSql = whereSql, params = [], legacyParams = params) => {
        try {
          const rows = workDb.all(`SELECT ${TASK_COLS} FROM tasks t${whereSql ? ' ' + whereSql : ''} ORDER BY t.id`, ...params);
          if (rows[0]?.reminderTz) stateReminderTz = rows[0].reminderTz;
          return rows.map(hydrateTaskDefaults);
        } catch (err) {
          if (!isMissingSchemaError(err)) throw err;
          return workDb.all(`SELECT ${LEGACY_TASK_COLS} FROM tasks t${legacyWhereSql ? ' ' + legacyWhereSql : ''} ORDER BY t.id`, ...legacyParams).map(hydrateTaskDefaults);
        }
      };
      let stateReminderTz = DEFAULT_REMINDER_TIMEZONE;

      if (!allowProjects && !allowBoard) {
        projects = [];
        tasks = [];
      } else if (visible === null) {
        projects = workDb.all(`SELECT ${PROJECT_COLS} FROM projects ORDER BY id`);
        tasks = allowBoard ? withMembers(queryTaskRows()) : [];
      } else {
        const visList = [...visible];
        if (visList.length) {
          const ph = inPlaceholders(visList);
          projects = workDb.all(`SELECT ${PROJECT_COLS} FROM projects WHERE id IN (${ph}) ORDER BY id`, ...visList)
            .map(p => (user.access === 'manager' && p.ownerId === user.id ? p : { ...p, budget: null }));
          tasks = allowBoard ? withMembers(queryTaskRows(
            `WHERE t.project_id IN (${ph})
                OR t.assignee_id = ? OR t.created_by = ? OR t.manager_id = ? OR t.director_id = ? OR t.reviewer_id = ?
                OR EXISTS (SELECT 1 FROM task_members tm WHERE tm.task_id = t.id AND tm.user_id = ?)`,
            `WHERE t.project_id IN (${ph})
                OR t.assignee_id = ? OR t.created_by = ?
                OR EXISTS (SELECT 1 FROM task_members tm WHERE tm.task_id = t.id AND tm.user_id = ?)`,
            [...visList, user.id, user.id, user.id, user.id, user.id, user.id],
            [...visList, user.id, user.id, user.id]
          )) : [];
        } else {
          projects = [];
          tasks = allowBoard ? withMembers(queryTaskRows(
            `WHERE t.assignee_id = ? OR t.created_by = ? OR t.manager_id = ? OR t.director_id = ? OR t.reviewer_id = ?
                OR EXISTS (SELECT 1 FROM task_members tm WHERE tm.task_id = t.id AND tm.user_id = ?)`,
            `WHERE t.assignee_id = ? OR t.created_by = ?
                OR EXISTS (SELECT 1 FROM task_members tm WHERE tm.task_id = t.id AND tm.user_id = ?)`,
            [user.id, user.id, user.id, user.id, user.id, user.id],
            [user.id, user.id, user.id]
          )) : [];
        }
      }

      if (!hasPermission(user, 'worklogs')) {
        workLogs = [];
      } else if (isAdminOrAbove(user)) {
        workLogs = workDb.all(
          `SELECT wl.id, wl.project_id AS projectId, wl.task_id AS taskId, wl.user_id AS userId,
                  u.name AS userName, wl.work_date AS workDate, wl.hours, wl.description, wl.billable,
                  wl.created_at AS createdAt, wl.updated_at AS updatedAt
           FROM work_logs wl JOIN users u ON u.id = wl.user_id
           ORDER BY wl.work_date DESC, wl.id DESC LIMIT 200`
        );
      } else if (user.access === 'manager' && visible && visible.size) {
        const visList = [...visible];
        workLogs = workDb.all(
          `SELECT wl.id, wl.project_id AS projectId, wl.task_id AS taskId, wl.user_id AS userId,
                  u.name AS userName, wl.work_date AS workDate, wl.hours, wl.description, wl.billable,
                  wl.created_at AS createdAt, wl.updated_at AS updatedAt
           FROM work_logs wl JOIN users u ON u.id = wl.user_id
           WHERE wl.project_id IN (${inPlaceholders(visList)}) OR wl.user_id = ?
           ORDER BY wl.work_date DESC, wl.id DESC LIMIT 200`,
          ...visList, user.id
        );
      } else {
        workLogs = workDb.all(
          `SELECT wl.id, wl.project_id AS projectId, wl.task_id AS taskId, wl.user_id AS userId,
                  u.name AS userName, wl.work_date AS workDate, wl.hours, wl.description, wl.billable,
                  wl.created_at AS createdAt, wl.updated_at AS updatedAt
           FROM work_logs wl JOIN users u ON u.id = wl.user_id
           WHERE wl.user_id = ?
           ORDER BY wl.work_date DESC, wl.id DESC LIMIT 200`,
          user.id
        );
      }

      return {
        me: {
          ...user,
          superAdmin: user.access === 'super_admin',
          csrfToken: auth.csrfCookie || undefined,
          preferences: myPrefs.preferences,
          preferencesStored: myPrefs.stored,
          workspaceConfig: myPrefs.workspaceConfig || null,
          backgroundVersion: Number(myPrefs.backgroundVersion || 0),
          onboarding: { status: meOnb.status, currentStep: meOnb.currentStep, recommendedTemplate: meOnb.recommendedTemplate },
          onboardingEnabled: meOnbEnabled,
          avatarVersion: meRow ? Number(meRow.avatar_version || 0) : 0,
          gender: meRow?.gender || 'unspecified',
          nationality: meRow?.nationality || '',
          preferredLanguage: meRow?.preferredLanguage || '',
          webmail: meWebmail,
          forceNotifications: meWebmail?.forceNotifications !== false,
          mailNotifyEnabled: meWebmail?.mailNotifyEnabled !== false,
        },
        users,
        archivedUsers,
        projects,
        tasks,
        workLogs,
        nextcloudPolicy: getClientNextcloudPolicy(db),
        presencePolicy: getClientPresencePolicy(db),
        reminderTimezone: stateReminderTz,
        dbEngine: 'mysql',
        setupLocked: Boolean(cfg.setupLocked),
      };
  });

  function assertAssignableUsers(ids, fieldLabel, allowExisting = new Set()) {
    const checkIds = [...new Set((Array.isArray(ids) ? ids : [ids]).map(Number).filter(id => Number.isInteger(id) && id > 0 && !allowExisting.has(id)))];
    if (!checkIds.length) return;
    const rows = workDb.all(
      `SELECT id, deleted_at, COALESCE(account_status, 'active') AS account_status FROM users WHERE id IN (${inPlaceholders(checkIds)})`,
      ...checkIds
    );
    if (rows.some(r => isDeletedUser(r))) {
      throw new HttpError(400, `Поле «${fieldLabel}»: нельзя назначить удалённого сотрудника`, 'USER_DELETED');
    }
  }

  /* ==================== Projects ==================== */
  function normalizeCloudFolderInput(raw) {
    const rawStr = raw === undefined || raw === null ? '' : String(raw).trim();
    if (!rawStr) return '';
    if (/^[a-z]+:\/\//i.test(rawStr) || rawStr.includes('\0') || /[\x00-\x1f\x7f]/.test(rawStr)) {
      throw new HttpError(400, 'Поле «Папка в облаке»: укажите путь вида /Project/Projects/Bedek', 'INVALID_CLOUD_FOLDER');
    }
    let clean = rawStr.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
    if (!clean.startsWith('/')) clean = '/' + clean;
    if (clean.length > 1 && clean.endsWith('/')) clean = clean.slice(0, -1);
    const segs = clean.split('/').filter(Boolean);
    if (segs.some(s => s === '.' || s === '..') || clean.length > 500) {
      throw new HttpError(400, 'Поле «Папка в облаке»: недопустимый путь к папке', 'INVALID_CLOUD_FOLDER');
    }
    return segs.length ? '/' + segs.join('/') : '/';
  }

  function validateProjectFields(input, allowExistingUsers = new Set()) {
    const p = {
      name: str(input.name, 'Название', { required: true }),
      client: str(input.client, 'Клиент'),
      description: str(input.description, 'Описание', { max: 5000 }),
      status: oneOf(input.status, PSTATUS, 'planning', 'Статус'),
      priority: oneOf(input.priority, PRIO, 'medium', 'Приоритет'),
      start: dateStr(input.start, 'Начало'),
      deadline: dateStr(input.deadline, 'Дедлайн'),
      ownerId: refId(workDb, input.ownerId, 'users', 'Руководитель'),
      budget: num(input.budget, 'Бюджет'),
      cloudFolder: normalizeCloudFolderInput(input.cloudFolder),
    };
    if (p.ownerId) assertAssignableUsers([p.ownerId], 'Руководитель', allowExistingUsers);
    if (p.start && p.deadline && p.deadline < p.start) {
      throw new HttpError(400, 'Дедлайн не может быть раньше даты начала');
    }
    return p;
  }

  route('POST', '/api/projects', {}, ({ user, body, ip, userAgent }) => {
    if (!hasPermission(user, 'projects_manage')) {
      throw new HttpError(403, 'Недостаточно прав для создания проектов');
    }
    const allowed = ['name', 'client', 'description', 'status', 'priority', 'start', 'deadline', 'ownerId', 'budget', 'cloudFolder', 'memberIds'];
    rejectUnknownFields(body, allowed);
    const clean = pickAllowed(body, allowed);
    const p = validateProjectFields({
      ...clean,
      ownerId: isAdminOrAbove(user) ? (clean.ownerId ?? user.id) : user.id,
    });
    const memberIds = idList(workDb, clean.memberIds, 'Участники проекта');
    assertAssignableUsers(memberIds, 'Участники проекта');

    const dup = workDb.get(
      'SELECT id FROM projects WHERE lower(trim(name)) = lower(trim(?)) AND lower(trim(client)) = lower(trim(?))',
      p.name, p.client
    );
    if (dup) throw new HttpError(409, 'Проект с таким названием и клиентом уже существует');

    const newId = workDb.tx(() => {
      const r = workDb.run(
        `INSERT INTO projects (name, client, description, status, priority, start_date, deadline, owner_id, budget, cloud_folder)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        p.name, p.client, p.description, p.status, p.priority, p.start, p.deadline, p.ownerId, p.budget, p.cloudFolder
      );
      const pid = Number(r.lastInsertRowid);
      if (p.ownerId) {
        workDb.run("INSERT OR IGNORE INTO project_members (project_id, user_id, role) VALUES (?, ?, 'lead')", pid, p.ownerId);
      }
      for (const uid of memberIds) {
        workDb.run("INSERT OR IGNORE INTO project_members (project_id, user_id, role) VALUES (?, ?, 'member')", pid, uid);
      }
      return pid;
    });

    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'project.create',
      targetType: 'project',
      targetId: newId,
      status: 'success',
      ipAddress: ip,
      userAgent,
    });
    return getProjectOrThrow(newId);
  });

  route('PUT', '/api/projects/:id', {}, ({ user, params, body, ip, userAgent }) => {
    if (!hasPermission(user, 'projects_manage') && !isAdminOrAbove(user)) {
      throw new HttpError(403, 'Недостаточно прав для изменения проектов');
    }
    const cur = getProjectOrThrow(params.id);
    if (!canEditProject(user, cur)) {
      db.appendAuditLog({
        actorUserId: user.id,
        actorRole: user.access,
        action: 'project.update_denied',
        targetType: 'project',
        targetId: params.id,
        status: 'denied',
        ipAddress: ip,
        userAgent,
      });
      throw new HttpError(403, 'Редактировать проект может его руководитель или администратор');
    }

    const allowed = ['name', 'client', 'description', 'status', 'priority', 'start', 'deadline', 'ownerId', 'budget', 'cloudFolder'];
    rejectUnknownFields(body, allowed);
    const clean = pickAllowed(body, allowed);
    if (!isAdminOrAbove(user) && clean.ownerId !== undefined && Number(clean.ownerId) !== cur.ownerId) {
      throw new HttpError(403, 'Только администратор может сменить руководителя проекта');
    }

    const merged = {
      name: clean.name !== undefined ? clean.name : cur.name,
      client: clean.client !== undefined ? clean.client : cur.client,
      description: clean.description !== undefined ? clean.description : cur.description,
      status: clean.status !== undefined ? clean.status : cur.status,
      priority: clean.priority !== undefined ? clean.priority : cur.priority,
      start: clean.start !== undefined ? clean.start : cur.start,
      deadline: clean.deadline !== undefined ? clean.deadline : cur.deadline,
      ownerId: clean.ownerId !== undefined ? clean.ownerId : cur.ownerId,
      budget: clean.budget !== undefined ? clean.budget : cur.budget,
      cloudFolder: clean.cloudFolder !== undefined ? clean.cloudFolder : cur.cloudFolder,
    };
    const p = validateProjectFields(merged, new Set(cur.ownerId ? [Number(cur.ownerId)] : []));

    const dup = workDb.get(
      'SELECT id FROM projects WHERE lower(trim(name)) = lower(trim(?)) AND lower(trim(client)) = lower(trim(?)) AND id <> ?',
      p.name, p.client, params.id
    );
    if (dup) throw new HttpError(409, 'Проект с таким названием и клиентом уже существует');

    workDb.run(
      `UPDATE projects SET name=?, client=?, description=?, status=?, priority=?, start_date=?, deadline=?, owner_id=?, budget=?,
       cloud_folder=?, updated_at=datetime('now') WHERE id=?`,
      p.name, p.client, p.description, p.status, p.priority, p.start, p.deadline, p.ownerId, p.budget, p.cloudFolder, params.id
    );
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'project.update',
      targetType: 'project',
      targetId: params.id,
      status: 'success',
      ipAddress: ip,
      userAgent,
    });
    return getProjectOrThrow(params.id);
  });

  route('DELETE', '/api/projects/:id', {}, ({ user, params, ip, userAgent }) => {
    if (!hasPermission(user, 'projects_manage') && !isAdminOrAbove(user)) {
      throw new HttpError(403, 'Недостаточно прав для удаления проектов');
    }
    const cur = getProjectOrThrow(params.id);
    if (!canDeleteProject(user, cur)) {
      throw new HttpError(403, 'Удалить проект может только его руководитель или администратор');
    }
    workDb.run('DELETE FROM projects WHERE id = ?', params.id);
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'project.delete',
      targetType: 'project',
      targetId: params.id,
      status: 'success',
      ipAddress: ip,
      userAgent,
    });
    return { ok: true };
  });

  route('GET', '/api/projects/:id/members', {}, ({ user, params }) => {
    getProjectOrThrow(params.id);
    if (!canAccessProject(workDb, user, params.id)) {
      throw new HttpError(403, 'Нет доступа к проекту');
    }
    return workDb.all(
      `SELECT pm.user_id AS userId, pm.role, u.name, u.title, u.access
       FROM project_members pm JOIN users u ON u.id = pm.user_id
       WHERE pm.project_id = ? ORDER BY u.name`,
      params.id
    );
  });

  route('PUT', '/api/projects/:id/members', {}, ({ user, params, body }) => {
    if (!hasPermission(user, 'projects_manage') && !isAdminOrAbove(user)) {
      throw new HttpError(403, 'Недостаточно прав для управления участниками проекта');
    }
    const cur = getProjectOrThrow(params.id);
    if (!canEditProject(user, cur)) throw new HttpError(403, 'Недостаточно прав');
    const clean = pickAllowed(body, ['memberIds']);
    const memberIds = idList(workDb, clean.memberIds, 'Участники проекта');
    assertAssignableUsers(memberIds, 'Участники проекта');
    workDb.tx(() => {
      workDb.run("DELETE FROM project_members WHERE project_id = ? AND role <> 'lead'", params.id);
      for (const uid of memberIds) {
        workDb.run("INSERT OR IGNORE INTO project_members (project_id, user_id, role) VALUES (?, ?, 'member')", params.id, uid);
      }
    });
    return { ok: true };
  });

  /* ==================== Tasks, Comments & Work Hours ==================== */
  function validateTaskFields(input, allowExistingUsers = new Set()) {
    const t = {
      projectId: refId(workDb, input.projectId, 'projects', 'Проект', true),
      title: str(input.title, 'Название', { required: true }),
      description: str(input.description, 'Описание', { max: 10000 }),
      instructions: str(input.instructions, 'Инструкции', { max: 10000 }),
      status: oneOf(input.status, TSTATUS, 'todo', 'Статус'),
      workflowStatus: input.workflowStatus ? oneOf(input.workflowStatus, TASK_WORKFLOW_STATUSES, '', 'Статус процесса') : '',
      priority: oneOf(input.priority, PRIO, 'medium', 'Приоритет'),
      assigneeId: refId(workDb, input.assigneeId, 'users', 'Исполнитель'),
      reviewerId: refId(workDb, input.reviewerId, 'users', 'Проверяющий'),
      due: dueDateTimeStr(input.due, 'Срок'),
      estimate: num(input.estimate, 'Оценка'),
      coassignees: idList(workDb, input.coassignees, 'Соисполнители'),
      watchers: idList(workDb, input.watchers, 'Наблюдатели'),
      workflowType: oneOf(input.workflowType, WORKFLOW_TYPES, 'task', 'Тип задачи'),
      managerId: refId(workDb, input.managerId, 'users', 'Проверяющий менеджер'),
      directorId: refId(workDb, input.directorId, 'users', 'Утверждающий директор'),
    };
    assertAssignableUsers(
      [t.assigneeId, t.reviewerId, t.managerId, t.directorId, ...t.coassignees, ...t.watchers],
      'Исполнитель / участники задачи',
      allowExistingUsers
    );
    t.coassignees = t.coassignees.filter(id => id !== t.assigneeId);
    t.watchers = t.watchers.filter(id => id !== t.assigneeId && !t.coassignees.includes(id));
    return t;
  }

  function listTaskChecklist(taskId) {
    return workDb.all(
      `SELECT id, task_id AS taskId, position, title, done, checked_by AS checkedBy, checked_at AS checkedAt,
              created_by AS createdBy, created_at AS createdAt
       FROM task_checklist_items WHERE task_id = ? ORDER BY position, id`,
      taskId
    ).map(r => ({ ...r, done: Boolean(r.done) }));
  }

  function syncTaskChecklistSummary(taskId) {
    const stats = workDb.get(
      'SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN done = 1 THEN 1 ELSE 0 END), 0) AS completed FROM task_checklist_items WHERE task_id = ?',
      taskId
    );
    const total = Number(stats?.total || 0);
    const completed = Number(stats?.completed || 0);
    workDb.run(
      'UPDATE tasks SET checklist_total = ?, checklist_done = ?, updated_at = ? WHERE id = ?',
      total, completed, utcNowSql(), taskId
    );
    return { checklistTotal: total, checklistDone: completed };
  }

  function pickDefaultManagerId(projectId, preferredId = null) {
    const proj = workDb.get('SELECT owner_id AS ownerId FROM projects WHERE id = ?', projectId);
    const isEligibleManager = u => {
      if (!u || !u.active) return false;
      if (['manager', 'admin', 'super_admin'].includes(u.access) || Number(proj?.ownerId) === u.id) return true;
      try {
        const lead = workDb.get("SELECT 1 FROM project_members WHERE project_id = ? AND user_id = ? AND role = 'lead'", projectId, u.id);
        return Boolean(lead);
      } catch (err) {
        if (!isMissingSchemaError(err)) throw err;
        return false;
      }
    };
    if (preferredId) {
      const u = workDb.get('SELECT id, access, active FROM users WHERE id = ?', preferredId);
      if (!isEligibleManager(u)) {
        throw new HttpError(400, 'Проверяющим менеджером может быть только активный руководитель проекта, менеджер или администратор');
      }
      return u.id;
    }
    if (proj?.ownerId) {
      const owner = workDb.get('SELECT id, access, active FROM users WHERE id = ?', proj.ownerId);
      if (owner && owner.active) return owner.id;
    }
    const mgr = workDb.get("SELECT id FROM users WHERE active = 1 AND access IN ('manager','admin','super_admin') ORDER BY CASE access WHEN 'manager' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, id LIMIT 1");
    return mgr?.id || null;
  }

  function pickDefaultDirectorId(preferredId = null) {
    if (preferredId) {
      const u = workDb.get('SELECT id, access, active FROM users WHERE id = ?', preferredId);
      if (!u || !u.active || !['super_admin', 'admin'].includes(u.access)) {
        throw new HttpError(400, 'Утверждающим директором может быть только активный Admin или Super Admin');
      }
      return u.id;
    }
    const dir = workDb.get("SELECT id FROM users WHERE active = 1 AND access IN ('super_admin','admin') ORDER BY CASE access WHEN 'super_admin' THEN 0 ELSE 1 END, id LIMIT 1");
    return dir?.id || null;
  }

  function getNotifPrefs(userId) {
    try {
      let r;
      try {
        r = workDb.get(
          `SELECT user_id AS userId, enabled, notify_assigned AS notifyAssigned, notify_updated AS notifyUpdated,
                  COALESCE(notify_mail, 1) AS notifyMail,
                  COALESCE(notify_email, 0) AS notifyEmail,
                  COALESCE(task_reminder_email_allowed, 1) AS taskReminderEmailAllowed,
                  mobile_push_token AS mobilePushToken, mobile_platform AS mobilePlatform, updated_at AS updatedAt
           FROM notification_preferences WHERE user_id = ?`,
          userId
        );
      } catch (err) {
        if (!isMissingSchemaError(err)) throw err;
        try {
          r = workDb.get(
            `SELECT user_id AS userId, enabled, notify_assigned AS notifyAssigned, notify_updated AS notifyUpdated,
                    COALESCE(notify_email, 0) AS notifyEmail,
                    mobile_push_token AS mobilePushToken, mobile_platform AS mobilePlatform, updated_at AS updatedAt
             FROM notification_preferences WHERE user_id = ?`,
            userId
          );
        } catch (err2) {
          if (!isMissingSchemaError(err2)) throw err2;
          r = workDb.get(
            `SELECT user_id AS userId, enabled, notify_assigned AS notifyAssigned, notify_updated AS notifyUpdated,
                    mobile_push_token AS mobilePushToken, mobile_platform AS mobilePlatform, updated_at AS updatedAt
             FROM notification_preferences WHERE user_id = ?`,
            userId
          );
        }
      }
      if (!r) {
        return {
          userId,
          enabled: true,
          notifyAssigned: true,
          notifyUpdated: true,
          notifyMail: true,
          notifyEmail: false,
          taskReminderEmailAllowed: true,
          mobilePushToken: null,
          mobilePlatform: null,
          updatedAt: null,
        };
      }
      return {
        userId: r.userId,
        enabled: Boolean(r.enabled),
        notifyAssigned: Boolean(r.notifyAssigned),
        notifyUpdated: Boolean(r.notifyUpdated),
        notifyMail: r.notifyMail === undefined || r.notifyMail === null ? true : Boolean(r.notifyMail),
        notifyEmail: Boolean(r.notifyEmail),
        taskReminderEmailAllowed: r.taskReminderEmailAllowed === undefined || r.taskReminderEmailAllowed === null
          ? true
          : Boolean(r.taskReminderEmailAllowed),
        mobilePushToken: r.mobilePushToken || null,
        mobilePlatform: r.mobilePlatform || null,
        updatedAt: r.updatedAt || null,
      };
    } catch {
      return {
        userId,
        enabled: true,
        notifyAssigned: true,
        notifyUpdated: true,
        notifyMail: true,
        notifyEmail: false,
        taskReminderEmailAllowed: true,
        mobilePushToken: null,
        mobilePlatform: null,
        updatedAt: null,
      };
    }
  }

  function upsertNotifPrefs(userId, patch = {}) {
    const cur = getNotifPrefs(userId);
    const enabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : (cur.enabled ? 1 : 0);
    const notifyAssigned = patch.notifyAssigned !== undefined ? (patch.notifyAssigned ? 1 : 0) : (cur.notifyAssigned ? 1 : 0);
    const notifyUpdated = patch.notifyUpdated !== undefined ? (patch.notifyUpdated ? 1 : 0) : (cur.notifyUpdated ? 1 : 0);
    const notifyMail = patch.notifyMail !== undefined ? (patch.notifyMail ? 1 : 0) : (cur.notifyMail ? 1 : 0);
    const notifyEmail = patch.notifyEmail !== undefined ? (patch.notifyEmail ? 1 : 0) : (cur.notifyEmail ? 1 : 0);
    const mobilePushToken = patch.mobilePushToken !== undefined
      ? (patch.mobilePushToken ? str(patch.mobilePushToken, 'Push Token', { max: 255 }) : null)
      : cur.mobilePushToken;
    let mobilePlatform = cur.mobilePlatform;
    if (patch.mobilePlatform !== undefined) {
      const plat = patch.mobilePlatform ? String(patch.mobilePlatform).trim().toLowerCase() : null;
      if (plat && !['web', 'android', 'ios'].includes(plat)) {
        throw new HttpError(400, 'Недопустимая платформа уведомлений');
      }
      mobilePlatform = plat || null;
    }
    const nowSql = utcNowSql();
    workDb.tx(() => {
      const existing = workDb.get('SELECT user_id FROM notification_preferences WHERE user_id = ?', userId);
      try {
        if (existing) {
          workDb.run(
            `UPDATE notification_preferences
             SET enabled = ?, notify_assigned = ?, notify_updated = ?, notify_mail = ?, notify_email = ?, mobile_push_token = ?, mobile_platform = ?, updated_at = ?
             WHERE user_id = ?`,
            enabled, notifyAssigned, notifyUpdated, notifyMail, notifyEmail, mobilePushToken, mobilePlatform, nowSql, userId
          );
        } else {
          workDb.run(
            `INSERT INTO notification_preferences (user_id, enabled, notify_assigned, notify_updated, notify_mail, notify_email, mobile_push_token, mobile_platform, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            userId, enabled, notifyAssigned, notifyUpdated, notifyMail, notifyEmail, mobilePushToken, mobilePlatform, nowSql
          );
        }
      } catch (err) {
        if (!isMissingSchemaError(err)) throw err;
        if (existing) {
          workDb.run(
            `UPDATE notification_preferences
             SET enabled = ?, notify_assigned = ?, notify_updated = ?, mobile_push_token = ?, mobile_platform = ?, updated_at = ?
             WHERE user_id = ?`,
            enabled, notifyAssigned, notifyUpdated, mobilePushToken, mobilePlatform, nowSql, userId
          );
        } else {
          workDb.run(
            `INSERT INTO notification_preferences (user_id, enabled, notify_assigned, notify_updated, mobile_push_token, mobile_platform, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            userId, enabled, notifyAssigned, notifyUpdated, mobilePushToken, mobilePlatform, nowSql
          );
        }
      }
    });
    return getNotifPrefs(userId);
  }

  function resolveNotificationTargetUrl({ url = '', taskId = null, projectId = null, discussionId = null, type = '' }) {
    const clean = String(url || '').trim();
    if (clean && /^\/#[a-z0-9/_-]+(?:\?[a-z0-9_=&-]+)?$/i.test(clean)) return clean;
    if (taskId) return `/#task/${Number(taskId)}`;
    if (projectId && discussionId) return `/#project/${Number(projectId)}/discussions/${Number(discussionId)}`;
    if (projectId && (String(type).startsWith('discussion_') || type === 'suggestion_status')) {
      return `/#project/${Number(projectId)}/discussions`;
    }
    if (projectId) return `/#project/${Number(projectId)}`;
    return '/#board';
  }

  function extractMentionedUserIdsForTask(task, text, actorUserId, explicitIds = []) {
    const candidates = workDb.all(
      "SELECT id, name, email, access FROM users WHERE active = 1 AND deleted_at IS NULL AND COALESCE(account_status, 'active') = 'active'"
    );
    return resolveExplicitAndTextMentions({
      candidates,
      text,
      actorUserId,
      explicitIds,
      canAccess: u => canViewTask(workDb, u, task),
      allowEmail: true,
      allowFirstName: true,
    });
  }

  function parseMentionIdsField(raw, max = 20) {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw)) throw new HttpError(400, 'Поле «Упоминания» должно быть массивом');
    const ids = [...new Set(raw.map(Number))];
    if (ids.some(n => !Number.isInteger(n) || n <= 0)) throw new HttpError(400, 'Некорректный ID сотрудника в упоминаниях');
    if (ids.length > max) throw new HttpError(400, `Не более ${max} упоминаний`);
    return ids;
  }

  async function dispatchExpoPushBatch(expoBatch, expoTokenUsers = []) {
    const out = { sent: 0, cleaned: 0, ticketStatus: '', errors: [] };
    if (!expoBatch.length || typeof fetch !== 'function') return out;
    const customExpoUrl = cfg.expoPushUrl || process.env.EXPO_PUSH_URL || '';
    if (cfg.isTest && !customExpoUrl) {
      return { sent: expoBatch.length, cleaned: 0, ticketStatus: 'test_skipped', errors: [] };
    }
    const expoUrl = String(customExpoUrl || 'https://exp.host/--/api/v2/push/send');
    try {
      const res = await fetch(expoUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(expoBatch),
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) {
        out.errors.push(`Expo HTTP ${res.status}`);
        console.error('[PUSH_DELIVERY_ERROR] expo HTTP', res.status);
        const uids = [...new Set((expoTokenUsers || []).map(x => Number(x?.userId)).filter(id => Number.isInteger(id) && id > 0))];
        for (const uid of uids) {
          recordEmployeeIncident(workDb, {
            employeeId: uid,
            component: 'notifications',
            category: 'notification_failed',
            severity: 'medium',
            message: `Ошибка доставки мобильного push-уведомления (HTTP ${res.status})`,
            errorCode: `EXPO_HTTP_${res.status}`,
          });
        }
        return out;
      }
      const payload = await res.json().catch(() => null);
      const tickets = Array.isArray(payload?.data) ? payload.data : [];
      for (let i = 0; i < tickets.length; i++) {
        const ticket = tickets[i];
        if (ticket?.status === 'ok') {
          out.sent++;
          if (!out.ticketStatus) out.ticketStatus = 'ok';
        } else if (ticket?.status === 'error') {
          const code = ticket.details?.error || ticket.message || 'ticket_error';
          out.ticketStatus = out.ticketStatus || code;
          out.errors.push(String(code).slice(0, 120));
          console.error('[PUSH_DELIVERY_ERROR] expo ticket:', code);
          const uid = Number(expoTokenUsers[i]?.userId || 0);
          if (uid > 0) {
            recordEmployeeIncident(workDb, {
              employeeId: uid,
              component: 'notifications',
              category: 'notification_failed',
              severity: 'medium',
              message: `Ошибка доставки мобильного push-уведомления: ${String(code).slice(0, 120)}`,
              errorCode: String(code).replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64) || 'EXPO_TICKET_ERROR',
            });
          }
          if (ticket.details?.error === 'DeviceNotRegistered' && expoTokenUsers[i]) {
            try {
              workDb.run(
                'UPDATE notification_preferences SET mobile_push_token = NULL, updated_at = ? WHERE user_id = ? AND mobile_push_token = ?',
                utcNowSql(), expoTokenUsers[i].userId, expoTokenUsers[i].token
              );
              out.cleaned++;
            } catch { /* ignore cleanup on schema mismatch */ }
          }
        }
      }
      if (!tickets.length && expoBatch.length) {
        out.sent = expoBatch.length;
        out.ticketStatus = 'accepted';
      }
    } catch (err) {
      const msg = String(err?.message || 'expo_network_error').slice(0, 120);
      out.errors.push(msg);
      console.error('[PUSH_DELIVERY_ERROR] expo:', msg);
      const uids = [...new Set((expoTokenUsers || []).map(x => Number(x?.userId)).filter(id => Number.isInteger(id) && id > 0))];
      for (const uid of uids) {
        recordEmployeeIncident(workDb, {
          employeeId: uid,
          component: 'notifications',
          category: 'notification_failed',
          severity: 'medium',
          message: `Ошибка доставки мобильного push-уведомления: ${msg}`,
          errorCode: 'EXPO_NETWORK_ERROR',
        });
      }
    }
    return out;
  }

  function sendTaskNotifications({
    recipientIds = [],
    type = 'task_assigned',
    title = '',
    body = '',
    i18n = null,
    taskId = null,
    projectId = null,
    discussionId = null,
    url = '',
    actorUserId = null,
    allowDuplicate = false,
    deliverInApp = true,
    deliverPush = true,
  }) {
    if (!deliverInApp && !deliverPush) return { inserted: 0, skippedDuplicates: 0, errors: [] };
    const ids = [...new Set(recipientIds.map(Number).filter(id => Number.isInteger(id) && id > 0 && id !== actorUserId))];
    if (!ids.length) return { inserted: 0, skippedDuplicates: 0, errors: [] };
    const summary = { inserted: 0, skippedDuplicates: 0, errors: [], webPushQueued: 0, expoQueued: 0 };
    try {
      const ph = inPlaceholders(ids);
      let rows;
      try {
        rows = workDb.all(
          `SELECT u.id, u.preferred_language AS preferredLanguage, u.invite_lang AS inviteLang, u.nationality,
                  np.enabled, np.notify_assigned AS notifyAssigned, np.notify_updated AS notifyUpdated,
                  COALESCE(np.notify_mail, 1) AS notifyMail,
                  np.mobile_push_token AS mobilePushToken
           FROM users u
           LEFT JOIN notification_preferences np ON np.user_id = u.id
           WHERE u.active = 1 AND u.deleted_at IS NULL AND COALESCE(u.account_status, 'active') = 'active' AND u.id IN (${ph})`,
          ...ids
        );
      } catch (qErr) {
        if (!isMissingSchemaError(qErr)) throw qErr;
        try {
          rows = workDb.all(
            `SELECT u.id, '' AS preferredLanguage, '' AS inviteLang, '' AS nationality,
                    up.prefs_json AS prefsJson,
                    np.enabled, np.notify_assigned AS notifyAssigned, np.notify_updated AS notifyUpdated,
                    COALESCE(np.notify_mail, 1) AS notifyMail,
                    np.mobile_push_token AS mobilePushToken
             FROM users u
             LEFT JOIN notification_preferences np ON np.user_id = u.id
             LEFT JOIN user_preferences up ON up.user_id = u.id
             WHERE u.active = 1 AND u.deleted_at IS NULL AND COALESCE(u.account_status, 'active') = 'active' AND u.id IN (${ph})`,
            ...ids
          );
        } catch (qErr2) {
          if (!isMissingSchemaError(qErr2)) throw qErr2;
          rows = workDb.all(
            `SELECT u.id
             FROM users u
             WHERE u.active = 1 AND u.id IN (${ph})`,
            ...ids
          );
        }
      }
      const nowMs = Date.now();
      const nowSql = utcNowSql();
      const dedupeCutoffSql = new Date(nowMs - 45_000).toISOString().slice(0, 19).replace('T', ' ');
      const targetUrl = resolveNotificationTargetUrl({ url, taskId, projectId, discussionId, type });
      const expoBatch = [];
      const expoTokenUsers = [];
      const webPushBatch = [];
      for (const r of rows) {
        const isEnabled = r.enabled === null || r.enabled === undefined ? true : Boolean(r.enabled);
        const typeAllowed = type === 'task_assigned'
          ? (r.notifyAssigned === null || r.notifyAssigned === undefined ? true : Boolean(r.notifyAssigned))
          : ((type === 'mail_received' || type === 'mail_received_batch')
            ? (r.notifyMail === null || r.notifyMail === undefined ? true : Boolean(r.notifyMail))
            : (r.notifyUpdated === null || r.notifyUpdated === undefined ? true : Boolean(r.notifyUpdated)));
        if (!isEnabled || !typeAllowed) continue;

        let prefLang = '';
        if (!r.preferredLanguage && r.prefsJson) {
          try { prefLang = JSON.parse(r.prefsJson)?.language || ''; } catch { prefLang = ''; }
        }
        const lang = normalizeServerLang(r.preferredLanguage || prefLang || '', r.nationality || '');
        const rendered = i18n?.key
          ? renderServerNotification(lang, i18n.key, { title, body, ...(i18n.params || {}) })
          : { title, body };
        const cleanTitle = String(rendered.title || title || '').slice(0, 190);
        const cleanBody = String(rendered.body || body || '').slice(0, 1000);

        if (!allowDuplicate) {
          const dup = workDb.get(
            `SELECT id FROM notifications
             WHERE user_id = ? AND type = ? AND COALESCE(task_id, 0) = ? AND COALESCE(project_id, 0) = ?
               AND COALESCE(discussion_id, 0) = ? AND title = ? AND created_at >= ?
             LIMIT 1`,
            r.id, type, Number(taskId || 0), Number(projectId || 0), Number(discussionId || 0), cleanTitle, dedupeCutoffSql
          );
          if (dup) {
            summary.skippedDuplicates++;
            continue;
          }
        }

        let notifId = null;
        if (deliverInApp) {
          try {
            const ins = workDb.run(
              `INSERT INTO notifications (user_id, type, title, body, task_id, project_id, discussion_id, target_url, actor_user_id, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              r.id, type, cleanTitle, cleanBody, taskId, projectId, discussionId, targetUrl, actorUserId, nowSql
            );
            notifId = Number(ins.lastInsertRowid || 0) || null;
            summary.inserted++;
          } catch (insErr) {
            if (!isMissingSchemaError(insErr)) {
              console.error('[NOTIFICATION_INSERT_ERROR]', insErr.message);
              summary.errors.push(String(insErr.message || 'insert_failed').slice(0, 120));
              continue;
            }
            const ins = workDb.run(
              `INSERT INTO notifications (user_id, type, title, body, task_id, project_id, actor_user_id, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
              r.id, type, cleanTitle, cleanBody, taskId, projectId, actorUserId, nowSql
            );
            notifId = Number(ins.lastInsertRowid || 0) || null;
            summary.inserted++;
          }
        }
        if (deliverPush) {
          webPushBatch.push({
            userId: r.id,
            notificationId: notifId,
            type,
            title: cleanTitle,
            body: cleanBody,
            tag: notifId ? `smarttech-notif-${notifId}` : `smarttech-${type}-${taskId || projectId || 'ev'}`,
            url: targetUrl,
            taskId,
            projectId,
            discussionId,
          });
          summary.webPushQueued++;
          if ((!cfg.isTest || cfg.expoPushUrl || process.env.EXPO_PUSH_URL) && r.mobilePushToken && /^Expo(nent)?PushToken\[[^\]]+\]$/.test(r.mobilePushToken)) {
            expoTokenUsers.push({ userId: r.id, token: r.mobilePushToken });
            expoBatch.push({
              to: r.mobilePushToken,
              sound: 'default',
              title: cleanTitle.slice(0, 120),
              body: cleanBody.slice(0, 240),
              data: { notificationId: notifId, taskId, projectId, discussionId, type, url: targetUrl },
            });
            summary.expoQueued++;
          }
        }
      }
      if (webPushBatch.length) {
        sendWebPushBatch(workDb, cfg, webPushBatch).then(res => {
          for (const fd of (res?.failedDeliveries || [])) {
            if (!fd?.userId) continue;
            recordEmployeeIncident(workDb, {
              employeeId: fd.userId,
              component: 'notifications',
              category: 'notification_failed',
              severity: 'medium',
              message: `Ошибка доставки Web Push уведомления: ${String(fd.error || 'Push error').slice(0, 180)}`,
              errorCode: fd.status ? `WEBPUSH_HTTP_${fd.status}` : 'WEBPUSH_ERROR',
            });
          }
        }).catch(err => {
          console.error('[PUSH_DELIVERY_ERROR] web-push:', err?.message || err);
        });
      }
      if (expoBatch.length && typeof fetch === 'function') {
        dispatchExpoPushBatch(expoBatch, expoTokenUsers).catch(() => {});
      }
    } catch (err) {
      if (!isMissingSchemaError(err)) {
        console.error('[NOTIFICATION_ERROR]', err?.message || err);
        summary.errors.push(String(err?.message || 'notification_error').slice(0, 120));
      }
    }
    return summary;
  }

  function isArchivedTaskRecord(t) {
    return Boolean(t && (t.status === 'done' || t.status === 'cancelled' || t.approvalStage === 'approved'));
  }

  function canReopenArchivedTask(user, task, projectOwnerId = null) {
    if (!user || !task) return false;
    if (isAdminOrAbove(user)) return true;
    const ownerId = projectOwnerId !== null
      ? Number(projectOwnerId)
      : Number(workDb.get('SELECT owner_id AS ownerId FROM projects WHERE id = ?', task.projectId)?.ownerId || 0);
    if (ownerId && ownerId === Number(user.id)) return true;
    if (task.managerId && Number(task.managerId) === Number(user.id)) return true;
    if (user.access === 'manager' && (canAccessProject(workDb, user, task.projectId) || canViewTask(workDb, user, task))) {
      return true;
    }
    return false;
  }

  function listTaskAttachments(taskId) {
    const directFiles = workDb.all(
      `SELECT f.id, f.uuid, f.owner_id AS ownerId, COALESCE(u.name, '') AS ownerName,
              f.original_name AS originalName, f.mime_type AS mimeType, f.ext,
              f.size_bytes AS sizeBytes, f.created_at AS createdAt
       FROM files f
       LEFT JOIN users u ON u.id = f.owner_id
       WHERE f.task_id = ? AND f.status = 'active'
       ORDER BY f.id DESC`,
      taskId
    ).map(f => ({
      id: Number(f.id),
      fileId: Number(f.id),
      source: 'direct',
      name: f.originalName,
      originalName: f.originalName,
      mimeType: f.mimeType || 'application/octet-stream',
      ext: f.ext || '',
      sizeBytes: Number(f.sizeBytes || 0),
      ownerId: Number(f.ownerId),
      ownerName: f.ownerName,
      attachedBy: Number(f.ownerId),
      attachedByName: f.ownerName,
      createdAt: f.createdAt,
    }));
    const directIdSet = new Set(directFiles.map(f => f.id));

    let rawLinks = [];
    try {
      rawLinks = workDb.all(
        `SELECT l.id, l.provider, l.remote_file_id, l.file_name, l.mime_type, l.size_bytes,
                l.web_url, l.preview_url, l.attached_by, l.created_at,
                l.internal_file_id,
                lf.status AS internal_status,
                lf.mime_type AS internal_mime_type,
                lf.size_bytes AS internal_size_bytes,
                COALESCE(u.name, '') AS attached_by_name
         FROM external_file_links l
         LEFT JOIN users u ON u.id = l.attached_by
         LEFT JOIN files lf ON lf.id = l.internal_file_id
         WHERE l.target_type = 'task' AND l.task_id = ?
         ORDER BY l.id DESC`,
        taskId
      );
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
      try {
        rawLinks = workDb.all(
          `SELECT l.id, l.provider, l.remote_file_id, l.file_name, l.mime_type, l.size_bytes,
                  l.web_url, l.preview_url, l.attached_by, l.created_at,
                  COALESCE(u.name, '') AS attached_by_name
           FROM external_file_links l
           LEFT JOIN users u ON u.id = l.attached_by
           WHERE l.target_type = 'task' AND l.task_id = ?
           ORDER BY l.id DESC`,
          taskId
        );
      } catch (err2) {
        if (!isMissingSchemaError(err2)) throw err2;
      }
    }

    const platformIds = rawLinks
      .filter(l => l.provider === 'platform')
      .map(l => Number(l.remote_file_id))
      .filter(n => Number.isInteger(n) && n > 0);
    const platformFileMap = new Map();
    if (platformIds.length) {
      const uniquePids = [...new Set(platformIds)];
      const pRows = workDb.all(
        `SELECT f.id, f.owner_id AS ownerId, COALESCE(u.name, '') AS ownerName,
                f.original_name AS originalName, f.mime_type AS mimeType, f.ext,
                f.size_bytes AS sizeBytes, f.status
         FROM files f
         LEFT JOIN users u ON u.id = f.owner_id
         WHERE f.id IN (${inPlaceholders(uniquePids)}) AND f.status = 'active'`,
        ...uniquePids
      );
      for (const pf of pRows) platformFileMap.set(Number(pf.id), pf);
    }

    const platformLinks = [];
    const nextcloud = [];
    const googleDrive = [];
    for (const l of rawLinks) {
      if (l.internal_file_id && directIdSet.has(Number(l.internal_file_id))) continue;
      if (l.provider === 'platform') {
        const fid = Number(l.remote_file_id);
        const pf = platformFileMap.get(fid);
        if (!pf || directIdSet.has(fid)) continue;
        platformLinks.push({
          id: Number(l.id),
          linkId: Number(l.id),
          fileId: fid,
          source: 'platform',
          name: pf.originalName,
          originalName: pf.originalName,
          mimeType: pf.mimeType || 'application/octet-stream',
          ext: pf.ext || '',
          sizeBytes: Number(pf.sizeBytes || 0),
          ownerId: Number(pf.ownerId),
          ownerName: pf.ownerName,
          attachedBy: l.attached_by ? Number(l.attached_by) : null,
          attachedByName: l.attached_by_name || pf.ownerName || '',
          createdAt: l.created_at,
        });
      } else if (l.provider === 'nextcloud') {
        const intId = l.internal_file_id ? Number(l.internal_file_id) : null;
        nextcloud.push({
          id: Number(l.id),
          linkId: Number(l.id),
          provider: 'nextcloud',
          source: 'nextcloud',
          fileId: l.remote_file_id,
          path: l.preview_url || '',
          name: l.file_name,
          mimeType: l.mime_type || l.internal_mime_type || 'application/octet-stream',
          sizeBytes: Number(l.size_bytes || l.internal_size_bytes || 0),
          webUrl: l.web_url || '',
          previewUrl: l.preview_url || '',
          attachedBy: l.attached_by ? Number(l.attached_by) : null,
          attachedByName: l.attached_by_name || '',
          createdAt: l.created_at,
          internalFileId: intId,
          internalDownloadUrl: intId ? `/api/v1/files/${intId}/download` : '',
          internalPreviewUrl: intId ? `/api/v1/files/${intId}/download?inline=1` : '',
          internalMimeType: l.internal_mime_type || '',
          internalAvailable: Boolean(intId && l.internal_status === 'active'),
          readOnly: true,
        });
      } else if (l.provider === 'google_drive') {
        const intId = l.internal_file_id ? Number(l.internal_file_id) : null;
        googleDrive.push({
          id: Number(l.id),
          linkId: Number(l.id),
          provider: 'google_drive',
          source: 'google_drive',
          fileId: l.remote_file_id,
          name: l.file_name,
          mimeType: l.mime_type || l.internal_mime_type || 'application/octet-stream',
          sizeBytes: Number(l.size_bytes || l.internal_size_bytes || 0),
          webUrl: l.web_url || '',
          previewUrl: l.preview_url || '',
          attachedBy: l.attached_by ? Number(l.attached_by) : null,
          attachedByName: l.attached_by_name || '',
          createdAt: l.created_at,
          internalFileId: intId,
          internalDownloadUrl: intId ? `/api/v1/files/${intId}/download` : '',
          internalPreviewUrl: intId ? `/api/v1/files/${intId}/download?inline=1` : '',
          internalMimeType: l.internal_mime_type || '',
          internalAvailable: Boolean(intId && l.internal_status === 'active'),
          readOnly: true,
        });
      }
    }

    const allNames = [
      ...directFiles.map(x => x.name),
      ...platformLinks.map(x => x.name),
      ...nextcloud.map(x => x.name),
      ...googleDrive.map(x => x.name),
    ];
    return {
      directFiles,
      platformLinks,
      nextcloud,
      googleDrive,
      totalCount: allNames.length,
      previewNames: allNames.slice(0, 3),
    };
  }

  function formatAttachmentNotifSuffix(names = [], total = names.length) {
    const n = Number(total || 0);
    if (!n) return '';
    const sample = names.filter(Boolean).slice(0, 3).map(s => String(s).slice(0, 48)).join(', ');
    return ` · 📎 Файлов: ${n}${sample ? ` (${sample}${n > 3 ? '…' : ''})` : ''}`;
  }

  function validatePlatformAttachmentFiles(user, rawIds) {
    if (rawIds === undefined || rawIds === null) return [];
    if (!Array.isArray(rawIds)) throw new HttpError(400, 'existingFileIds должен быть массивом');
    if (rawIds.length > 30) throw new HttpError(400, 'Можно прикрепить не более 30 существующих файлов за раз');
    const uniqueIds = [];
    for (const raw of rawIds) {
      const id = Number(raw);
      if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'Некорректный ID файла платформы');
      if (!uniqueIds.includes(id)) uniqueIds.push(id);
    }
    const files = [];
    for (const fid of uniqueIds) {
      const f = workDb.get(
        `SELECT id, owner_id AS ownerId, task_id AS taskId, project_id AS projectId,
                original_name AS originalName, mime_type AS mimeType, size_bytes AS sizeBytes, status
         FROM files WHERE id = ?`,
        fid
      );
      if (!f || f.status !== 'active') throw new HttpError(404, `Файл #${fid} не найден или находится в корзине`);
      if (Number(f.ownerId) !== user.id && !isAdminOrAbove(user)) {
        throw new HttpError(403, `Нет доступа к файлу «${f.originalName}»`);
      }
      files.push(f);
    }
    return files;
  }

  function insertPlatformFileLinks(user, task, files, { ip = '', userAgent = '' } = {}) {
    const linked = [];
    for (const f of files) {
      if (Number(f.taskId) === Number(task.id)) continue;
      const dup = workDb.get(
        `SELECT id FROM external_file_links
         WHERE provider = 'platform' AND target_type = 'task' AND task_id = ? AND remote_file_id = ?
         LIMIT 1`,
        task.id, String(f.id)
      );
      if (dup) continue;
      try {
        workDb.run(
          `INSERT INTO external_file_links (
             provider, remote_file_id, file_name, mime_type, size_bytes, web_url, preview_url,
             internal_file_id, target_type, project_id, task_id, comment_id, owner_user_id, doc_scope, attached_by
           ) VALUES ('platform', ?, ?, ?, ?, '', '', ?, 'task', ?, ?, NULL, NULL, '', ?)`,
          String(f.id),
          String(f.originalName || 'file').slice(0, 255),
          String(f.mimeType || 'application/octet-stream').slice(0, 120),
          Number(f.sizeBytes || 0),
          f.id,
          task.projectId,
          task.id,
          user.id
        );
      } catch (err) {
        if (!isMissingSchemaError(err)) throw err;
        workDb.run(
          `INSERT INTO external_file_links (
             provider, remote_file_id, file_name, mime_type, size_bytes, web_url, preview_url,
             target_type, project_id, task_id, comment_id, owner_user_id, doc_scope, attached_by
           ) VALUES ('platform', ?, ?, ?, ?, '', '', 'task', ?, ?, NULL, NULL, '', ?)`,
          String(f.id),
          String(f.originalName || 'file').slice(0, 255),
          String(f.mimeType || 'application/octet-stream').slice(0, 120),
          Number(f.sizeBytes || 0),
          task.projectId,
          task.id,
          user.id
        );
      }
      linked.push(f);
    }
    if (linked.length) {
      db.appendAuditLog({
        actorUserId: user.id,
        actorRole: user.access,
        action: 'task.attach_platform_file',
        targetType: 'task',
        targetId: task.id,
        status: 'success',
        ipAddress: ip,
        userAgent,
        details: { fileIds: linked.map(f => f.id), fileNames: linked.map(f => f.originalName) },
      });
    }
    return linked;
  }

  /* ==================== Completed Tasks Archive ==================== */
  route('GET', '/api/tasks/archive', {}, ({ user, url }) => {
    if (!hasPermission(user, 'board') && !hasPermission(user, 'projects')) {
      throw new HttpError(403, 'Нет доступа к архиву завершённых задач');
    }
    const q = String(url.searchParams.get('q') || '').trim().toLowerCase().slice(0, 160);
    const employeeParam = url.searchParams.get('employeeId');
    const projectParam = url.searchParams.get('projectId');
    const departmentParam = String(url.searchParams.get('department') || '').trim().slice(0, 120);
    const dateFromRaw = String(url.searchParams.get('dateFrom') || '').trim();
    const dateToRaw = String(url.searchParams.get('dateTo') || '').trim();
    const dateFrom = dateFromRaw ? dateStr(dateFromRaw, 'Дата с') : '';
    const dateTo = dateToRaw ? dateStr(dateToRaw, 'Дата по') : '';
    const employeeId = employeeParam ? Number(employeeParam) : null;
    const projectId = projectParam ? Number(projectParam) : null;
    if (employeeId !== null && (!Number.isInteger(employeeId) || employeeId <= 0)) {
      throw new HttpError(400, 'Некорректный фильтр сотрудника');
    }
    if (projectId !== null && (!Number.isInteger(projectId) || projectId <= 0)) {
      throw new HttpError(400, 'Некорректный фильтр проекта');
    }
    const page = Math.max(1, Number.parseInt(url.searchParams.get('page') || '1', 10) || 1);
    const pageSize = Math.min(100, Math.max(5, Number.parseInt(url.searchParams.get('pageSize') || '25', 10) || 25));

    const visible = accessibleProjectIds(workDb, user);
    let rawTasks = [];
    const runArchiveQuery = (scopeWhere = '', legacyScopeWhere = scopeWhere, params = [], legacyParams = params) => {
      const archiveCond = "(t.status IN ('done', 'cancelled') OR t.approval_stage = 'approved' OR COALESCE(t.workflow_status, 'assigned') = 'archived')";
      const legacyArchiveCond = "t.status = 'done'";
      const fullWhere = scopeWhere ? `WHERE ${archiveCond} AND (${scopeWhere})` : `WHERE ${archiveCond}`;
      const fullLegacyWhere = legacyScopeWhere ? `WHERE ${legacyArchiveCond} AND (${legacyScopeWhere})` : `WHERE ${legacyArchiveCond}`;
      try {
        return workDb.all(`SELECT ${TASK_COLS} FROM tasks t ${fullWhere} ORDER BY t.updated_at DESC, t.id DESC`, ...params).map(hydrateTaskDefaults);
      } catch (err) {
        if (!isMissingSchemaError(err)) throw err;
        return workDb.all(`SELECT ${LEGACY_TASK_COLS} FROM tasks t ${fullLegacyWhere} ORDER BY t.updated_at DESC, t.id DESC`, ...legacyParams).map(hydrateTaskDefaults);
      }
    };

    if (visible === null) {
      rawTasks = withMembers(runArchiveQuery());
    } else {
      const visList = [...visible];
      if (visList.length) {
        const ph = inPlaceholders(visList);
        rawTasks = withMembers(runArchiveQuery(
          `t.project_id IN (${ph}) OR t.assignee_id = ? OR t.created_by = ? OR t.manager_id = ? OR t.director_id = ?
           OR EXISTS (SELECT 1 FROM task_members tm WHERE tm.task_id = t.id AND tm.user_id = ?)`,
          `t.project_id IN (${ph}) OR t.assignee_id = ? OR t.created_by = ?
           OR EXISTS (SELECT 1 FROM task_members tm WHERE tm.task_id = t.id AND tm.user_id = ?)`,
          [...visList, user.id, user.id, user.id, user.id, user.id],
          [...visList, user.id, user.id, user.id]
        ));
      } else {
        rawTasks = withMembers(runArchiveQuery(
          `t.assignee_id = ? OR t.created_by = ? OR t.manager_id = ? OR t.director_id = ?
           OR EXISTS (SELECT 1 FROM task_members tm WHERE tm.task_id = t.id AND tm.user_id = ?)`,
          `t.assignee_id = ? OR t.created_by = ?
           OR EXISTS (SELECT 1 FROM task_members tm WHERE tm.task_id = t.id AND tm.user_id = ?)`,
          [user.id, user.id, user.id, user.id, user.id],
          [user.id, user.id, user.id]
        ));
      }
    }

    const projectRows = workDb.all('SELECT id, name, owner_id AS ownerId FROM projects');
    const projectMap = new Map(projectRows.map(p => [Number(p.id), p]));
    const userRows = workDb.all('SELECT id, name, active, access FROM users');
    const userMap = new Map(userRows.map(u => [Number(u.id), u]));

    const deptByUser = new Map();
    try {
      const epRows = workDb.all("SELECT user_id AS userId, COALESCE(department, '') AS department FROM employee_profiles");
      for (const ep of epRows) {
        const d = String(ep.department || '').trim();
        if (d) deptByUser.set(Number(ep.userId), d);
      }
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
    }
    try {
      const uDeptRows = workDb.all("SELECT id AS userId, COALESCE(department, '') AS department FROM users");
      for (const ur of uDeptRows) {
        const uid = Number(ur.userId);
        const d = String(ur.department || '').trim();
        if (d && !deptByUser.has(uid)) deptByUser.set(uid, d);
      }
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
    }

    const taskIds = rawTasks.map(t => Number(t.id));
    const directCountMap = new Map();
    const linkCountMap = new Map();
    const commentCountMap = new Map();
    const completedAtAuditMap = new Map();

    if (taskIds.length) {
      const ph = inPlaceholders(taskIds);
      try {
        for (const r of workDb.all(`SELECT task_id AS taskId, COUNT(*) AS n FROM files WHERE status = 'active' AND task_id IN (${ph}) GROUP BY task_id`, ...taskIds)) {
          directCountMap.set(Number(r.taskId), Number(r.n || 0));
        }
      } catch (err) {
        if (!isMissingSchemaError(err)) throw err;
      }
      try {
        const linkRows = workDb.all(
          `SELECT task_id AS taskId, provider, remote_file_id AS remoteFileId
           FROM external_file_links
           WHERE target_type = 'task' AND task_id IN (${ph})`,
          ...taskIds
        );
        const platIds = [...new Set(
          linkRows
            .filter(r => r.provider === 'platform')
            .map(r => Number(r.remoteFileId))
            .filter(n => Number.isInteger(n) && n > 0)
        )];
        const activePlatSet = new Set();
        if (platIds.length) {
          for (const pf of workDb.all(`SELECT id FROM files WHERE status = 'active' AND id IN (${inPlaceholders(platIds)})`, ...platIds)) {
            activePlatSet.add(Number(pf.id));
          }
        }
        for (const r of linkRows) {
          if (r.provider === 'platform' && !activePlatSet.has(Number(r.remoteFileId))) continue;
          const tid = Number(r.taskId);
          linkCountMap.set(tid, (linkCountMap.get(tid) || 0) + 1);
        }
      } catch (err) {
        if (!isMissingSchemaError(err)) throw err;
      }
      for (const r of workDb.all(`SELECT task_id AS taskId, COUNT(*) AS n FROM comments WHERE task_id IN (${ph}) GROUP BY task_id`, ...taskIds)) {
        commentCountMap.set(Number(r.taskId), Number(r.n || 0));
      }
      try {
        const idStrs = taskIds.map(String);
        const aph = inPlaceholders(idStrs);
        for (const r of db.all(
          `SELECT target_id AS targetId, MAX(ts) AS completedTs
           FROM audit_logs
           WHERE target_type = 'task' AND target_id IN (${aph})
             AND action IN ('task.completed', 'task.approval_director_approve')
           GROUP BY target_id`,
          ...idStrs
        )) {
          if (r.completedTs) completedAtAuditMap.set(Number(r.targetId), String(r.completedTs));
        }
      } catch (err) {
        if (!isMissingSchemaError(err)) throw err;
      }
    }

    const enrichedAll = rawTasks.map(t => {
      const proj = projectMap.get(Number(t.projectId));
      const assignee = t.assigneeId ? userMap.get(Number(t.assigneeId)) : null;
      const creator = t.createdBy ? userMap.get(Number(t.createdBy)) : null;
      const mgrAppr = t.managerApprovedBy ? userMap.get(Number(t.managerApprovedBy)) : null;
      const dirAppr = t.directorApprovedBy ? userMap.get(Number(t.directorApprovedBy)) : null;
      const participantIds = [
        t.assigneeId,
        t.createdBy,
        t.managerId,
        t.directorId,
        t.managerApprovedBy,
        t.directorApprovedBy,
        ...(t.coassignees || []),
        ...(t.watchers || []),
      ].map(Number).filter(n => Number.isInteger(n) && n > 0);
      const deptSet = new Set();
      if (t.assigneeId && deptByUser.has(Number(t.assigneeId))) deptSet.add(deptByUser.get(Number(t.assigneeId)));
      for (const uid of (t.coassignees || [])) {
        if (deptByUser.has(Number(uid))) deptSet.add(deptByUser.get(Number(uid)));
      }
      if (t.createdBy && deptByUser.has(Number(t.createdBy))) deptSet.add(deptByUser.get(Number(t.createdBy)));
      const completedAt = t.completedAt || t.directorApprovedAt || completedAtAuditMap.get(Number(t.id)) || t.updatedAt || t.createdAt || '';
      const completedDateKey = String(completedAt).slice(0, 10);
      return {
        ...t,
        completedAt,
        completedDateKey,
        projectName: proj?.name || '',
        assigneeName: assignee?.name || '',
        assigneeDepartment: (t.assigneeId && deptByUser.get(Number(t.assigneeId))) || '',
        departments: [...deptSet],
        creatorName: creator?.name || '',
        managerApprovedByName: mgrAppr?.name || '',
        directorApprovedByName: dirAppr?.name || '',
        attachmentCount: (directCountMap.get(Number(t.id)) || 0) + (linkCountMap.get(Number(t.id)) || 0),
        commentCount: commentCountMap.get(Number(t.id)) || 0,
        canReopen: canReopenArchivedTask(user, t, proj?.ownerId ?? 0),
        _participantSet: new Set(participantIds),
      };
    }).sort((a, b) => String(b.completedAt || '').localeCompare(String(a.completedAt || '')) || (Number(b.id) - Number(a.id)));

    // Build RBAC-safe filter options from visible archived tasks + visible projects/users
    const filterProjectsMap = new Map();
    const filterEmployeesMap = new Map();
    const filterDeptsSet = new Set();
    for (const item of enrichedAll) {
      if (item.projectId && item.projectName) {
        filterProjectsMap.set(Number(item.projectId), { id: Number(item.projectId), name: item.projectName });
      }
      for (const uid of item._participantSet) {
        const u = userMap.get(uid);
        if (u) filterEmployeesMap.set(uid, { id: uid, name: u.name, active: Boolean(u.active) });
      }
      for (const d of item.departments) filterDeptsSet.add(d);
    }
    if (visible === null) {
      for (const p of projectRows) filterProjectsMap.set(Number(p.id), { id: Number(p.id), name: p.name });
      for (const d of deptByUser.values()) filterDeptsSet.add(d);
    } else {
      for (const pid of visible) {
        const p = projectMap.get(Number(pid));
        if (p) filterProjectsMap.set(Number(p.id), { id: Number(p.id), name: p.name });
      }
    }

    const thirtyDaysAgoKey = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);
    const stats = {
      total: enrichedAll.length,
      approved: enrichedAll.filter(x => x.approvalStage === 'approved').length,
      last30Days: enrichedAll.filter(x => x.completedDateKey >= thirtyDaysAgoKey).length,
    };

    const deptLower = departmentParam.toLowerCase();
    const filtered = enrichedAll.filter(item => {
      if (projectId && Number(item.projectId) !== projectId) return false;
      if (employeeId && !item._participantSet.has(employeeId)) return false;
      if (deptLower && !item.departments.some(d => d.toLowerCase() === deptLower)) return false;
      if (dateFrom && item.completedDateKey && item.completedDateKey < dateFrom) return false;
      if (dateTo && item.completedDateKey && item.completedDateKey > dateTo) return false;
      if (q) {
        const hay = `${item.title} ${item.description} #tk-${item.id} ${item.projectName} ${item.assigneeName} ${item.assigneeDepartment}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const safePage = Math.min(page, totalPages);
    const start = (safePage - 1) * pageSize;
    const items = filtered.slice(start, start + pageSize).map(({ _participantSet, completedDateKey, ...rest }) => rest);

    return {
      items,
      stats,
      pagination: { page: safePage, pageSize, total, totalPages },
      filters: {
        projects: [...filterProjectsMap.values()].sort((a, b) => a.name.localeCompare(b.name)),
        employees: [...filterEmployeesMap.values()].sort((a, b) => a.name.localeCompare(b.name)),
        departments: [...filterDeptsSet].sort((a, b) => a.localeCompare(b)),
      },
    };
  });

  function createTask({ user, body, ip, userAgent }, sourceId = null, cloudLinks = []) {
    if (user.access === 'hr' && !user.hasCustomPermissions) throw new HttpError(403, 'Роль HR не управляет задачами проектов');
    if (!hasPermission(user, 'tasks_manage')) throw new HttpError(403, 'У вас отключено право создания задач');
    const allowed = [
      'projectId', 'title', 'description', 'instructions', 'status', 'workflowStatus', 'priority', 'assigneeId', 'reviewerId', 'due', 'estimate',
      'coassignees', 'watchers', 'workflowType', 'managerId', 'directorId', 'checklist', 'submitForApproval',
      'existingFileIds', 'deferAssignNotify',
    ];
    rejectUnknownFields(body, allowed);
    const clean = pickAllowed(body, allowed);
    const t = validateTaskFields(clean);

    if (!isAdminOrAbove(user) && !canAccessProject(workDb, user, t.projectId)) {
      throw new HttpError(403, 'Нельзя создавать задачи в чужом проекте');
    }

    const platformFilesToLink = validatePlatformAttachmentFiles(user, clean.existingFileIds);
    const deferAssignNotify = Boolean(clean.deferAssignNotify);

    const submitForApproval = Boolean(clean.submitForApproval);
    const workflowType = submitForApproval ? 'ticket' : t.workflowType;
    const approvalStage = submitForApproval ? 'manager_review' : 'none';
    const managerId = (submitForApproval || workflowType === 'ticket')
      ? pickDefaultManagerId(t.projectId, t.managerId)
      : t.managerId;
    if (submitForApproval && !managerId) {
      throw new HttpError(400, 'Выберите проверяющего менеджера для отправки заявки на согласование');
    }
    const directorId = t.directorId ? pickDefaultDirectorId(t.directorId) : null;

    let initialChecklist = [];
    if (clean.checklist !== undefined) {
      if (!Array.isArray(clean.checklist) || clean.checklist.length > 50) {
        throw new HttpError(400, 'Чек-лист должен содержать до 50 пунктов');
      }
      initialChecklist = clean.checklist
        .map(item => (typeof item === 'string' ? item : item?.title))
        .map(s => String(s || '').trim())
        .filter(Boolean)
        .map(s => str(s, 'Пункт чек-листа', { required: true, max: 500 }));
    }

    const nowSql = utcNowSql();
    let linkedPlatform;
    const id = workDb.tx(() => {
      let newId;
      const doneAt = t.status === 'done' ? nowSql : null;
      const doneBy = t.status === 'done' ? user.id : null;
      const initWfStatus = submitForApproval
        ? 'under_review'
        : (t.workflowStatus || deriveWorkflowStatus({ status: t.status, approvalStage }));
      try {
        const r = workDb.run(
          `INSERT INTO tasks (
             project_id, title, description, instructions, status, workflow_status, priority, assignee_id, reviewer_id, due_date, estimate, created_by,
             workflow_type, approval_stage, manager_id, director_id, checklist_total, checklist_done,
             completed_at, completed_by, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
          t.projectId, t.title, t.description, t.instructions, t.status, initWfStatus, t.priority, t.assigneeId, t.reviewerId, t.due, t.estimate, user.id,
          workflowType, approvalStage, managerId, directorId, initialChecklist.length, doneAt, doneBy, nowSql, nowSql
        );
        newId = Number(r.lastInsertRowid);
      } catch (err) {
        if (!isMissingSchemaError(err)) throw err;
        try {
          const r = workDb.run(
            `INSERT INTO tasks (
               project_id, title, description, status, priority, assignee_id, due_date, estimate, created_by,
               workflow_type, approval_stage, manager_id, director_id, checklist_total, checklist_done,
               completed_at, completed_by, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
            t.projectId, t.title, t.description, t.status, t.priority, t.assigneeId, t.due, t.estimate, user.id,
            workflowType, approvalStage, managerId, directorId, initialChecklist.length, doneAt, doneBy, nowSql, nowSql
          );
          newId = Number(r.lastInsertRowid);
        } catch (err1b) {
          if (!isMissingSchemaError(err1b)) throw err1b;
          try {
            const r = workDb.run(
              `INSERT INTO tasks (
                 project_id, title, description, status, priority, assignee_id, due_date, estimate, created_by,
                 workflow_type, approval_stage, manager_id, director_id, checklist_total, checklist_done, created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
              t.projectId, t.title, t.description, t.status, t.priority, t.assigneeId, t.due, t.estimate, user.id,
              workflowType, approvalStage, managerId, directorId, initialChecklist.length, nowSql, nowSql
            );
            newId = Number(r.lastInsertRowid);
          } catch (err2) {
            if (!isMissingSchemaError(err2) || submitForApproval || initialChecklist.length) {
              if (isMissingSchemaError(err2)) {
                throw new HttpError(503, 'Для заявок и чек-листов требуется схема БД v010 (откройте раздел БД / ENV -> Инициализировать БД)');
              }
              throw err2;
            }
            const r = workDb.run(
              `INSERT INTO tasks (project_id, title, description, status, priority, assignee_id, due_date, estimate, created_by, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              t.projectId, t.title, t.description, t.status, t.priority, t.assigneeId, t.due, t.estimate, user.id, nowSql, nowSql
            );
            newId = Number(r.lastInsertRowid);
          }
        }
      }
      saveTaskMembers(newId, t);
      if (workflowApi) {
        workflowApi.syncParticipantProgressRows(
          { id: newId, assigneeId: t.assigneeId, coassignees: t.coassignees, status: t.status, approvalStage, updatedAt: nowSql },
          { removeNonResponsible: false }
        );
        workflowApi.recordWorkflowEvent({
          taskId: newId,
          actorUserId: user.id,
          eventType: 'task_created',
          toStatus: initWfStatus,
          details: { sourceId, assigneeId: t.assigneeId, reviewerId: t.reviewerId, coassignees: t.coassignees },
          nowSql,
        });
      }
      for (const [idx, title] of initialChecklist.entries()) {
        workDb.run(
          'INSERT INTO task_checklist_items (task_id, position, title, done, created_by, created_at) VALUES (?, ?, ?, 0, ?, ?)',
          newId, idx + 1, title, user.id, nowSql
        );
      }
      for (const link of cloudLinks) {
        workDb.run(
          `INSERT INTO external_file_links (
             provider, remote_file_id, file_name, mime_type, size_bytes, web_url, preview_url,
             internal_file_id, target_type, project_id, task_id, comment_id, owner_user_id, doc_scope, attached_by
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'task', ?, ?, NULL, NULL, '', ?)`,
          link.provider,
          link.remote_file_id,
          link.file_name,
          link.mime_type || 'application/octet-stream',
          Number(link.size_bytes || 0),
          link.web_url || '',
          link.preview_url || '',
          link.internal_file_id ? Number(link.internal_file_id) : null,
          t.projectId,
          newId,
          user.id
        );
      }
      linkedPlatform = insertPlatformFileLinks(user, { id: newId, projectId: t.projectId }, platformFilesToLink, { ip, userAgent });
      return newId;
    });

    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: sourceId ? 'task.duplicated' : 'task.created',
      targetType: 'task',
      targetId: id,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: {
        projectId: t.projectId,
        assigneeId: t.assigneeId,
        status: t.status,
        workflowType,
        ...(sourceId ? { sourceTaskId: sourceId, copiedCloudCount: cloudLinks.length } : {}),
        attachedPlatformCount: linkedPlatform.length,
      },
    });

    if (t.status === 'done') {
      db.appendAuditLog({
        actorUserId: user.id,
        actorRole: user.access,
        action: 'task.completed',
        targetType: 'task',
        targetId: id,
        status: 'success',
        ipAddress: ip,
        userAgent,
        details: { fromStatus: 'todo', toStatus: 'done' },
      });
    }

    if (!deferAssignNotify) {
      const proj = workDb.get('SELECT name FROM projects WHERE id = ?', t.projectId);
      const attNames = linkedPlatform.map(f => f.originalName);
      const attSuffix = formatAttachmentNotifSuffix(attNames, linkedPlatform.length);
      sendTaskNotifications({
        recipientIds: [t.assigneeId, ...t.coassignees, ...t.watchers, ...(submitForApproval && managerId ? [managerId] : [])],
        type: 'task_assigned',
        i18n: {
          key: submitForApproval ? 'task_submitted_manager' : 'task_assigned',
          params: { title: t.title, projectName: proj?.name || '', actorName: user.name, attNames, attCount: linkedPlatform.length },
        },
        title: submitForApproval ? `Заявка менеджеру: ${t.title}` : `Назначена задача: ${t.title}`,
        body: `${proj?.name || ''} · ${user.name}${attSuffix}`.trim(),
        taskId: id,
        projectId: t.projectId,
        actorUserId: user.id,
      });
    }
    if (submitForApproval) {
      db.appendAuditLog({
        actorUserId: user.id,
        actorRole: user.access,
        action: 'task.approval_submit_manager',
        targetType: 'task',
        targetId: id,
        status: 'success',
        ipAddress: ip,
        userAgent,
        details: { managerId, directorId },
      });
    }
    return getTaskOrThrow(id);
  }

  route('POST', '/api/tasks', {}, ctx => createTask(ctx));

  route('POST', '/api/tasks/:id/duplicate', {}, ({ user, params, body, ip, userAgent }) => {
    if (user.access === 'hr' && !user.hasCustomPermissions) throw new HttpError(403, 'Роль HR не управляет задачами проектов');
    if (!hasPermission(user, 'tasks_manage')) throw new HttpError(403, 'У вас отключено право создания задач');

    const source = getTaskOrThrow(params.id);
    if (!canViewTask(workDb, user, source)) {
      throw new HttpError(403, 'Нет доступа к исходной задаче');
    }

    const allowed = [
      'projectId', 'title', 'description', 'status', 'priority', 'assigneeId', 'due', 'estimate',
      'coassignees', 'watchers', 'workflowType', 'managerId', 'directorId', 'checklist',
      'existingFileIds', 'includeExternalLinkIds', 'copyAttachments', 'submitForApproval', 'deferAssignNotify',
    ];
    rejectUnknownFields(body || {}, allowed);
    const clean = pickAllowed(body || {}, allowed);

    const activeUserSet = new Set(
      workDb.all("SELECT id FROM users WHERE active = 1 AND deleted_at IS NULL AND COALESCE(account_status, 'active') = 'active'")
        .map(u => Number(u.id))
    );
    const keepActiveId = uid => (uid && activeUserSet.has(Number(uid)) ? Number(uid) : null);

    // Duplication resets completion status: done/approved tasks start fresh as active tasks.
    const requestedStatus = clean.status !== undefined && clean.status !== 'done'
      ? oneOf(clean.status, ['todo', 'progress', 'review'], 'todo', 'Статус')
      : 'todo';

    const merged = {
      projectId: clean.projectId !== undefined ? clean.projectId : source.projectId,
      title: clean.title !== undefined ? clean.title : `${String(source.title || '').slice(0, 191).trim()} (Копия)`.trim(),
      description: clean.description !== undefined ? clean.description : source.description,
      status: requestedStatus,
      priority: clean.priority !== undefined ? clean.priority : source.priority,
      assigneeId: clean.assigneeId !== undefined ? clean.assigneeId : keepActiveId(source.assigneeId),
      due: clean.due !== undefined ? clean.due : source.due,
      estimate: clean.estimate !== undefined ? clean.estimate : source.estimate,
      coassignees: clean.coassignees !== undefined
        ? clean.coassignees
        : (source.coassignees || []).filter(uid => activeUserSet.has(Number(uid))),
      watchers: clean.watchers !== undefined
        ? clean.watchers
        : (source.watchers || []).filter(uid => activeUserSet.has(Number(uid))),
      workflowType: clean.workflowType !== undefined ? clean.workflowType : (source.workflowType || 'task'),
      managerId: clean.managerId !== undefined ? clean.managerId : keepActiveId(source.managerId),
      directorId: clean.directorId !== undefined ? clean.directorId : keepActiveId(source.directorId),
    };

    const t = validateTaskFields(merged);
    if (!isAdminOrAbove(user) && !canAccessProject(workDb, user, t.projectId)) {
      throw new HttpError(403, 'Нельзя создавать задачи в чужом проекте');
    }

    const copyAttachments = clean.copyAttachments !== false;
    const sourceAtts = copyAttachments ? listTaskAttachments(source.id) : { directFiles: [], platformLinks: [], nextcloud: [], googleDrive: [] };

    const fileIdsToLink = clean.existingFileIds !== undefined
      ? clean.existingFileIds
      : (copyAttachments
          ? [...new Set([
              ...sourceAtts.directFiles.map(f => f.fileId),
              ...sourceAtts.platformLinks.map(f => f.fileId),
            ])]
          : []);

    let externalLinksToCopy = [];
    if (copyAttachments) {
      const sourceCloudLinks = workDb.all(
        `SELECT id, provider, remote_file_id, file_name, mime_type, size_bytes, web_url, preview_url, internal_file_id, attached_by
         FROM external_file_links
         WHERE target_type = 'task' AND task_id = ? AND provider IN ('google_drive', 'nextcloud')
         ORDER BY id ASC`,
        source.id
      );
      if (clean.includeExternalLinkIds !== undefined) {
        if (!Array.isArray(clean.includeExternalLinkIds)) {
          throw new HttpError(400, 'includeExternalLinkIds должен быть массивом');
        }
        const wanted = new Set(clean.includeExternalLinkIds.map(Number).filter(n => Number.isInteger(n) && n > 0));
        externalLinksToCopy = sourceCloudLinks.filter(l => wanted.has(Number(l.id)));
      } else {
        externalLinksToCopy = sourceCloudLinks;
      }
    }

    if (!isAdminOrAbove(user) && externalLinksToCopy.some(link => Number(link.attached_by) !== user.id)) {
      throw new HttpError(403, 'Копировать вложение может его автор или администратор');
    }
    const checklist = clean.checklist ?? listTaskChecklist(source.id).map(item => item.title);
    return createTask({ user, ip, userAgent, body: {
      ...merged, checklist, existingFileIds: fileIdsToLink,
      submitForApproval: clean.submitForApproval, deferAssignNotify: clean.deferAssignNotify,
    } }, source.id, externalLinksToCopy);
  });

  route('POST', '/api/tasks/:id/notify-assigned', {}, ({ user, params }) => {
    const task = getTaskOrThrow(params.id);
    if (task.createdBy !== user.id && !canEditTask(workDb, user, task) && !isAdminOrAbove(user)) {
      throw new HttpError(403, 'Нет прав отправлять уведомление по этой задаче');
    }
    const proj = workDb.get('SELECT name FROM projects WHERE id = ?', task.projectId);
    const att = listTaskAttachments(task.id);
    const attSuffix = formatAttachmentNotifSuffix(att.previewNames, att.totalCount);
    const isSubmitted = task.approvalStage === 'manager_review';
    const notifyRes = sendTaskNotifications({
      recipientIds: [
        task.assigneeId,
        ...(task.coassignees || []),
        ...(task.watchers || []),
        ...(isSubmitted && task.managerId ? [task.managerId] : []),
      ],
      type: 'task_assigned',
      i18n: {
        key: isSubmitted ? 'task_submitted_manager' : 'task_assigned',
        params: { title: task.title, projectName: proj?.name || '', actorName: user.name, attNames: att.previewNames, attCount: att.totalCount },
      },
      title: isSubmitted ? `Заявка менеджеру: ${task.title}` : `Назначена задача: ${task.title}`,
      body: `${proj?.name || ''} · ${user.name}${attSuffix}`.trim(),
      taskId: task.id,
      projectId: task.projectId,
      actorUserId: user.id,
    });
    if (notifyRes.errors?.length) {
      throw new HttpError(500, 'Не удалось сохранить уведомление о назначении задачи');
    }
    return {
      ok: true,
      attachmentCount: att.totalCount,
      notified: notifyRes.inserted,
      deduplicated: notifyRes.skippedDuplicates,
    };
  });

  route('GET', '/api/tasks/:id/attachments', {}, ({ user, params, ip, userAgent }) => {
    const task = getTaskOrThrow(params.id);
    if (!canViewTask(workDb, user, task)) {
      db.appendAuditLog({
        actorUserId: user.id,
        actorRole: user.access,
        action: 'task_attachments.read_idor_denied',
        targetType: 'task',
        targetId: params.id,
        status: 'denied',
        ipAddress: ip,
        userAgent,
      });
      throw new HttpError(403, 'Нет доступа к вложениям этой задачи');
    }
    return listTaskAttachments(task.id);
  });

  route('POST', '/api/tasks/:id/attachments/platform', {}, ({ user, params, body, ip, userAgent }) => {
    const task = getTaskOrThrow(params.id);
    if (!canViewTask(workDb, user, task) || (user.access === 'hr' && !user.hasCustomPermissions)) {
      throw new HttpError(403, 'Нет прав прикреплять файлы к этой задаче');
    }
    const allowed = ['fileId', 'fileIds', 'notify'];
    rejectUnknownFields(body || {}, allowed);
    const clean = pickAllowed(body || {}, allowed);
    const rawIds = clean.fileIds !== undefined ? clean.fileIds : (clean.fileId !== undefined ? [clean.fileId] : []);
    const files = validatePlatformAttachmentFiles(user, rawIds);
    if (!files.length) throw new HttpError(400, 'Выберите хотя бы один файл платформы');
    const linked = insertPlatformFileLinks(user, task, files, { ip, userAgent });
    if (linked.length && clean.notify !== false) {
      const proj = workDb.get('SELECT name FROM projects WHERE id = ?', task.projectId);
      const attNames = linked.map(f => f.originalName);
      const attSuffix = formatAttachmentNotifSuffix(attNames, linked.length);
      sendTaskNotifications({
        recipientIds: [task.assigneeId, ...(task.coassignees || []), ...(task.watchers || []), task.createdBy],
        type: 'task_updated',
        i18n: {
          key: 'task_attachments_added',
          params: { title: task.title, projectName: proj?.name || '', actorName: user.name, attNames, attCount: linked.length },
        },
        title: `К задаче прикреплены файлы: ${task.title}`,
        body: `${proj?.name || ''} · ${user.name}${attSuffix}`.trim(),
        taskId: task.id,
        projectId: task.projectId,
        actorUserId: user.id,
      });
    }
    return {
      ok: true,
      attachedCount: linked.length,
      attachments: listTaskAttachments(task.id),
    };
  });

  route('POST', '/api/tasks/:id/attachments/notify', {}, ({ user, params, body }) => {
    const task = getTaskOrThrow(params.id);
    if (!canViewTask(workDb, user, task) || (user.access === 'hr' && !user.hasCustomPermissions)) {
      throw new HttpError(403, 'Нет прав уведомлять об этих вложениях');
    }
    const clean = pickAllowed(body || {}, ['fileNames', 'count']);
    const names = Array.isArray(clean.fileNames)
      ? clean.fileNames.map(s => String(s || '').trim().slice(0, 120)).filter(Boolean).slice(0, 10)
      : [];
    const count = Math.max(names.length, Math.min(50, Number(clean.count || 0) || 0));
    if (!count) return { ok: true };
    const proj = workDb.get('SELECT name FROM projects WHERE id = ?', task.projectId);
    const attSuffix = formatAttachmentNotifSuffix(names, count);
    const notifyRes = sendTaskNotifications({
      recipientIds: [task.assigneeId, ...(task.coassignees || []), ...(task.watchers || []), task.createdBy],
      type: 'task_updated',
      i18n: {
        key: 'task_attachments_added',
        params: { title: task.title, projectName: proj?.name || '', actorName: user.name, attNames: names, attCount: count },
      },
      title: `К задаче прикреплены файлы: ${task.title}`,
      body: `${proj?.name || ''} · ${user.name}${attSuffix}`.trim(),
      taskId: task.id,
      projectId: task.projectId,
      actorUserId: user.id,
    });
    if (notifyRes.errors?.length) {
      throw new HttpError(500, 'Не удалось сохранить уведомление о вложениях');
    }
    return { ok: true, notified: notifyRes.inserted, deduplicated: notifyRes.skippedDuplicates };
  });

  route('DELETE', '/api/tasks/:id/attachments/link/:linkId', {}, ({ user, params, ip, userAgent }) => {
    const task = getTaskOrThrow(params.id);
    const linkId = Number(params.linkId);
    if (!Number.isInteger(linkId) || linkId <= 0) throw new HttpError(400, 'Некорректный ID вложения');
    const row = workDb.get(
      "SELECT * FROM external_file_links WHERE id = ? AND target_type = 'task' AND task_id = ?",
      linkId, task.id
    );
    if (!row) throw new HttpError(404, 'Вложение задачи не найдено');
    const allowed = Number(row.attached_by) === user.id || canEditTask(workDb, user, task) || isAdminOrAbove(user);
    if (!allowed) throw new HttpError(403, 'Нет прав открепить файл от задачи');
    // Removes ONLY the attachment link; never deletes the original platform/Nextcloud/Google Drive file.
    workDb.run('DELETE FROM external_file_links WHERE id = ?', linkId);
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'task.detach_attachment',
      targetType: 'task',
      targetId: task.id,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { linkId, provider: row.provider, fileName: row.file_name },
    });
    return { ok: true };
  });

  route('DELETE', '/api/tasks/:id/attachments/file/:fileId', {}, ({ user, params, ip, userAgent }) => {
    const task = getTaskOrThrow(params.id);
    const fileId = Number(params.fileId);
    if (!Number.isInteger(fileId) || fileId <= 0) throw new HttpError(400, 'Некорректный ID файла');
    const file = workDb.get(
      "SELECT id, owner_id AS ownerId, original_name AS originalName FROM files WHERE id = ? AND task_id = ? AND status = 'active'",
      fileId, task.id
    );
    if (!file) throw new HttpError(404, 'Файл задачи не найден');
    const allowed = Number(file.ownerId) === user.id || canEditTask(workDb, user, task) || isAdminOrAbove(user);
    if (!allowed) throw new HttpError(403, 'Нет прав открепить файл от задачи');
    // Detaches the file from the task while preserving it in the uploader's library.
    workDb.run('UPDATE files SET task_id = NULL WHERE id = ? AND task_id = ?', fileId, task.id);
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'task.detach_attachment',
      targetType: 'task',
      targetId: task.id,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { fileId, provider: 'direct', fileName: file.originalName },
    });
    return { ok: true };
  });

  route('GET', '/api/tasks/:id/activity', {}, ({ user, params, ip, userAgent }) => {
    const task = getTaskOrThrow(params.id);
    if (!canViewTask(workDb, user, task)) {
      db.appendAuditLog({
        actorUserId: user.id,
        actorRole: user.access,
        action: 'task_activity.read_idor_denied',
        targetType: 'task',
        targetId: params.id,
        status: 'denied',
        ipAddress: ip,
        userAgent,
      });
      throw new HttpError(403, 'Нет доступа к истории активности задачи');
    }
    const userRows = workDb.all('SELECT id, name FROM users');
    const userNameMap = new Map(userRows.map(u => [Number(u.id), u.name]));
    let auditRows = [];
    try {
      auditRows = db.all(
        `SELECT id, ts, actor_user_id AS actorUserId, actor_role AS actorRole, action, status, details_json AS detailsJson
         FROM audit_logs
         WHERE target_type = 'task' AND target_id = ?
         ORDER BY id DESC
         LIMIT 100`,
        String(task.id)
      );
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
    }

    const items = auditRows.map(r => {
      let details = {};
      try { details = r.detailsJson ? JSON.parse(r.detailsJson) : {}; } catch { details = {}; }
      return {
        id: Number(r.id),
        action: r.action,
        actorId: r.actorUserId ? Number(r.actorUserId) : null,
        actorName: r.actorUserId ? (userNameMap.get(Number(r.actorUserId)) || `ID ${r.actorUserId}`) : 'Система',
        createdAt: r.ts,
        details,
      };
    });

    if (task.directorApprovedAt && !items.some(e => e.action === 'task.approval_director_approve')) {
      items.push({
        id: 0,
        action: 'task.approval_director_approve',
        actorId: task.directorApprovedBy,
        actorName: task.directorApprovedBy ? (userNameMap.get(Number(task.directorApprovedBy)) || '—') : '—',
        createdAt: task.directorApprovedAt,
        details: {},
      });
    }
    if (task.managerApprovedAt && !items.some(e => e.action === 'task.approval_manager_approve')) {
      items.push({
        id: 0,
        action: 'task.approval_manager_approve',
        actorId: task.managerApprovedBy,
        actorName: task.managerApprovedBy ? (userNameMap.get(Number(task.managerApprovedBy)) || '—') : '—',
        createdAt: task.managerApprovedAt,
        details: {},
      });
    }
    if (task.createdAt && !items.some(e => e.action === 'task.created')) {
      items.push({
        id: 0,
        action: 'task.created',
        actorId: task.createdBy,
        actorName: task.createdBy ? (userNameMap.get(Number(task.createdBy)) || '—') : '—',
        createdAt: task.createdAt,
        details: {},
      });
    }

    items.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')) || (Number(b.id) - Number(a.id)));
    return { items };
  });

  route('POST', '/api/tasks/:id/reopen', {}, ({ user, params, body, ip, userAgent }) => {
    const cur = getTaskOrThrow(params.id);
    if (!canViewTask(workDb, user, cur)) {
      throw new HttpError(403, 'Нет доступа к этой задаче');
    }
    if (!isArchivedTaskRecord(cur)) {
      throw new HttpError(409, 'Задача не находится в архиве завершённых');
    }
    const proj = workDb.get('SELECT id, name, owner_id AS ownerId FROM projects WHERE id = ?', cur.projectId);
    if (!canReopenArchivedTask(user, cur, proj?.ownerId ?? 0)) {
      db.appendAuditLog({
        actorUserId: user.id,
        actorRole: user.access,
        action: 'task.reopen_denied',
        targetType: 'task',
        targetId: cur.id,
        status: 'denied',
        ipAddress: ip,
        userAgent,
      });
      throw new HttpError(403, 'Переоткрыть завершённую задачу может только уполномоченный менеджер, руководитель проекта или администратор');
    }
    const allowed = ['status', 'note'];
    rejectUnknownFields(body || {}, allowed);
    const clean = pickAllowed(body || {}, allowed);
    const nextStatus = oneOf(clean.status, ['todo', 'progress'], 'progress', 'Статус');
    const note = clean.note !== undefined ? str(clean.note, 'Причина переоткрытия', { max: 1000 }) : '';
    const nowSql = utcNowSql();
    const nextApprovalStage = cur.approvalStage === 'approved' ? 'none' : (cur.approvalStage || 'none');
    const nextApprovalNote = note ? `Переоткрыто: ${note}` : (cur.approvalNote || '');

    try {
      workDb.run(
        `UPDATE tasks
         SET status = ?, workflow_status = ?, approval_stage = ?, approval_note = ?, completed_at = NULL, completed_by = NULL, archived_at = NULL, updated_at = ?
         WHERE id = ?`,
        nextStatus, nextStatus === 'progress' ? 'in_progress' : 'assigned', nextApprovalStage, nextApprovalNote, nowSql, cur.id
      );
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
      try {
        workDb.run(
          `UPDATE tasks
           SET status = ?, approval_stage = ?, approval_note = ?, completed_at = NULL, completed_by = NULL, updated_at = ?
           WHERE id = ?`,
          nextStatus, nextApprovalStage, nextApprovalNote, nowSql, cur.id
        );
      } catch (err1b) {
        if (!isMissingSchemaError(err1b)) throw err1b;
        try {
          workDb.run(
            `UPDATE tasks
             SET status = ?, approval_stage = ?, approval_note = ?, updated_at = ?
             WHERE id = ?`,
            nextStatus, nextApprovalStage, nextApprovalNote, nowSql, cur.id
          );
        } catch (err2) {
          if (!isMissingSchemaError(err2)) throw err2;
          workDb.run('UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?', nextStatus, nowSql, cur.id);
        }
      }
    }
    workflowApi?.recordWorkflowEvent({
      taskId: cur.id,
      actorUserId: user.id,
      eventType: 'task_reopened',
      fromStatus: deriveWorkflowStatus(cur),
      toStatus: nextStatus === 'progress' ? 'in_progress' : 'assigned',
      note,
      nowSql,
    });
    bumpTaskReminderVersion(workDb, cur.id);

    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'task.reopened',
      targetType: 'task',
      targetId: cur.id,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: {
        fromStatus: cur.status,
        toStatus: nextStatus,
        fromApprovalStage: cur.approvalStage || 'none',
        toApprovalStage: nextApprovalStage,
        note,
      },
    });

    sendTaskNotifications({
      recipientIds: [cur.assigneeId, ...(cur.coassignees || []), ...(cur.watchers || []), cur.createdBy],
      type: 'task_updated',
      i18n: { key: 'task_reopened', params: { title: cur.title, projectName: proj?.name || '', actorName: user.name, note } },
      title: `Задача переоткрыта: ${cur.title}`,
      body: `${proj?.name || ''} · ${user.name}${note ? ` · ${note}` : ''}`.trim().slice(0, 240),
      taskId: cur.id,
      projectId: cur.projectId,
      actorUserId: user.id,
    });

    return getTaskOrThrow(cur.id);
  });

  route('POST', '/api/tasks/:id/complete', {}, ({ user, params, body, ip, userAgent }) => {
    const cur = getTaskOrThrow(params.id);
    if (!canEditTask(workDb, user, cur)) {
      throw new HttpError(403, 'Завершать задачу могут автор, исполнитель, соисполнители или руководитель проекта');
    }
    const allowed = ['note'];
    rejectUnknownFields(body || {}, allowed);
    const clean = pickAllowed(body || {}, allowed);
    const note = clean.note !== undefined ? str(clean.note, 'Комментарий', { max: 1000 }) : '';

    // Idempotent duplicate-click protection: already completed/approved returns immediately with zero duplicate notifications/logs
    if (cur.status === 'done' || cur.approvalStage === 'approved') {
      return { ok: true, alreadyCompleted: true, task: cur };
    }
    if (['manager_review', 'director_review'].includes(cur.approvalStage || 'none')) {
      throw new HttpError(
        409,
        'Задача находится на согласовании — используйте кнопку этапа согласования в карточке задачи',
        'APPROVAL_STAGE_ACTIVE'
      );
    }

    const nowSql = utcNowSql();
    const proj = workDb.get('SELECT id, name FROM projects WHERE id = ?', cur.projectId);
    try {
      workDb.run(
        `UPDATE tasks SET status = 'done', workflow_status = 'completed', completed_at = ?, completed_by = ?, updated_at = ?
         WHERE id = ? AND status <> 'done'`,
        nowSql, user.id, nowSql, cur.id
      );
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
      try {
        workDb.run(
          `UPDATE tasks SET status = 'done', completed_at = ?, completed_by = ?, updated_at = ?
           WHERE id = ? AND status <> 'done'`,
          nowSql, user.id, nowSql, cur.id
        );
      } catch (err2) {
        if (!isMissingSchemaError(err2)) throw err2;
        workDb.run(
          "UPDATE tasks SET status = 'done', updated_at = ? WHERE id = ? AND status <> 'done'",
          nowSql, cur.id
        );
      }
    }
    workflowApi?.recordWorkflowEvent({
      taskId: cur.id,
      actorUserId: user.id,
      eventType: 'task_completed',
      fromStatus: deriveWorkflowStatus(cur),
      toStatus: 'completed',
      note,
      details: { via: 'complete_button' },
      nowSql,
    });

    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'task.completed',
      targetType: 'task',
      targetId: cur.id,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { fromStatus: cur.status, toStatus: 'done', via: 'complete_button', ...(note ? { note } : {}) },
    });

    const recipients = [cur.assigneeId, cur.createdBy, cur.managerId, cur.directorId, ...(cur.coassignees || []), ...(cur.watchers || [])]
      .filter(Boolean);
    sendTaskNotifications({
      recipientIds: recipients,
      type: 'task_updated',
      i18n: {
        key: 'task_completed',
        params: { title: cur.title, projectName: proj?.name || '', actorName: user.name, note },
      },
      title: `Задача завершена: ${cur.title}`,
      body: `${proj?.name || ''} · ${user.name}${note ? ` · ${note}` : ''}`.trim().slice(0, 240),
      taskId: cur.id,
      projectId: cur.projectId,
      actorUserId: user.id,
    });

    return { ok: true, alreadyCompleted: false, task: getTaskOrThrow(cur.id) };
  });

  route('PUT', '/api/tasks/:id', {}, ({ user, params, body, ip, userAgent }) => {
    const cur = getTaskOrThrow(params.id);
    if (!canEditTask(workDb, user, cur)) {
      throw new HttpError(403, 'Изменять задачу могут автор, исполнитель, соисполнители или руководитель проекта');
    }
    const allowed = [
      'projectId', 'title', 'description', 'instructions', 'status', 'workflowStatus', 'priority', 'assigneeId', 'reviewerId', 'due', 'estimate',
      'coassignees', 'watchers', 'workflowType', 'managerId', 'directorId',
    ];
    rejectUnknownFields(body, allowed);
    const clean = pickAllowed(body, allowed);

    const merged = {
      projectId: clean.projectId !== undefined ? clean.projectId : cur.projectId,
      title: clean.title !== undefined ? clean.title : cur.title,
      description: clean.description !== undefined ? clean.description : cur.description,
      instructions: clean.instructions !== undefined ? clean.instructions : (cur.instructions || ''),
      status: clean.status !== undefined ? clean.status : cur.status,
      workflowStatus: clean.workflowStatus !== undefined ? clean.workflowStatus : '',
      priority: clean.priority !== undefined ? clean.priority : cur.priority,
      assigneeId: clean.assigneeId !== undefined ? clean.assigneeId : cur.assigneeId,
      reviewerId: clean.reviewerId !== undefined ? clean.reviewerId : (cur.reviewerId || null),
      due: clean.due !== undefined ? clean.due : cur.due,
      estimate: clean.estimate !== undefined ? clean.estimate : cur.estimate,
      coassignees: clean.coassignees !== undefined ? clean.coassignees : cur.coassignees,
      watchers: clean.watchers !== undefined ? clean.watchers : cur.watchers,
      workflowType: clean.workflowType !== undefined ? clean.workflowType : (cur.workflowType || 'task'),
      managerId: clean.managerId !== undefined ? clean.managerId : cur.managerId,
      directorId: clean.directorId !== undefined ? clean.directorId : cur.directorId,
    };
    const allowExistingTaskUsers = new Set(
      [cur.assigneeId, cur.reviewerId, cur.managerId, cur.directorId, ...(cur.coassignees || []), ...(cur.watchers || [])]
        .map(Number)
        .filter(id => Number.isInteger(id) && id > 0)
    );
    const t = validateTaskFields(merged, allowExistingTaskUsers);
    if (t.managerId && Number(t.managerId) !== Number(cur.managerId)) {
      t.managerId = pickDefaultManagerId(t.projectId, t.managerId);
    }
    if (t.directorId) pickDefaultDirectorId(t.directorId);
    if (t.projectId !== cur.projectId && !isAdminOrAbove(user) && !canAccessProject(workDb, user, t.projectId)) {
      throw new HttpError(403, 'Нельзя переносить задачу в недоступный проект');
    }
    const proj = workDb.get('SELECT id, name, owner_id AS ownerId FROM projects WHERE id = ?', cur.projectId);
    const curApprovalStage = cur.approvalStage || 'none';
    const isUnderApproval = ['manager_review', 'director_review', 'pending_manager', 'pending_director'].includes(curApprovalStage);
    const isApprovalSupervisor = isAdminOrAbove(user)
      || (user.access === 'manager' && canAccessProject(workDb, user, cur.projectId))
      || Number(proj?.ownerId) === user.id;
    if (isUnderApproval && !isApprovalSupervisor) {
      const touchesCompletion = (cur.status !== 'done' && t.status === 'done') || t.workflowStatus === 'completed';
      const altersWorkflowRouting = Number(t.managerId || 0) !== Number(cur.managerId || 0)
        || Number(t.directorId || 0) !== Number(cur.directorId || 0)
        || t.projectId !== cur.projectId;
      if (touchesCompletion || altersWorkflowRouting) {
        throw new HttpError(403, 'Задача находится на согласовании и не может быть завершена или изменена в обход проверяющего');
      }
    }
    const wasArchived = isArchivedTaskRecord(cur);
    const isReopeningArchived = wasArchived && !['done', 'cancelled'].includes(t.status);
    if (isReopeningArchived && !canReopenArchivedTask(user, cur, proj?.ownerId ?? 0)) {
      db.appendAuditLog({
        actorUserId: user.id,
        actorRole: user.access,
        action: 'task.reopen_denied',
        targetType: 'task',
        targetId: cur.id,
        status: 'denied',
        ipAddress: ip,
        userAgent,
      });
      throw new HttpError(403, 'Переоткрыть завершённую задачу может только уполномоченный менеджер, руководитель проекта или администратор');
    }
    const nextApprovalStage = isReopeningArchived && cur.approvalStage === 'approved' ? 'none' : (cur.approvalStage || 'none');

    const nowSql = utcNowSql();
    const enteringDone = cur.status !== 'done' && t.status === 'done';
    const leavingDone = cur.status === 'done' && t.status !== 'done';
    const nextCompletedAt = enteringDone ? nowSql : (leavingDone ? null : (cur.completedAt || null));
    const nextCompletedBy = enteringDone ? user.id : (leavingDone ? null : (cur.completedBy || null));
    const nextWfStatus = t.workflowStatus
      || (enteringDone ? 'completed' : (t.status === 'cancelled' ? 'archived' : (leavingDone ? 'in_progress' : (cur.status !== t.status ? deriveWorkflowStatus({ status: t.status, approvalStage: nextApprovalStage }) : deriveWorkflowStatus(cur)))));

    workDb.tx(() => {
      try {
        workDb.run(
          `UPDATE tasks SET project_id=?, title=?, description=?, instructions=?, status=?, workflow_status=?, priority=?, assignee_id=?, reviewer_id=?, due_date=?, estimate=?,
           workflow_type=?, approval_stage=?, manager_id=?, director_id=?, completed_at=?, completed_by=?, updated_at=? WHERE id=?`,
          t.projectId, t.title, t.description, t.instructions, t.status, nextWfStatus, t.priority, t.assigneeId, t.reviewerId, t.due, t.estimate,
          t.workflowType, nextApprovalStage, t.managerId, t.directorId, nextCompletedAt, nextCompletedBy, nowSql, params.id
        );
      } catch (err) {
        if (!isMissingSchemaError(err)) throw err;
        try {
          workDb.run(
            `UPDATE tasks SET project_id=?, title=?, description=?, status=?, priority=?, assignee_id=?, due_date=?, estimate=?,
             workflow_type=?, approval_stage=?, manager_id=?, director_id=?, completed_at=?, completed_by=?, updated_at=? WHERE id=?`,
            t.projectId, t.title, t.description, t.status, t.priority, t.assigneeId, t.due, t.estimate,
            t.workflowType, nextApprovalStage, t.managerId, t.directorId, nextCompletedAt, nextCompletedBy, nowSql, params.id
          );
        } catch (err1b) {
          if (!isMissingSchemaError(err1b)) throw err1b;
          try {
            workDb.run(
              `UPDATE tasks SET project_id=?, title=?, description=?, status=?, priority=?, assignee_id=?, due_date=?, estimate=?,
               workflow_type=?, approval_stage=?, manager_id=?, director_id=?, updated_at=? WHERE id=?`,
              t.projectId, t.title, t.description, t.status, t.priority, t.assigneeId, t.due, t.estimate,
              t.workflowType, nextApprovalStage, t.managerId, t.directorId, nowSql, params.id
            );
          } catch (err2) {
            if (!isMissingSchemaError(err2)) throw err2;
            workDb.run(
              `UPDATE tasks SET project_id=?, title=?, description=?, status=?, priority=?, assignee_id=?, due_date=?, estimate=?, updated_at=? WHERE id=?`,
              t.projectId, t.title, t.description, t.status, t.priority, t.assigneeId, t.due, t.estimate, nowSql, params.id
            );
          }
        }
      }
      saveTaskMembers(params.id, t);
      workflowApi?.syncParticipantProgressRows(
        { ...cur, assigneeId: t.assigneeId, coassignees: t.coassignees, status: t.status, approvalStage: nextApprovalStage, updatedAt: nowSql },
        { removeNonResponsible: true }
      );
      if (nextWfStatus !== deriveWorkflowStatus(cur)) {
        workflowApi?.recordWorkflowEvent({
          taskId: cur.id,
          actorUserId: user.id,
          eventType: enteringDone ? 'task_completed' : (leavingDone ? 'task_reopened' : 'status_changed'),
          fromStatus: deriveWorkflowStatus(cur),
          toStatus: nextWfStatus,
          nowSql,
        });
      }
      const prevAssignees = [cur.assigneeId, ...(cur.coassignees || [])].filter(Boolean).sort((a, b) => a - b).join(',');
      const nextAssignees = [t.assigneeId, ...(t.coassignees || [])].filter(Boolean).sort((a, b) => a - b).join(',');
      if ((cur.due || '') !== (t.due || '') || prevAssignees !== nextAssignees
          || Number(cur.managerId || 0) !== Number(t.managerId || 0)
          || Number(cur.directorId || 0) !== Number(t.directorId || 0)
          || (['done', 'cancelled'].includes(cur.status) && !['done', 'cancelled'].includes(t.status))) {
        bumpTaskReminderVersion(workDb, params.id);
      }
    });
    if ((cur.due || '') !== (t.due || '') || [cur.assigneeId, ...(cur.coassignees || [])].filter(Boolean).sort((a, b) => a - b).join(',') !== [t.assigneeId, ...(t.coassignees || [])].filter(Boolean).sort((a, b) => a - b).join(',')) {
      db.appendAuditLog({
        actorUserId: user.id,
        actorRole: user.access,
        action: 'task.reminders_recalculated',
        targetType: 'task',
        targetId: cur.id,
        status: 'success',
        ipAddress: ip,
        userAgent,
        details: { prevDue: cur.due || null, nextDue: t.due || null },
      });
    }
    if (!['done', 'cancelled'].includes(cur.status) && (t.status === 'done' || t.status === 'cancelled')) {
      db.appendAuditLog({
        actorUserId: user.id,
        actorRole: user.access,
        action: t.status === 'cancelled' ? 'task.cancelled' : 'task.completed',
        targetType: 'task',
        targetId: cur.id,
        status: 'success',
        ipAddress: ip,
        userAgent,
        details: { fromStatus: cur.status, toStatus: t.status },
      });
    } else if (['done', 'cancelled'].includes(cur.status) && !['done', 'cancelled'].includes(t.status)) {
      db.appendAuditLog({
        actorUserId: user.id,
        actorRole: user.access,
        action: 'task.reopened',
        targetType: 'task',
        targetId: cur.id,
        status: 'success',
        ipAddress: ip,
        userAgent,
        details: { fromStatus: cur.status, toStatus: t.status },
      });
    }
    const prevMembers = new Set([cur.assigneeId, ...(cur.coassignees || []), ...(cur.watchers || [])].filter(Boolean));
    const newlyAdded = [t.assigneeId, ...t.coassignees, ...t.watchers].filter(id => id && !prevMembers.has(id));
    if (newlyAdded.length) {
      const att = listTaskAttachments(cur.id);
      const attSuffix = formatAttachmentNotifSuffix(att.previewNames, att.totalCount);
      sendTaskNotifications({
        recipientIds: newlyAdded,
        type: 'task_assigned',
        i18n: {
          key: 'task_assigned',
          params: { title: t.title, projectName: proj?.name || '', actorName: user.name, attNames: att.previewNames, attCount: att.totalCount },
        },
        title: `Назначена задача: ${t.title}`,
        body: `${proj?.name || ''} · ${user.name}${attSuffix}`.trim(),
        taskId: cur.id,
        projectId: t.projectId,
        actorUserId: user.id,
      });
    }
    if (t.status !== cur.status || t.due !== cur.due || t.priority !== cur.priority) {
      const addedSet = new Set(newlyAdded);
      const existingParticipants = [t.assigneeId, ...t.coassignees, ...t.watchers].filter(id => id && !addedSet.has(id));
      sendTaskNotifications({
        recipientIds: existingParticipants,
        type: 'task_updated',
        i18n: { key: 'task_updated', params: { title: t.title, projectName: proj?.name || '', status: t.status, actorName: user.name } },
        title: `Обновлена задача: ${t.title}`,
        body: `${proj?.name || ''} · ${t.status} · ${user.name}`.trim(),
        taskId: cur.id,
        projectId: t.projectId,
        actorUserId: user.id,
      });
    }
    return getTaskOrThrow(params.id);
  });

  route('GET', '/api/tasks/:id/checklist', {}, ({ user, params, ip, userAgent }) => {
    const task = getTaskOrThrow(params.id);
    if (!canViewTask(workDb, user, task)) {
      db.appendAuditLog({
        actorUserId: user.id,
        actorRole: user.access,
        action: 'task_checklist.read_idor_denied',
        targetType: 'task',
        targetId: params.id,
        status: 'denied',
        ipAddress: ip,
        userAgent,
      });
      throw new HttpError(403, 'Нет доступа к чек-листу этой задачи');
    }
    let items = [];
    try {
      items = listTaskChecklist(task.id);
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
    }
    return {
      items,
      checklistTotal: Number(task.checklistTotal || 0),
      checklistDone: Number(task.checklistDone || 0),
      approvalStage: task.approvalStage || 'none',
    };
  });

  function requireApprovalSchema(fn) {
    try {
      return fn();
    } catch (err) {
      if (isMissingSchemaError(err)) {
        throw new HttpError(503, 'Для согласования и чек-листов требуется обновить схему БД до v010 (откройте раздел БД / ENV -> Инициализировать БД).', 'WORKSPACE_SCHEMA_OUTDATED');
      }
      throw err;
    }
  }

  route('POST', '/api/tasks/:id/checklist', {}, ({ user, params, body }) => {
    const task = getTaskOrThrow(params.id);
    if (!canEditTask(workDb, user, task)) {
      throw new HttpError(403, 'Добавлять пункты чек-листа могут участники задачи, менеджер или администратор');
    }
    if (['director_review', 'approved'].includes(task.approvalStage) && !['super_admin', 'admin', 'manager'].includes(user.access) && user.id !== task.managerId) {
      throw new HttpError(403, 'Чек-лист зафиксирован после проверки менеджера; верните заявку на доработку для изменений');
    }
    const clean = pickAllowed(body, ['title']);
    const title = str(clean.title, 'Пункт чек-листа', { required: true, max: 500 });
    return requireApprovalSchema(() => {
      const countRow = workDb.get('SELECT COUNT(*) AS n, COALESCE(MAX(position), 0) AS maxPos FROM task_checklist_items WHERE task_id = ?', task.id);
      if (Number(countRow?.n || 0) >= 100) {
        throw new HttpError(400, 'Максимум 100 пунктов чек-листа на одну задачу');
      }
      const nowSql = utcNowSql();
      const summary = workDb.tx(() => {
        workDb.run(
          'INSERT INTO task_checklist_items (task_id, position, title, done, created_by, created_at) VALUES (?, ?, ?, 0, ?, ?)',
          task.id, Number(countRow?.maxPos || 0) + 1, title, user.id, nowSql
        );
        return syncTaskChecklistSummary(task.id);
      });
      return { items: listTaskChecklist(task.id), ...summary };
    });
  });

  route('PUT', '/api/tasks/:id/checklist/:itemId', {}, ({ user, params, body }) => {
    const task = getTaskOrThrow(params.id);
    if (!canEditTask(workDb, user, task)) {
      throw new HttpError(403, 'Изменять пункты чек-листа могут участники задачи, менеджер или администратор');
    }
    if (['director_review', 'approved'].includes(task.approvalStage) && !['super_admin', 'admin', 'manager'].includes(user.access) && user.id !== task.managerId) {
      throw new HttpError(403, 'Чек-лист зафиксирован на этапе утверждения');
    }
    const itemId = Number(params.itemId);
    if (!Number.isInteger(itemId) || itemId <= 0) throw new HttpError(400, 'Некорректный ID пункта');
    return requireApprovalSchema(() => {
      const item = workDb.get('SELECT * FROM task_checklist_items WHERE id = ? AND task_id = ?', itemId, task.id);
      if (!item) throw new HttpError(404, 'Пункт чек-листа не найден');
      const clean = pickAllowed(body, ['title', 'done', 'position']);
      const nextTitle = clean.title !== undefined ? str(clean.title, 'Пункт чек-листа', { required: true, max: 500 }) : item.title;
      const nextDone = clean.done !== undefined ? Boolean(clean.done) : Boolean(item.done);
      const nextPos = clean.position !== undefined ? Math.max(0, Math.round(Number(clean.position) || 0)) : item.position;
      const checkedBy = nextDone ? (item.done ? item.checked_by : user.id) : null;
      const checkedAt = nextDone ? (item.done ? item.checked_at : utcNowSql()) : null;
      const summary = workDb.tx(() => {
        workDb.run(
          'UPDATE task_checklist_items SET title = ?, done = ?, position = ?, checked_by = ?, checked_at = ? WHERE id = ? AND task_id = ?',
          nextTitle, nextDone ? 1 : 0, nextPos, checkedBy, checkedAt, itemId, task.id
        );
        return syncTaskChecklistSummary(task.id);
      });
      return { items: listTaskChecklist(task.id), ...summary };
    });
  });

  route('DELETE', '/api/tasks/:id/checklist/:itemId', {}, ({ user, params }) => {
    const task = getTaskOrThrow(params.id);
    if (!canEditTask(workDb, user, task)) {
      throw new HttpError(403, 'Удалять пункты чек-листа могут участники задачи, менеджер или администратор');
    }
    if (['director_review', 'approved'].includes(task.approvalStage) && !['super_admin', 'admin', 'manager'].includes(user.access) && user.id !== task.managerId) {
      throw new HttpError(403, 'Чек-лист зафиксирован на этапе утверждения');
    }
    const itemId = Number(params.itemId);
    if (!Number.isInteger(itemId) || itemId <= 0) throw new HttpError(400, 'Некорректный ID пункта');
    return requireApprovalSchema(() => {
      const item = workDb.get('SELECT id FROM task_checklist_items WHERE id = ? AND task_id = ?', itemId, task.id);
      if (!item) throw new HttpError(404, 'Пункт чек-листа не найден');
      const summary = workDb.tx(() => {
        workDb.run('DELETE FROM task_checklist_items WHERE id = ? AND task_id = ?', itemId, task.id);
        return syncTaskChecklistSummary(task.id);
      });
      return { items: listTaskChecklist(task.id), ...summary };
    });
  });

  route('POST', '/api/tasks/:id/approval', {}, ({ user, params, body, ip, userAgent }) => {
    return requireApprovalSchema(() => {
    const cur = getTaskOrThrow(params.id);
    if (!canViewTask(workDb, user, cur)) {
      throw new HttpError(403, 'Нет доступа к этой задаче');
    }
    const clean = pickAllowed(body, ['action', 'managerId', 'directorId', 'note', 'markDone']);
    const action = oneOf(clean.action, APPROVAL_ACTIONS, '', 'Действие согласования');
    if (!action) throw new HttpError(400, 'Укажите корректное действие согласования');
    const note = clean.note !== undefined ? str(clean.note, 'Комментарий согласования', { max: 1000 }) : '';
    const rawStage = cur.approvalStage || 'none';
    const stage = rawStage === 'pending_manager'
      ? 'manager_review'
      : (rawStage === 'pending_director' ? 'director_review' : rawStage);
    const nowSql = utcNowSql();
    const proj = workDb.get('SELECT name, owner_id AS ownerId FROM projects WHERE id = ?', cur.projectId);
    let isProjLead = false;
    try {
      isProjLead = Boolean(workDb.get("SELECT 1 FROM project_members WHERE project_id = ? AND user_id = ? AND role = 'lead'", cur.projectId, user.id));
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
    }

    const isDirectorRole = ['super_admin', 'admin'].includes(user.access);
    const isManagerActor = isAdminOrAbove(user)
      || (user.access === 'manager' && canAccessProject(workDb, user, cur.projectId))
      || (cur.managerId === user.id && (['manager', 'admin', 'super_admin'].includes(user.access) || Number(proj?.ownerId) === user.id || isProjLead));

    let nextStage = stage;
    let nextWorkflow = cur.workflowType || 'task';
    let nextManagerId = cur.managerId;
    let nextDirectorId = cur.directorId;
    let mgrBy = cur.managerApprovedBy;
    let mgrAt = cur.managerApprovedAt;
    let dirBy = cur.directorApprovedBy;
    let dirAt = cur.directorApprovedAt;
    let nextStatus = cur.status;
    let notifyIds = [];
    let notifTitle = '';
    let notifBody = '';
    let notifI18n = null;

    if (action === 'submit_manager') {
      if (!canEditTask(workDb, user, cur)) {
        throw new HttpError(403, 'Отправить заявку на согласование может участник задачи или руководитель');
      }
      if (!['none', 'rejected'].includes(stage)) {
        throw new HttpError(409, 'Заявка уже находится на этапе согласования или утверждена');
      }
      nextManagerId = pickDefaultManagerId(cur.projectId, clean.managerId !== undefined ? refId(workDb, clean.managerId, 'users', 'Проверяющий менеджер') : cur.managerId);
      if (!nextManagerId) throw new HttpError(400, 'Выберите проверяющего менеджера');
      if (clean.directorId !== undefined) {
        nextDirectorId = clean.directorId ? pickDefaultDirectorId(refId(workDb, clean.directorId, 'users', 'Директор')) : null;
      }
      nextWorkflow = 'ticket';
      nextStage = 'manager_review';
      mgrBy = null;
      mgrAt = null;
      dirBy = null;
      dirAt = null;
      if (nextStatus === 'todo') nextStatus = 'progress';
      notifyIds = [nextManagerId];
      notifTitle = `На проверку менеджеру: ${cur.title}`;
      notifBody = `${proj?.name || ''} · Отправил(а): ${user.name}`.trim();
      notifI18n = { key: 'task_submitted_manager', params: { title: cur.title, projectName: proj?.name || '', actorName: user.name } };
    } else if (action === 'manager_approve') {
      if (!isManagerActor) {
        throw new HttpError(403, 'Проверку пунктов и отправку директору выполняет менеджер или администратор');
      }
      if (stage !== 'manager_review') {
        throw new HttpError(409, 'Задача не находится на этапе проверки менеджера');
      }
      const clStats = workDb.get(
        'SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN done = 1 THEN 1 ELSE 0 END), 0) AS completed FROM task_checklist_items WHERE task_id = ?',
        cur.id
      );
      const total = Number(clStats?.total || 0);
      const completed = Number(clStats?.completed || 0);
      if (total > 0 && completed < total) {
        throw new HttpError(400, `Отметьте все пункты чек-листа перед отправкой директору (${completed}/${total})`);
      }
      nextDirectorId = pickDefaultDirectorId(clean.directorId !== undefined ? refId(workDb, clean.directorId, 'users', 'Директор') : cur.directorId);
      if (!nextDirectorId) throw new HttpError(400, 'Не найден активный директор (Admin / Super Admin)');
      nextWorkflow = 'ticket';
      nextStage = 'director_review';
      nextManagerId = cur.managerId || user.id;
      mgrBy = user.id;
      mgrAt = nowSql;
      if (['todo', 'progress'].includes(nextStatus)) nextStatus = 'review';
      notifyIds = [nextDirectorId, cur.createdBy, cur.assigneeId];
      notifTitle = `На утверждение директору: ${cur.title}`;
      notifBody = `${proj?.name || ''} · Проверил(а) менеджер: ${user.name}`.trim();
      notifI18n = { key: 'task_director_review', params: { title: cur.title, projectName: proj?.name || '', actorName: user.name } };
    } else if (action === 'director_approve') {
      if (!isDirectorRole) {
        throw new HttpError(403, 'Финальное утверждение выполняет только Директор (Admin или Super Admin)');
      }
      if (!['director_review', 'manager_review'].includes(stage)) {
        throw new HttpError(409, 'Заявка должна быть на этапе утверждения');
      }
      const clStats = workDb.get(
        'SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN done = 1 THEN 1 ELSE 0 END), 0) AS completed FROM task_checklist_items WHERE task_id = ?',
        cur.id
      );
      const total = Number(clStats?.total || 0);
      const completed = Number(clStats?.completed || 0);
      if (total > 0 && completed < total) {
        throw new HttpError(400, `В чек-листе остались невыполненные пункты (${completed}/${total})`);
      }
      nextWorkflow = 'ticket';
      nextStage = 'approved';
      nextDirectorId = user.id;
      dirBy = user.id;
      dirAt = nowSql;
      if (stage === 'manager_review' && !mgrAt) {
        mgrBy = user.id;
        mgrAt = nowSql;
      }
      if (clean.markDone !== false) nextStatus = 'done';
      notifyIds = [cur.createdBy, cur.assigneeId, cur.managerId, ...(cur.coassignees || [])];
      notifTitle = `Утверждено директором: ${cur.title}`;
      notifBody = `${proj?.name || ''} · Утвердил(а): ${user.name}`.trim();
      notifI18n = { key: 'task_approved_director', params: { title: cur.title, projectName: proj?.name || '', actorName: user.name } };
    } else if (action === 'reject') {
      if (stage === 'manager_review' && !isManagerActor) {
        throw new HttpError(403, 'Вернуть на этапе менеджера может проверяющий менеджер или администратор');
      }
      if (stage === 'director_review' && !isDirectorRole) {
        throw new HttpError(403, 'Вернуть с этапа директора может только Директор (Admin / Super Admin)');
      }
      if (!['manager_review', 'director_review'].includes(stage)) {
        throw new HttpError(409, 'Вернуть на доработку можно только заявку в процессе согласования');
      }
      if (!note) throw new HttpError(400, 'Укажите причину возврата на доработку');
      nextStage = 'rejected';
      mgrBy = null;
      mgrAt = null;
      dirBy = null;
      dirAt = null;
      if (nextStatus === 'review') nextStatus = 'todo';
      notifyIds = [cur.createdBy, cur.assigneeId, ...(stage === 'director_review' && cur.managerId ? [cur.managerId] : [])];
      notifTitle = `Возвращено на доработку: ${cur.title}`;
      notifBody = `${user.name}: ${note}`.slice(0, 240);
      notifI18n = { key: 'task_rejected', params: { title: cur.title, actorName: user.name, note } };
    } else if (action === 'reopen') {
      if (stage === 'approved' && !isDirectorRole) {
        throw new HttpError(403, 'Переоткрыть утверждённую заявку может только Директор (Admin / Super Admin)');
      }
      if (!canEditTask(workDb, user, cur)) {
        throw new HttpError(403, 'Недостаточно прав для сброса согласования');
      }
      nextStage = 'none';
      mgrBy = null;
      mgrAt = null;
      dirBy = null;
      dirAt = null;
      if (nextStatus === 'done' || nextStatus === 'review') nextStatus = 'progress';
    }

    const apprDoneAt = nextStatus === 'done'
      ? (cur.status === 'done' && cur.completedAt ? cur.completedAt : nowSql)
      : (action === 'reopen' ? null : (cur.completedAt || null));
    const apprDoneBy = nextStatus === 'done'
      ? (cur.status === 'done' && cur.completedBy ? cur.completedBy : user.id)
      : (action === 'reopen' ? null : (cur.completedBy || null));
    const apprWfStatus = nextStage === 'approved'
      ? 'completed'
      : (nextStage === 'rejected' ? 'revision_required' : (['manager_review', 'director_review'].includes(nextStage) ? 'under_review' : (action === 'reopen' ? 'in_progress' : deriveWorkflowStatus(cur))));
    try {
      workDb.run(
        `UPDATE tasks SET
           workflow_type = ?, approval_stage = ?, workflow_status = ?, manager_id = ?, director_id = ?,
           manager_approved_by = ?, manager_approved_at = ?, director_approved_by = ?, director_approved_at = ?,
           approval_note = ?, status = ?, completed_at = ?, completed_by = ?, updated_at = ?
         WHERE id = ?`,
        nextWorkflow, nextStage, apprWfStatus, nextManagerId, nextDirectorId,
        mgrBy, mgrAt, dirBy, dirAt,
        note || (action === 'reopen' ? '' : cur.approvalNote || ''),
        nextStatus, apprDoneAt, apprDoneBy, nowSql, cur.id
      );
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
      try {
        workDb.run(
          `UPDATE tasks SET
             workflow_type = ?, approval_stage = ?, manager_id = ?, director_id = ?,
             manager_approved_by = ?, manager_approved_at = ?, director_approved_by = ?, director_approved_at = ?,
             approval_note = ?, status = ?, completed_at = ?, completed_by = ?, updated_at = ?
           WHERE id = ?`,
          nextWorkflow, nextStage, nextManagerId, nextDirectorId,
          mgrBy, mgrAt, dirBy, dirAt,
          note || (action === 'reopen' ? '' : cur.approvalNote || ''),
          nextStatus, apprDoneAt, apprDoneBy, nowSql, cur.id
        );
      } catch (err2) {
        if (!isMissingSchemaError(err2)) throw err2;
        workDb.run(
          `UPDATE tasks SET
             workflow_type = ?, approval_stage = ?, manager_id = ?, director_id = ?,
             manager_approved_by = ?, manager_approved_at = ?, director_approved_by = ?, director_approved_at = ?,
             approval_note = ?, status = ?, updated_at = ?
           WHERE id = ?`,
          nextWorkflow, nextStage, nextManagerId, nextDirectorId,
          mgrBy, mgrAt, dirBy, dirAt,
          note || (action === 'reopen' ? '' : cur.approvalNote || ''),
          nextStatus, nowSql, cur.id
        );
      }
    }
    workflowApi?.recordWorkflowEvent({
      taskId: cur.id,
      actorUserId: user.id,
      eventType: `approval_${action}`,
      fromStatus: deriveWorkflowStatus(cur),
      toStatus: apprWfStatus,
      note,
      nowSql,
    });

    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: `task.approval_${action}`,
      targetType: 'task',
      targetId: cur.id,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { fromStage: stage, toStage: nextStage, managerId: nextManagerId, directorId: nextDirectorId },
    });

    if (notifyIds.length && notifTitle) {
      sendTaskNotifications({
        recipientIds: notifyIds,
        type: 'task_approval',
        i18n: notifI18n,
        title: notifTitle,
        body: notifBody,
        taskId: cur.id,
        projectId: cur.projectId,
        actorUserId: user.id,
      });
    }
    return getTaskOrThrow(cur.id);
    });
  });

  route('DELETE', '/api/tasks/:id', {}, ({ user, params }) => {
    const cur = getTaskOrThrow(params.id);
    if (!canDeleteTask(workDb, user, cur)) {
      throw new HttpError(403, 'Удалять задачу может её автор, руководитель проекта или администратор');
    }
    workDb.run('DELETE FROM tasks WHERE id = ?', params.id);
    return { ok: true };
  });

  route('GET', '/api/mentions/candidates', {}, ({ user, url }) => {
    const taskId = Number(url.searchParams.get('taskId') || 0);
    const projectId = Number(url.searchParams.get('projectId') || 0);
    let task = null;
    if (taskId > 0) {
      task = getTaskOrThrow(taskId);
      if (!canViewTask(workDb, user, task)) {
        throw new HttpError(403, 'Нет доступа к этой задаче');
      }
    } else if (projectId > 0) {
      getProjectOrThrow(projectId);
      if (!canAccessProject(workDb, user, projectId)) {
        throw new HttpError(403, 'Нет доступа к этому проекту');
      }
    } else {
      throw new HttpError(400, 'Укажите taskId или projectId');
    }

    const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
    const allUsers = workDb.all(
      `SELECT u.id, u.name, u.title, u.access,
              COALESCE(u.gender, 'unspecified') AS gender,
              COALESCE(u.nationality, '') AS nationality,
              COALESCE(ua.version, 0) AS avatarVersion
       FROM users u
       LEFT JOIN user_avatars ua ON ua.user_id = u.id
       WHERE u.active = 1 AND u.deleted_at IS NULL AND COALESCE(u.account_status, 'active') = 'active'
       ORDER BY u.name`
    );
    return allUsers
      .filter(u => u.id !== user.id)
      .filter(u => (task ? canViewTask(workDb, u, task) : canAccessProject(workDb, u, projectId)))
      .filter(u => !q || String(u.name || '').toLowerCase().includes(q) || String(u.title || '').toLowerCase().includes(q))
      .map(u => ({
        id: Number(u.id),
        name: u.name,
        title: u.title || '',
        access: u.access,
        gender: u.gender || 'unspecified',
        nationality: u.nationality || '',
        avatarVersion: Number(u.avatarVersion || 0),
      }));
  });

  route('GET', '/api/tasks/:id/comments', {}, ({ user, params, ip, userAgent }) => {
    const task = getTaskOrThrow(params.id);
    if (!canViewTask(workDb, user, task)) {
      db.appendAuditLog({
        actorUserId: user.id,
        actorRole: user.access,
        action: 'comment.read_idor_denied',
        targetType: 'task',
        targetId: params.id,
        status: 'denied',
        ipAddress: ip,
        userAgent,
      });
      throw new HttpError(403, 'Нет доступа к комментариям этой задачи');
    }
    let comments;
    try {
      comments = workDb.all(
        `SELECT c.id, c.user_id AS userId, COALESCE(u.name, 'Удалённый пользователь') AS userName,
                COALESCE(u.gender, 'unspecified') AS userGender, COALESCE(u.nationality, '') AS userNationality,
                COALESCE(ua.version, 0) AS avatarVersion, c.body, c.mentions_json AS mentionsJson, c.created_at AS createdAt
         FROM comments c
         LEFT JOIN users u ON u.id = c.user_id
         LEFT JOIN user_avatars ua ON ua.user_id = c.user_id
         WHERE c.task_id = ? ORDER BY c.id`,
        params.id
      ).map(c => ({ ...c, avatarVersion: Number(c.avatarVersion || 0) }));
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
      comments = workDb.all(
        `SELECT c.id, c.user_id AS userId, COALESCE(u.name, 'Удалённый пользователь') AS userName, c.body, c.created_at AS createdAt
         FROM comments c LEFT JOIN users u ON u.id = c.user_id WHERE c.task_id = ? ORDER BY c.id`,
        params.id
      );
    }
    if (!comments.length) return comments;

    const allMentionIds = new Set();
    const parsedComments = comments.map(({ mentionsJson, ...c }) => {
      let mentionIds = [];
      if (mentionsJson) {
        try {
          const arr = JSON.parse(mentionsJson);
          if (Array.isArray(arr)) mentionIds = arr.map(Number).filter(n => Number.isInteger(n) && n > 0);
        } catch { /* ignore */ }
      } else if (c.body && c.body.includes('@')) {
        mentionIds = extractMentionedUserIdsForTask(task, c.body, null);
      }
      mentionIds.forEach(id => allMentionIds.add(id));
      return { ...c, mentionIds };
    });

    const mentionUserMap = new Map();
    if (allMentionIds.size) {
      const mList = [...allMentionIds];
      try {
        const mRows = workDb.all(
          `SELECT u.id, u.name, u.title, u.access, COALESCE(u.gender, 'unspecified') AS gender,
                  COALESCE(u.nationality, '') AS nationality, COALESCE(ua.version, 0) AS avatarVersion
           FROM users u LEFT JOIN user_avatars ua ON ua.user_id = u.id
           WHERE u.id IN (${inPlaceholders(mList)})`,
          ...mList
        );
        for (const r of mRows) {
          mentionUserMap.set(Number(r.id), {
            id: Number(r.id),
            name: r.name,
            title: r.title || '',
            access: r.access,
            gender: r.gender || 'unspecified',
            nationality: r.nationality || '',
            avatarVersion: Number(r.avatarVersion || 0),
          });
        }
      } catch { /* fallback if pre-014 */ }
    }

    let links = [];
    try {
      links = workDb.all(
        `SELECT l.id, l.provider, l.remote_file_id AS fileId, l.file_name AS name, l.mime_type AS mimeType,
                l.size_bytes AS sizeBytes, l.web_url AS webUrl, l.preview_url AS previewUrl,
                l.internal_file_id AS internalFileId, l.comment_id AS commentId, l.attached_by AS attachedBy,
                l.created_at AS createdAt,
                lf.status AS internalStatus, lf.mime_type AS internalMimeType, lf.size_bytes AS internalSizeBytes
         FROM external_file_links l
         LEFT JOIN files lf ON lf.id = l.internal_file_id
         WHERE l.target_type = 'comment' AND l.task_id = ?
         ORDER BY l.id ASC`,
        params.id
      );
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
      try {
        links = workDb.all(
          `SELECT id, provider, remote_file_id AS fileId, file_name AS name, mime_type AS mimeType,
                  size_bytes AS sizeBytes, web_url AS webUrl, preview_url AS previewUrl,
                  comment_id AS commentId, attached_by AS attachedBy, created_at AS createdAt
           FROM external_file_links
           WHERE target_type = 'comment' AND task_id = ?
           ORDER BY id ASC`,
          params.id
        );
      } catch (err2) {
        if (!isMissingSchemaError(err2)) throw err2;
      }
    }
    const byComment = new Map();
    for (const l of links) {
      const cid = Number(l.commentId);
      if (!byComment.has(cid)) byComment.set(cid, []);
      const intId = l.internalFileId ? Number(l.internalFileId) : (l.provider === 'platform' && /^\d+$/.test(String(l.fileId || '')) ? Number(l.fileId) : null);
      byComment.get(cid).push({
        id: Number(l.id),
        provider: l.provider || 'google_drive',
        fileId: l.fileId,
        name: l.name,
        mimeType: l.mimeType || l.internalMimeType || 'application/octet-stream',
        sizeBytes: Number(l.sizeBytes || l.internalSizeBytes || 0),
        webUrl: l.webUrl,
        previewUrl: l.previewUrl || '',
        attachedBy: l.attachedBy ? Number(l.attachedBy) : null,
        createdAt: l.createdAt,
        internalFileId: intId,
        internalDownloadUrl: intId ? `/api/v1/files/${intId}/download` : '',
        internalPreviewUrl: intId ? `/api/v1/files/${intId}/download?inline=1` : '',
        internalMimeType: l.internalMimeType || '',
        internalAvailable: Boolean(intId && (l.internalStatus === 'active' || l.provider === 'platform')),
        readOnly: true,
      });
    }
    return parsedComments.map(c => ({
      ...c,
      mentionedUsers: c.mentionIds.map(id => mentionUserMap.get(id)).filter(Boolean),
      attachments: byComment.get(Number(c.id)) || [],
    }));
  });

  route('POST', '/api/tasks/:id/comments', {}, ({ user, params, body }) => {
    const task = getTaskOrThrow(params.id);
    if (!canViewTask(workDb, user, task)) {
      throw new HttpError(403, 'Нет доступа к комментированию этой задачи');
    }
    rejectUnknownFields(body || {}, ['body', 'mentionIds', 'fileIds', 'deferNotify']);
    const clean = pickAllowed(body || {}, ['body', 'mentionIds', 'fileIds', 'deferNotify']);
    const text = str(clean.body, 'Комментарий', { required: true, max: 5000 });
    const rawMentionIds = parseMentionIdsField(clean.mentionIds, 20);
    const commentFiles = clean.fileIds !== undefined ? validatePlatformAttachmentFiles(user, clean.fileIds) : [];
    if (commentFiles.length > 10) throw new HttpError(400, 'Можно прикрепить не более 10 файлов к комментарию');
    if (rawMentionIds.length) {
      const candidateRows = workDb.all(
        `SELECT id, access, active, deleted_at, COALESCE(account_status, 'active') AS accountStatus FROM users WHERE id IN (${inPlaceholders(rawMentionIds)})`,
        ...rawMentionIds
      );
      const validExplicit = candidateRows.filter(u =>
        Number(u.active) === 1
        && !u.deleted_at
        && u.accountStatus === 'active'
        && canViewTask(workDb, { id: u.id, access: u.access }, task)
      );
      if (validExplicit.length !== rawMentionIds.length) {
        throw new HttpError(400, 'Упомянуть можно только активных сотрудников с доступом к этой задаче');
      }
    }
    const mentionedIds = extractMentionedUserIdsForTask(task, text, user.id, rawMentionIds);
    const { r } = workDb.tx(() => {
      let ins;
      try {
        ins = workDb.run(
          'INSERT INTO comments (task_id, user_id, body, mentions_json) VALUES (?, ?, ?, ?)',
          params.id, user.id, text, JSON.stringify(mentionedIds)
        );
      } catch (err) {
        if (!isMissingSchemaError(err)) throw err;
        ins = workDb.run('INSERT INTO comments (task_id, user_id, body) VALUES (?, ?, ?)', params.id, user.id, text);
      }
      const commentId = Number(ins.lastInsertRowid);
      for (const f of commentFiles) {
        try {
          workDb.run(
            `INSERT INTO external_file_links (
               provider, remote_file_id, file_name, mime_type, size_bytes, web_url, preview_url,
               internal_file_id, target_type, project_id, task_id, comment_id, owner_user_id, doc_scope, attached_by
             ) VALUES ('platform', ?, ?, ?, ?, '', '', ?, 'comment', ?, ?, ?, NULL, '', ?)`,
            String(f.id),
            String(f.originalName || 'file').slice(0, 255),
            String(f.mimeType || 'application/octet-stream').slice(0, 120),
            Number(f.sizeBytes || 0),
            f.id,
            task.projectId,
            task.id,
            commentId,
            user.id
          );
        } catch (err) {
          if (!isMissingSchemaError(err)) throw err;
        }
      }
      return { r: ins };
    });
    const dispatchCommentNotifications = () => {
      const res = { inserted: 0, errors: [] };
      if (mentionedIds.length) {
        const mRes = sendTaskNotifications({
          recipientIds: mentionedIds,
          type: 'task_mention',
          i18n: { key: 'task_mention', params: { title: task.title, actorName: user.name, snippet: text } },
          title: `Вас упомянули в задаче: ${task.title}`,
          body: `${user.name}: ${text.slice(0, 140)}`,
          taskId: task.id,
          projectId: task.projectId,
          actorUserId: user.id,
        });
        res.inserted += mRes.inserted || 0;
        res.errors.push(...(mRes.errors || []));
      }
      const mentionedSet = new Set(mentionedIds);
      const commentRecipients = [task.assigneeId, ...(task.coassignees || []), ...(task.watchers || []), task.createdBy, task.managerId, task.directorId]
        .filter(id => id && !mentionedSet.has(Number(id)));
      const cRes = sendTaskNotifications({
        recipientIds: commentRecipients,
        type: 'task_comment',
        i18n: { key: 'task_comment', params: { title: task.title, actorName: user.name, snippet: text } },
        title: `Новый комментарий: ${task.title}`,
        body: `${user.name}: ${text.slice(0, 140)}`,
        taskId: task.id,
        projectId: task.projectId,
        actorUserId: user.id,
      });
      res.inserted += cRes.inserted || 0;
      res.errors.push(...(cRes.errors || []));
      return res;
    };
    if (!clean.deferNotify) dispatchCommentNotifications();
    return { id: Number(r.lastInsertRowid), ok: true, mentionIds: mentionedIds };
  });

  route('POST', '/api/tasks/:id/comments/:cid/notify', {}, ({ user, params }) => {
    const task = getTaskOrThrow(params.id);
    if (!canViewTask(workDb, user, task)) {
      throw new HttpError(403, 'Нет доступа к этой задаче');
    }
    const cid = Number(params.cid);
    if (!Number.isInteger(cid) || cid <= 0) throw new HttpError(400, 'Некорректный ID комментария');
    const c = workDb.get('SELECT id, user_id AS userId, body, mentions_json AS mentionsJson FROM comments WHERE id = ? AND task_id = ?', cid, task.id);
    if (!c) throw new HttpError(404, 'Комментарий не найден');
    if (Number(c.userId) !== user.id && !isAdminOrAbove(user)) {
      throw new HttpError(403, 'Нет прав отправлять уведомление для этого комментария');
    }
    let mentionedIds = [];
    try { mentionedIds = JSON.parse(c.mentionsJson || '[]').map(Number).filter(n => n > 0); } catch { mentionedIds = []; }
    const mRes = mentionedIds.length
      ? sendTaskNotifications({
          recipientIds: mentionedIds,
          type: 'task_mention',
          i18n: { key: 'task_mention', params: { title: task.title, actorName: user.name, snippet: c.body } },
          title: `Вас упомянули в задаче: ${task.title}`,
          body: `${user.name}: ${String(c.body || '').slice(0, 140)}`,
          taskId: task.id,
          projectId: task.projectId,
          actorUserId: user.id,
        })
      : { inserted: 0, errors: [] };
    const mentionedSet = new Set(mentionedIds);
    const commentRecipients = [task.assigneeId, ...(task.coassignees || []), ...(task.watchers || []), task.createdBy, task.managerId, task.directorId]
      .filter(id => id && !mentionedSet.has(Number(id)));
    const cRes = sendTaskNotifications({
      recipientIds: commentRecipients,
      type: 'task_comment',
      i18n: { key: 'task_comment', params: { title: task.title, actorName: user.name, snippet: c.body } },
      title: `Новый комментарий: ${task.title}`,
      body: `${user.name}: ${String(c.body || '').slice(0, 140)}`,
      taskId: task.id,
      projectId: task.projectId,
      actorUserId: user.id,
    });
    if (mRes.errors?.length || cRes.errors?.length) {
      throw new HttpError(500, 'Не удалось сохранить уведомление о комментарии');
    }
    return { ok: true, notified: (mRes.inserted || 0) + (cRes.inserted || 0) };
  });

  route('GET', '/api/notifications', { allowDuringSetup: true }, ({ user, url }) => {
    if (cfg.setupMode) {
      return { notifications: [], unreadCount: 0, preferences: getNotifPrefs(user.id) };
    }
    const afterId = Number(url.searchParams.get('afterId') || 0);
    const unreadOnly = url.searchParams.get('unread') === '1';
    const limit = Math.min(100, Math.max(1, Math.trunc(Number(url.searchParams.get('limit'))) || 40));
    const where = ['n.user_id = ?'];
    const args = [user.id];
    if (Number.isInteger(afterId) && afterId > 0) {
      where.push('n.id > ?');
      args.push(afterId);
    }
    if (unreadOnly) where.push('n.read_at IS NULL');
    let notifications;
    try {
      notifications = workDb.all(
        `SELECT n.id, n.type, n.title, n.body, n.task_id AS taskId, n.project_id AS projectId,
                n.discussion_id AS discussionId, n.target_url AS targetUrl,
                n.actor_user_id AS actorUserId, n.read_at AS readAt, n.created_at AS createdAt
         FROM notifications n
         WHERE ${where.join(' AND ')}
         ORDER BY n.id DESC LIMIT ${limit}`,
        ...args
      );
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
      notifications = workDb.all(
        `SELECT n.id, n.type, n.title, n.body, n.task_id AS taskId, n.project_id AS projectId,
                n.actor_user_id AS actorUserId, n.read_at AS readAt, n.created_at AS createdAt
         FROM notifications n
         WHERE ${where.join(' AND ')}
         ORDER BY n.id DESC LIMIT ${limit}`,
        ...args
      );
    }
    const unreadCount = workDb.get('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL', user.id)?.n || 0;
    return {
      notifications,
      unreadCount,
      preferences: getNotifPrefs(user.id),
      pushSubscriptionsCount: getUserPushSubscriptionCount(workDb, user.id),
    };
  });

  /* ==================== PWA Web Push (VAPID + Subscriptions) ==================== */

  route('GET', '/api/push/vapid-public-key', {}, () => {
    const vapid = ensureVapidKeys(db, cfg);
    return {
      enabled: Boolean(vapid?.configured),
      publicKey: vapid?.publicKey || '',
    };
  });

  route('GET', '/api/push/subscriptions', {}, ({ user }) => {
    const vapid = ensureVapidKeys(db, cfg);
    const count = getUserPushSubscriptionCount(workDb, user.id);
    return {
      enabled: Boolean(vapid?.configured),
      publicKey: vapid?.publicKey || '',
      count,
      active: count > 0,
    };
  });

  route('POST', '/api/push/subscribe', { maxBodyBytes: 16 * 1024 }, async ({ user, body, ip, userAgent }) => {
    rejectUnknownFields(body || {}, ['endpoint', 'keys', 'appVersion']);
    const vapid = ensureVapidKeys(db, cfg);
    if (!vapid?.configured) {
      throw new HttpError(503, 'Web Push VAPID недоступен');
    }
    const saved = await upsertPushSubscription(workDb, cfg, {
      userId: user.id,
      endpoint: body?.endpoint,
      keys: body?.keys,
      userAgent,
      appVersion: body?.appVersion || readAppVersionInfo().version,
    });
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'push.subscribe',
      targetType: 'push_subscription',
      targetId: saved.id,
      status: 'success',
      ipAddress: ip,
      userAgent,
    });
    return { ok: true, id: saved.id, count: saved.count };
  });

  route('POST', '/api/push/unsubscribe', { maxBodyBytes: 8 * 1024 }, ({ user, body, ip, userAgent }) => {
    rejectUnknownFields(body || {}, ['endpoint', 'all']);
    const count = deletePushSubscription(workDb, user.id, {
      endpoint: body?.endpoint || '',
      all: Boolean(body?.all),
    });
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'push.unsubscribe',
      targetType: 'push_subscription',
      targetId: user.id,
      status: 'success',
      ipAddress: ip,
      userAgent,
    });
    return { ok: true, count };
  });

  route('POST', '/api/push/mobile/register', { maxBodyBytes: 8 * 1024 }, ({ user, body, ip, userAgent }) => {
    rejectUnknownFields(body || {}, ['token', 'mobilePushToken', 'platform', 'mobilePlatform', 'enabled']);
    const clean = pickAllowed(body || {}, ['token', 'mobilePushToken', 'platform', 'mobilePlatform', 'enabled']);
    const rawToken = String(clean.token ?? clean.mobilePushToken ?? '').trim();
    if (!/^Expo(nent)?PushToken\[[^\]]{6,200}\]$/.test(rawToken)) {
      throw new HttpError(400, 'Некорректный нативный push-токен устройства (ожидается ExpoPushToken[...])');
    }
    const plat = String(clean.platform ?? clean.mobilePlatform ?? '').trim().toLowerCase();
    if (!['android', 'ios'].includes(plat)) {
      throw new HttpError(400, 'Платформа должна быть android или ios');
    }
    const preferences = upsertNotifPrefs(user.id, {
      mobilePushToken: rawToken,
      mobilePlatform: plat,
      ...(clean.enabled !== undefined ? { enabled: Boolean(clean.enabled) } : {}),
    });
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'push.mobile_register',
      targetType: 'notification_preferences',
      targetId: user.id,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { platform: plat },
    });
    return { ok: true, registered: true, platform: plat, preferences };
  });

  route('POST', '/api/push/test', { maxBodyBytes: 4 * 1024 }, async ({ user }) => {
    const count = getUserPushSubscriptionCount(workDb, user.id);
    if (!count) {
      throw new HttpError(409, 'Подписка на push-уведомления для этого устройства ещё не активна');
    }
    const res = await sendWebPushBatch(workDb, cfg, [{
      userId: user.id,
      notificationId: null,
      type: 'push_test',
      title: 'Smart Tech PM',
      body: 'Push-уведомления на этом устройстве работают корректно.',
      tag: `smarttech-push-test-${user.id}`,
      url: '/#settings/notifications',
    }]);
    return { ok: res.delivered > 0, ...res };
  });

  route('GET', '/api/push/status', {}, ({ user }) => {
    const vapid = ensureVapidKeys(db, cfg);
    const webSubscriptionsCount = getUserPushSubscriptionCount(workDb, user.id);
    const prefs = getNotifPrefs(user.id);
    const mobileRegistered = Boolean(prefs.mobilePushToken && /^Expo(nent)?PushToken\[[^\]]{6,200}\]$/.test(prefs.mobilePushToken));
    return {
      webPushEnabled: Boolean(vapid?.configured),
      webSubscriptionsCount,
      webActive: webSubscriptionsCount > 0,
      mobileRegistered,
      mobilePlatform: mobileRegistered ? (prefs.mobilePlatform || '') : '',
      notifEnabled: Boolean(prefs.enabled),
      notifyAssigned: Boolean(prefs.notifyAssigned),
      notifyUpdated: Boolean(prefs.notifyUpdated),
      notifyMail: prefs.notifyMail !== false,
      notifyEmail: Boolean(prefs.notifyEmail),
      taskReminderEmailAllowed: prefs.taskReminderEmailAllowed !== false,
    };
  });

  route('POST', '/api/push/mobile/test', { maxBodyBytes: 4 * 1024 }, async ({ user, body }) => {
    rejectUnknownFields(body || {}, []);
    const prefs = getNotifPrefs(user.id);
    if (!prefs.mobilePushToken || !/^Expo(nent)?PushToken\[[^\]]{6,200}\]$/.test(prefs.mobilePushToken)) {
      throw new HttpError(409, 'Нативное мобильное устройство ещё не зарегистрировано для push-уведомлений');
    }
    const msg = renderServerNotification(user.preferredLanguage, 'push_test', {});
    const res = await dispatchExpoPushBatch([{
      to: prefs.mobilePushToken,
      sound: 'default',
      title: msg.title,
      body: msg.body,
      data: { type: 'push_test', url: '/#settings/notifications' },
    }], [{ userId: user.id, token: prefs.mobilePushToken }]);
    return { ok: res.sent > 0 && res.errors.length === 0, platform: prefs.mobilePlatform || '', ...res };
  });

  route('PUT', '/api/notifications/preferences', {}, ({ user, body }) => {
    const allowed = ['enabled', 'notifyAssigned', 'notifyUpdated', 'notifyMail', 'notifyEmail', 'mobilePushToken', 'mobilePlatform'];
    rejectUnknownFields(body, allowed);
    const clean = pickAllowed(body, allowed);
    const preferences = upsertNotifPrefs(user.id, clean);
    return { ok: true, preferences };
  });

  route('POST', '/api/notifications/read', {}, ({ user, body }) => {
    const allowed = ['id', 'ids'];
    rejectUnknownFields(body, allowed);
    const clean = pickAllowed(body, allowed);
    const rawIds = Array.isArray(clean.ids) ? clean.ids : (clean.id !== undefined ? [clean.id] : []);
    const ids = [...new Set(rawIds.map(Number).filter(n => Number.isInteger(n) && n > 0))];
    if (!ids.length) throw new HttpError(400, 'Укажите ID уведомления');
    if (ids.length > 500) throw new HttpError(400, 'Не более 500 уведомлений за один запрос');
    const ph = inPlaceholders(ids);
    workDb.run(
      `UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL AND id IN (${ph})`,
      utcNowSql(), user.id, ...ids
    );
    const unreadCount = workDb.get('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL', user.id)?.n || 0;
    return { ok: true, unreadCount };
  });

  route('POST', '/api/notifications/read-all', {}, ({ user }) => {
    workDb.run('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL', utcNowSql(), user.id);
    return { ok: true, unreadCount: 0 };
  });

  route('DELETE', '/api/comments/:id', {}, ({ user, params }) => {
    const cid = Number(params.id);
    if (!Number.isInteger(cid) || cid <= 0) throw new HttpError(400, 'Некорректный ID');
    const c = workDb.get('SELECT user_id AS userId FROM comments WHERE id = ?', cid);
    if (!c) throw new HttpError(404, 'Комментарий не найден');
    if (c.userId !== user.id && !isAdminOrAbove(user)) {
      throw new HttpError(403, 'Можно удалять только свои комментарии');
    }
    workDb.run('DELETE FROM comments WHERE id = ?', cid);
    return { ok: true };
  });

  route('GET', '/api/work-logs', {}, ({ user, url }) => {
    if (!hasPermission(user, 'worklogs')) {
      throw new HttpError(403, 'Раздел «Учёт времени» отключён для вашей учётной записи');
    }
    const optionalId = name => {
      const raw = url.searchParams.get(name);
      if (raw === null || raw === '') return null;
      const n = Number(raw);
      if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, `Некорректный параметр ${name}`);
      return n;
    };
    const projectId = optionalId('projectId');
    const taskId = optionalId('taskId');
    const userIdParam = optionalId('userId');

    // Visibility and filters are applied in SQL before LIMIT, so a filter never misses older matching rows.
    const where = [];
    const args = [];
    if (!isAdminOrAbove(user)) {
      const visList = user.access === 'manager' ? [...accessibleProjectIds(workDb, user)] : [];
      if (visList.length) {
        where.push(`(wl.project_id IN (${inPlaceholders(visList)}) OR wl.user_id = ?)`);
        args.push(...visList, user.id);
      } else {
        where.push('wl.user_id = ?');
        args.push(user.id);
      }
    }
    if (projectId) { where.push('wl.project_id = ?'); args.push(projectId); }
    if (taskId) { where.push('wl.task_id = ?'); args.push(taskId); }
    if (userIdParam && (isAdminOrAbove(user) || user.access === 'manager' || userIdParam === user.id)) {
      where.push('wl.user_id = ?');
      args.push(userIdParam);
    }
    return workDb.all(
      `SELECT wl.id, wl.project_id AS projectId, wl.task_id AS taskId, wl.user_id AS userId,
              u.name AS userName, p.name AS projectName, wl.work_date AS workDate,
              wl.hours, wl.description, wl.billable, wl.created_at AS createdAt, wl.updated_at AS updatedAt
       FROM work_logs wl
       JOIN users u ON u.id = wl.user_id
       JOIN projects p ON p.id = wl.project_id
       ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
       ORDER BY wl.work_date DESC, wl.id DESC LIMIT 300`,
      ...args
    );  });

  route('POST', '/api/work-logs', {}, ({ user, body, ip, userAgent }) => {
    if (user.access === 'hr' && !user.hasCustomPermissions) throw new HttpError(403, 'Роль HR не ведёт учёт проектных часов');
    if (!hasPermission(user, 'worklogs')) throw new HttpError(403, 'Учёт рабочего времени отключён для вашей учётной записи');
    const allowed = ['projectId', 'taskId', 'workDate', 'hours', 'description', 'billable'];
    rejectUnknownFields(body, allowed);
    const clean = pickAllowed(body, allowed);
    const projectId = refId(workDb, clean.projectId, 'projects', 'Проект', true);
    if (!isAdminOrAbove(user) && !canAccessProject(workDb, user, projectId)) {
      throw new HttpError(403, 'Нет доступа к выбранному проекту');
    }
    const taskId = clean.taskId ? refId(workDb, clean.taskId, 'tasks', 'Задача') : null;
    if (taskId) {
      const task = getTaskOrThrow(taskId);
      if (task.projectId !== projectId) throw new HttpError(400, 'Задача принадлежит другому проекту');
    }
    const workDate = dateStr(clean.workDate || new Date().toISOString().slice(0, 10), 'Дата работы');
    if (!workDate) throw new HttpError(400, 'Укажите корректную дату (YYYY-MM-DD)');
    const hours = Number(clean.hours);
    if (!Number.isFinite(hours) || hours <= 0 || hours > 24) {
      throw new HttpError(400, 'Количество часов должно быть от 0.1 до 24');
    }
    const description = str(clean.description, 'Описание работ', { max: 1000 });
    const billable = clean.billable === undefined ? 1 : (Number(clean.billable) ? 1 : 0);

    const ins = workDb.run(
      'INSERT INTO work_logs (project_id, task_id, user_id, work_date, hours, description, billable) VALUES (?, ?, ?, ?, ?, ?, ?)',
      projectId, taskId, user.id, workDate, hours, description, billable
    );
    const wid = Number(ins.lastInsertRowid);
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'work_log.create',
      targetType: 'work_log',
      targetId: wid,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { projectId, taskId, hours, workDate },
    });
    return workDb.get(
      `SELECT wl.id, wl.project_id AS projectId, wl.task_id AS taskId, wl.user_id AS userId,
              u.name AS userName, wl.work_date AS workDate, wl.hours, wl.description, wl.billable,
              wl.created_at AS createdAt, wl.updated_at AS updatedAt
       FROM work_logs wl JOIN users u ON u.id = wl.user_id WHERE wl.id = ?`,
      wid
    );
  });

  route('PUT', '/api/work-logs/:id', {}, ({ user, params, body }) => {
    if (!hasPermission(user, 'worklogs')) {
      throw new HttpError(403, 'Учёт рабочего времени отключён для вашей учётной записи');
    }
    const wid = Number(params.id);
    if (!Number.isInteger(wid) || wid <= 0) throw new HttpError(400, 'Некорректный ID записи');
    const cur = workDb.get('SELECT * FROM work_logs WHERE id = ?', wid);
    if (!cur) throw new HttpError(404, 'Запись рабочего времени не найдена');
    const proj = getProjectOrThrow(cur.project_id);
    if (cur.user_id !== user.id && !canEditProject(user, proj)) {
      throw new HttpError(403, 'Редактировать запись может её автор, руководитель проекта или администратор');
    }
    const allowed = ['workDate', 'hours', 'description', 'billable'];
    rejectUnknownFields(body, allowed);
    const clean = pickAllowed(body, allowed);
    const nextDate = clean.workDate !== undefined ? dateStr(clean.workDate, 'Дата работы') : cur.work_date;
    if (!nextDate) throw new HttpError(400, 'Укажите корректную дату');
    const nextHours = clean.hours !== undefined ? Number(clean.hours) : cur.hours;
    if (!Number.isFinite(nextHours) || nextHours <= 0 || nextHours > 24) {
      throw new HttpError(400, 'Количество часов должно быть от 0.1 до 24');
    }
    const nextDesc = clean.description !== undefined ? str(clean.description, 'Описание работ', { max: 1000 }) : cur.description;
    const nextBill = clean.billable !== undefined ? (Number(clean.billable) ? 1 : 0) : cur.billable;
    workDb.run(
      'UPDATE work_logs SET work_date = ?, hours = ?, description = ?, billable = ?, updated_at = ? WHERE id = ?',
      nextDate, nextHours, nextDesc, nextBill, utcNowSql(), wid
    );
    return workDb.get(
      `SELECT wl.id, wl.project_id AS projectId, wl.task_id AS taskId, wl.user_id AS userId,
              u.name AS userName, wl.work_date AS workDate, wl.hours, wl.description, wl.billable,
              wl.created_at AS createdAt, wl.updated_at AS updatedAt
       FROM work_logs wl JOIN users u ON u.id = wl.user_id WHERE wl.id = ?`,
      wid
    );
  });

  route('DELETE', '/api/work-logs/:id', {}, ({ user, params }) => {
    if (!hasPermission(user, 'worklogs')) {
      throw new HttpError(403, 'Учёт рабочего времени отключён для вашей учётной записи');
    }
    const wid = Number(params.id);
    if (!Number.isInteger(wid) || wid <= 0) throw new HttpError(400, 'Некорректный ID записи');
    const cur = workDb.get('SELECT * FROM work_logs WHERE id = ?', wid);
    if (!cur) throw new HttpError(404, 'Запись рабочего времени не найдена');
    const proj = getProjectOrThrow(cur.project_id);
    if (cur.user_id !== user.id && !canEditProject(user, proj)) {
      throw new HttpError(403, 'Удалить запись может её автор, руководитель проекта или администратор');
    }
    workDb.run('DELETE FROM work_logs WHERE id = ?', wid);
    return { ok: true };
  });

  /* ==================== Users & RBAC Management ==================== */
  const activeSuperAdmins = exceptId =>
    db.get("SELECT COUNT(*) AS n FROM users WHERE access='super_admin' AND active=1 AND deleted_at IS NULL AND COALESCE(account_status, 'active') <> 'deleted' AND id<>?", exceptId).n;

  function deny(actor, action, target, ip, userAgent) {
    db.appendAuditLog({
      actorUserId: actor.id,
      actorRole: actor.access,
      action,
      targetType: 'user',
      targetId: target.id,
      status: 'denied',
      ipAddress: ip,
      userAgent,
      details: { targetRole: target.access },
    });
    return new HttpError(403, 'Недостаточно прав для этой операции с учётной записью равной или более высокой роли');
  }

  function formatAdminUserRow(row, extra = {}) {
    return {
      id: row.id,
      name: row.name,
      title: row.title,
      email: row.email,
      access: row.access,
      active: row.active,
      mfaEnabled: Boolean(row.mfaEnabled),
      hasCustomPermissions: Boolean(row.permissionsJson),
      permissions: resolveUserPermissions(row.access, row.permissionsJson),
      gender: row.gender || 'unspecified',
      nationality: row.nationality || '',
      preferredLanguage: row.preferredLanguage || '',
      inviteStatus: row.inviteStatus || '',
      inviteLang: row.inviteLang || '',
      inviteSentAt: row.inviteSentAt || null,
      inviteError: row.inviteError || '',
      mustChangePassword: Boolean(row.mustChangePassword),
      accountStatus: row.accountStatus || 'active',
      activatedAt: row.activatedAt || null,
      positionId: row.positionId ? Number(row.positionId) : null,
      positionName: row.positionName || '',
      departmentId: row.departmentId ? Number(row.departmentId) : null,
      department: row.department || '',
      managerId: row.managerId ? Number(row.managerId) : null,
      directorId: row.directorId ? Number(row.directorId) : null,
      ...extra,
    };
  }

  async function dispatchActivationInvitation({ actorUser, target, emailLang, auditAction, ip, userAgent }) {
    const liveCfg = resolveLiveSmtpConfig(cfg);
    if (!isMailConfigured(liveCfg)) {
      const smtpErr = liveCfg?.smtp?.error || 'SMTP_HOST not configured';
      const fallbackRender = renderWelcomeEmail({
        language: emailLang,
        nationality: target.nationality || '',
        employeeEmail: target.email,
        mode: 'activation_sent',
        platformUrl: liveCfg?.appOrigin || 'https://bebest.am',
      });
      if (target.invite_status !== 'sent') {
        db.run(
          'UPDATE users SET invite_status = ?, invite_lang = ?, invite_error = ? WHERE id = ?',
          'not_configured',
          emailLang,
          smtpErr.slice(0, 240),
          target.id
        );
      }
      db.appendAuditLog({
        actorUserId: actorUser.id,
        actorRole: actorUser.access,
        action: auditAction,
        targetType: 'user',
        targetId: target.id,
        status: 'failure',
        ipAddress: ip,
        userAgent,
        details: {
          lang: emailLang,
          deliveryStatus: 'not_configured',
          subject: fallbackRender.subject,
          recipient: target.email,
          mode: 'activation_link',
          resetPassword: false,
          error: smtpErr.slice(0, 240),
        },
      });
      return {
        attempted: false,
        delivered: false,
        status: 'not_configured',
        canonicalStatus: 'not_sent',
        language: emailLang,
        displayLanguage: toDisplayEmailLanguageCode(emailLang),
        subject: fallbackRender.subject,
        sentAt: null,
        error: smtpErr,
        activationExpiresAt: null,
      };
    }

    const isResend = auditAction === 'user.invite_resent';
    const tokenObj = createActivationToken(db, target, { actorUser, revokePrevious: false });
    const activationUrl = buildActivationLink(liveCfg, tokenObj.rawToken);
    let welcomeEmail;
    try {
      welcomeEmail = await sendWelcomeEmail(liveCfg, {
        to: target.email,
        activationUrl,
        language: emailLang,
        nationality: target.nationality || '',
        mode: 'activation_link',
      });
    } catch (err) {
      welcomeEmail = {
        attempted: true,
        delivered: false,
        status: 'failed',
        canonicalStatus: 'failed',
        language: emailLang,
        displayLanguage: toDisplayEmailLanguageCode(emailLang),
        subject: '',
        sentAt: null,
        error: String(err?.message || 'SMTP delivery failed').slice(0, 240),
      };
    }

    if (welcomeEmail.delivered) {
      db.tx(() => {
        revokeOtherActivationTokens(db, target.id, tokenObj.tokenHash);
        db.run(
          'UPDATE users SET invite_status = ?, invite_lang = ?, invite_sent_at = ?, invite_error = ? WHERE id = ?',
          'sent',
          welcomeEmail.language || emailLang,
          welcomeEmail.sentAt || utcNowSql(),
          '',
          target.id
        );
      });
    } else {
      revokeActivationTokenHash(db, tokenObj.tokenHash);
      const nextInviteStatus = (isResend && target.invite_status === 'sent') ? 'sent' : welcomeEmail.status;
      db.run(
        'UPDATE users SET invite_status = ?, invite_lang = ?, invite_error = ? WHERE id = ?',
        nextInviteStatus,
        welcomeEmail.language || emailLang,
        welcomeEmail.error || '',
        target.id
      );
    }

    db.appendAuditLog({
      actorUserId: actorUser.id,
      actorRole: actorUser.access,
      action: auditAction,
      targetType: 'user',
      targetId: target.id,
      status: welcomeEmail.delivered ? 'success' : 'failure',
      ipAddress: ip,
      userAgent,
      details: {
        lang: welcomeEmail.language || emailLang,
        deliveryStatus: welcomeEmail.status,
        subject: welcomeEmail.subject || '',
        recipient: target.email,
        mode: 'activation_link',
        resetPassword: false,
        expiresInHours: 24,
        ...(welcomeEmail.error ? { error: welcomeEmail.error } : {}),
      },
    });

    return {
      ...welcomeEmail,
      activationExpiresAt: welcomeEmail.delivered ? new Date(tokenObj.expiresAt).toISOString() : null,
    };
  }

  route('POST', '/api/users', { roles: ['super_admin', 'admin', 'hr'] }, async ({ user, body, ip, userAgent }) => {
    const allowed = [
      'name', 'title', 'email', 'access', 'password', 'department', 'departmentId', 'hireDate', 'permissions',
      'gender', 'nationality', 'preferredLanguage', 'positionId', 'managerId', 'directorId',
    ];
    rejectUnknownFields(body, allowed);
    const clean = pickAllowed(body, allowed);

    if (clean.password !== undefined && String(clean.password).trim() !== '') {
      throw new HttpError(400, 'При регистрации пароль вручную не задаётся — сотрудник создаёт пароль по ссылке активации из письма.', 'MANUAL_PASSWORD_DISABLED');
    }

    const desiredRole = oneOf(clean.access, ROLES, 'employee', 'Права');
    if (!canActorManageUser(user, null, desiredRole)) {
      throw new HttpError(403, `Ваша роль (${user.access}) не может создавать пользователей с ролью ${desiredRole}`);
    }
    let permInput;
    try {
      permInput = sanitizePermissionsInput(user, desiredRole, clean.permissions);
    } catch (e) {
      throw new HttpError(403, e.message);
    }

    const email = emailStr(clean.email);
    const gender = normalizeGender(clean.gender, 'unspecified');
    const nationality = normalizeNationality(clean.nationality, '');
    const preferredLanguage = normalizePreferredLanguage(clean.preferredLanguage, '');
    const emailLang = resolveWelcomeLanguage({ preferredLanguage, nationality });

    const hierarchy = validateHierarchyLinks(db, 0, clean.managerId, clean.directorId);
    const deptResolved = resolveDepartmentForUser(db, {
      departmentId: clean.departmentId,
      department: str(clean.department, 'Отдел', { max: 120 }),
    });
    const posResolved = resolvePositionForUser(db, {
      positionId: clean.positionId,
      title: str(clean.title, 'Должность'),
      department: deptResolved.department,
    });
    const finalDept = resolveDepartmentForUser(db, {
      departmentId: clean.departmentId !== undefined ? deptResolved.departmentId : undefined,
      department: posResolved.department,
    });

    const u = {
      name: str(clean.name, 'Имя', { required: true }),
      title: str(posResolved.title, 'Должность'),
      email,
      access: desiredRole,
      departmentId: finalDept.departmentId,
      department: str(finalDept.department, 'Отдел', { max: 120 }),
      positionId: posResolved.positionId,
      managerId: hierarchy.managerId || deptResolved.headUserId || null,
      directorId: hierarchy.directorId || deptResolved.headUserId || null,
      hireDate: dateStr(clean.hireDate, 'Дата найма'),
      permissionsJson: permInput.provided ? permInput.json : null,
      gender,
      nationality,
      preferredLanguage,
    };
    if (db.get("SELECT id FROM users WHERE email = ? AND deleted_at IS NULL", u.email)) {
      throw new HttpError(409, 'Сотрудник с таким email уже есть');
    }
    const pendingSentinel = `!pending:${randomToken(24)}`;

    const nowSql = utcNowSql();
    const newId = db.tx(() => {
      let r;
      try {
        r = db.run(
          `INSERT INTO users (
             name, title, position_id, department_id, department, manager_id, director_id, email, password_hash, access, permissions_json, must_change_password,
             gender, nationality, preferred_language, invite_status, invite_lang, invite_error,
             account_status, activated_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 'pending', ?, '', 'pending_activation', NULL, ?, ?)`,
          u.name, u.title, u.positionId, u.departmentId, u.department, u.managerId, u.directorId,
          u.email, pendingSentinel, u.access, u.permissionsJson,
          u.gender, u.nationality, u.preferredLanguage, emailLang, nowSql, nowSql
        );
      } catch (err) {
        if (!isMissingSchemaError(err)) throw err;
        try {
          r = db.run(
            `INSERT INTO users (
               name, title, position_id, department, manager_id, director_id, email, password_hash, access, permissions_json, must_change_password,
               gender, nationality, preferred_language, invite_status, invite_lang, invite_error,
               account_status, activated_at, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 'pending', ?, '', 'pending_activation', NULL, ?, ?)`,
            u.name, u.title, u.positionId, u.department, u.managerId, u.directorId,
            u.email, pendingSentinel, u.access, u.permissionsJson,
            u.gender, u.nationality, u.preferredLanguage, emailLang, nowSql, nowSql
          );
        } catch (err2) {
          if (!isMissingSchemaError(err2)) throw err2;
          r = db.run(
            `INSERT INTO users (
               name, title, email, password_hash, access, permissions_json, must_change_password,
               gender, nationality, preferred_language, invite_status, invite_lang, invite_error,
               account_status, activated_at, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 'pending', ?, '', 'pending_activation', NULL, ?, ?)`,
            u.name, u.title, u.email, pendingSentinel, u.access, u.permissionsJson,
            u.gender, u.nationality, u.preferredLanguage, emailLang, nowSql, nowSql
          );
        }
      }
      const insertedId = Number(r.lastInsertRowid);
      db.run(
        `INSERT INTO employee_profiles (user_id, department, hire_date, employment_status, updated_by, updated_at)
         VALUES (?, ?, ?, 'active', ?, ?)`,
        insertedId, u.department, u.hireDate, user.id, nowSql
      );
      return insertedId;
    });

    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'user.create',
      targetType: 'user',
      targetId: newId,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: {
        role: u.access,
        hasCustomPermissions: Boolean(u.permissionsJson),
        positionId: u.positionId,
        department: u.department,
        managerId: u.managerId,
        directorId: u.directorId,
        gender: u.gender,
        nationality: u.nationality,
        inviteLang: emailLang,
        accountStatus: 'pending_activation',
      },
    });

    const welcomeEmail = await dispatchActivationInvitation({
      actorUser: user,
      target: { id: newId, email: u.email, nationality: u.nationality, invite_status: 'pending' },
      emailLang,
      auditAction: 'user.welcome_email',
      ip,
      userAgent,
    });

    let createdRow;
    try {
      createdRow = db.get(
        `SELECT u.id, u.name, u.title, u.email, u.access, u.active, u.mfa_enabled AS mfaEnabled, u.permissions_json AS permissionsJson,
                u.gender, u.nationality, u.preferred_language AS preferredLanguage,
                u.invite_status AS inviteStatus, u.invite_lang AS inviteLang, u.invite_sent_at AS inviteSentAt,
                u.invite_error AS inviteError, u.must_change_password AS mustChangePassword,
                COALESCE(u.account_status, 'active') AS accountStatus, u.activated_at AS activatedAt,
                u.position_id AS positionId, COALESCE(jp.name, '') AS positionName,
                u.department_id AS departmentId, COALESCE(NULLIF(d.name, ''), u.department, '') AS department, u.manager_id AS managerId, u.director_id AS directorId
         FROM users u LEFT JOIN job_positions jp ON jp.id = u.position_id LEFT JOIN departments d ON d.id = u.department_id WHERE u.id = ?`,
        newId
      );
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
      createdRow = db.get(
        `SELECT id, name, title, email, access, active, mfa_enabled AS mfaEnabled, permissions_json AS permissionsJson,
                gender, nationality, preferred_language AS preferredLanguage,
                invite_status AS inviteStatus, invite_lang AS inviteLang, invite_sent_at AS inviteSentAt,
                invite_error AS inviteError, must_change_password AS mustChangePassword,
                COALESCE(account_status, 'active') AS accountStatus, activated_at AS activatedAt
         FROM users WHERE id = ?`,
        newId
      );
    }
    return formatAdminUserRow(createdRow, { avatarVersion: 0, welcomeEmail });
  });

  route('POST', '/api/users/:id/resend-invite', { roles: ['super_admin', 'admin', 'hr'] }, async ({ user, params, body, ip, userAgent }) => {
    const uid = Number(params.id);
    if (!Number.isInteger(uid) || uid <= 0) throw new HttpError(400, 'Некорректный ID');
    rejectUnknownFields(body || {}, ['language']);
    const clean = pickAllowed(body || {}, ['language']);
    const target = db.get(
      `SELECT id, name, email, access, active, must_change_password, nationality, preferred_language,
              invite_status, invite_lang, deleted_at, COALESCE(account_status, 'active') AS account_status
       FROM users WHERE id = ?`,
      uid
    );
    if (!target) throw new HttpError(404, 'Сотрудник не найден');
    if (isDeletedUser(target)) throw new HttpError(409, 'Удалённую учётную запись нельзя изменить или повторно активировать', 'USER_DELETED');
    const canResendPendingPeerSa = user.access === 'super_admin' && target.access === 'super_admin'
      && target.account_status === 'pending_activation' && target.id !== user.id;
    if (!canResendPendingPeerSa && !canActorManageSecurity(user, target)) throw deny(user, 'user.resend_invite_denied', target, ip, userAgent);
    if (!target.active) throw new HttpError(400, 'Учётная запись отключена');
    if (target.account_status !== 'pending_activation') {
      throw new HttpError(400, 'Сотрудник уже активировал учётную запись. Повторная отправка приглашения недоступна для активных аккаунтов.', 'ACCOUNT_ALREADY_ACTIVATED');
    }
    const langOverride = clean.language !== undefined ? normalizePreferredLanguage(clean.language, '') : '';
    const emailLang = resolveWelcomeLanguage({
      preferredLanguage: langOverride || target.invite_lang || target.preferred_language || '',
      nationality: target.nationality || '',
    });

    const welcomeEmail = await dispatchActivationInvitation({
      actorUser: user,
      target,
      emailLang,
      auditAction: 'user.invite_resent',
      ip,
      userAgent,
    });
    if (welcomeEmail.status === 'not_configured') {
      throw new HttpError(503, 'Отправка писем не настроена (SMTP). Настройте SMTP_* в shared/.env.', 'SMTP_NOT_CONFIGURED');
    }
    if (!welcomeEmail.delivered) {
      throw new HttpError(502, `Не удалось отправить приглашение: ${welcomeEmail.error || 'SMTP error'}`, 'SMTP_DELIVERY_FAILED');
    }
    return {
      ok: true,
      delivered: true,
      status: welcomeEmail.status,
      lang: welcomeEmail.language,
      displayLanguage: welcomeEmail.displayLanguage,
      sentAt: welcomeEmail.sentAt,
      subject: welcomeEmail.subject,
      accountStatus: 'pending_activation',
      activationExpiresAt: welcomeEmail.activationExpiresAt,
    };
  });

  function formatWelcomeHistoryEntry(row, target) {
    let details = {};
    try { details = row.detailsJson ? JSON.parse(row.detailsJson) : {}; } catch { details = {}; }
    const lang = resolveWelcomeLanguage({
      preferredLanguage: details.lang || target.invite_lang || target.preferred_language || '',
      nationality: target.nationality || '',
    });
    const mode = details.mode === 'activation_link'
      ? 'activation_link'
      : (details.mode === 'access_info' ? 'access_info' : 'temp_password');
    const canonicalStatus = normalizeInviteStatus(details.deliveryStatus || (row.status === 'success' ? 'sent' : 'failed'));
    const recipient = String(details.recipient || target.email || '');
    const email = renderWelcomeEmail({
      language: lang,
      nationality: target.nationality || '',
      employeeEmail: recipient,
      mode: mode === 'activation_link'
        ? 'activation_sent'
        : (mode === 'access_info' ? 'access_info' : 'masked'),
      hasActivePassword: String(target.account_status || 'active') === 'active',
    });
    return {
      id: row.id,
      action: row.action,
      ts: row.ts,
      status: canonicalStatus,
      rawStatus: String(details.deliveryStatus || row.status || ''),
      language: email.language,
      displayLanguage: email.displayLanguage,
      recipient,
      subject: String(details.subject || email.subject),
      mode,
      resetPassword: false,
      error: String(details.error || ''),
      actorName: String(row.actorName || ''),
      email,
    };
  }

  route('GET', '/api/users/:id/welcome-email', { roles: ['super_admin', 'admin', 'hr'] }, ({ user, params, ip, userAgent }) => {
    const uid = Number(params.id);
    if (!Number.isInteger(uid) || uid <= 0) throw new HttpError(400, 'Некорректный ID');
    const target = db.get(
      `SELECT id, name, email, access, active, must_change_password, nationality, preferred_language,
              invite_status, invite_lang, invite_sent_at, invite_error,
              COALESCE(account_status, 'active') AS account_status, activated_at AS activatedAt, created_at
       FROM users WHERE id = ?`,
      uid
    );
    if (!target) throw new HttpError(404, 'Сотрудник не найден');
    if (!canActorManageSecurity(user, target)) throw deny(user, 'user.welcome_email_denied', target, ip, userAgent);

    const logRows = db.all(
      `SELECT a.id, a.ts, a.action, a.status, a.details_json AS detailsJson, u.name AS actorName
       FROM audit_logs a
       LEFT JOIN users u ON u.id = a.actor_user_id
       WHERE a.target_type = 'user'
         AND a.target_id = ?
         AND a.action IN ('user.welcome_email', 'user.invite_resent', 'user.invite_email_sent')
       ORDER BY a.id DESC
       LIMIT 50`,
      String(uid)
    );

    const history = logRows.map(r => formatWelcomeHistoryEntry(r, target));
    let lastEmail = history[0] || null;
    if (!lastEmail && (target.invite_sent_at || ['sent', 'failed', 'pending'].includes(String(target.invite_status || '')))) {
      const lang = resolveWelcomeLanguage({
        preferredLanguage: target.invite_lang || target.preferred_language || '',
        nationality: target.nationality || '',
      });
      const isPending = target.account_status === 'pending_activation';
      const reconstructed = renderWelcomeEmail({
        language: lang,
        nationality: target.nationality || '',
        employeeEmail: target.email,
        mode: isPending ? 'activation_sent' : 'masked',
        hasActivePassword: !isPending,
      });
      lastEmail = {
        id: 0,
        action: 'user.welcome_email',
        ts: target.invite_sent_at || target.created_at || '',
        status: normalizeInviteStatus(target.invite_status),
        rawStatus: target.invite_status || '',
        language: reconstructed.language,
        displayLanguage: reconstructed.displayLanguage,
        recipient: target.email,
        subject: reconstructed.subject,
        mode: isPending ? 'activation_link' : 'temp_password',
        resetPassword: false,
        error: target.invite_error || '',
        actorName: '',
        email: reconstructed,
      };
    }

    const defaultLang = resolveWelcomeLanguage({
      preferredLanguage: target.preferred_language || '',
      nationality: target.nationality || '',
    });

    return {
      user: {
        id: target.id,
        name: target.name,
        email: target.email,
        access: target.access,
        active: Boolean(target.active),
        accountStatus: target.account_status || 'active',
        activatedAt: target.activatedAt || null,
        canResendInvitation: Boolean(target.active) && target.account_status === 'pending_activation',
        nationality: target.nationality || '',
        preferredLanguage: target.preferred_language || '',
        mustChangePassword: Boolean(target.must_change_password),
        inviteStatus: normalizeInviteStatus(target.invite_status),
        rawInviteStatus: target.invite_status || '',
        inviteLang: target.invite_lang || '',
        inviteDisplayLang: toDisplayEmailLanguageCode(target.invite_lang || defaultLang),
        inviteSentAt: target.invite_sent_at || null,
        inviteError: target.invite_error || '',
      },
      defaultLanguage: defaultLang,
      defaultDisplayLanguage: toDisplayEmailLanguageCode(defaultLang),
      smtpConfigured: isMailConfigured(cfg),
      history,
      lastEmail,
    };
  });

  route('POST', '/api/users/:id/welcome-email/preview', { roles: ['super_admin', 'admin', 'hr'] }, ({ user, params, body, ip, userAgent }) => {
    const uid = Number(params.id);
    if (!Number.isInteger(uid) || uid <= 0) throw new HttpError(400, 'Некорректный ID');
    rejectUnknownFields(body || {}, ['language', 'resetPassword']);
    const clean = pickAllowed(body || {}, ['language', 'resetPassword']);
    const target = db.get(
      "SELECT id, name, email, access, active, must_change_password, nationality, preferred_language, COALESCE(account_status, 'active') AS account_status FROM users WHERE id = ?",
      uid
    );
    if (!target) throw new HttpError(404, 'Сотрудник не найден');
    if (!canActorManageSecurity(user, target)) throw deny(user, 'user.welcome_email_denied', target, ip, userAgent);

    const langOverride = clean.language !== undefined ? normalizePreferredLanguage(clean.language, '') : '';
    const lang = resolveWelcomeLanguage({
      preferredLanguage: langOverride || target.preferred_language || '',
      nationality: target.nationality || '',
    });
    const isPending = target.account_status === 'pending_activation';
    const email = renderWelcomeEmail({
      language: lang,
      nationality: target.nationality || '',
      employeeEmail: target.email,
      mode: isPending ? 'activation_preview' : 'access_info',
      hasActivePassword: !isPending,
      platformUrl: cfg?.appOrigin || 'https://bebest.am',
    });
    return {
      recipient: target.email,
      language: email.language,
      displayLanguage: email.displayLanguage,
      resetPassword: false,
      accountStatus: target.account_status || 'active',
      canSend: Boolean(target.active) && isPending,
      mustChangePassword: Boolean(target.must_change_password),
      email,
    };
  });

  route('POST', '/api/users/:id/welcome-email/send', { roles: ['super_admin', 'admin', 'hr'] }, async ({ user, params, body, ip, userAgent }) => {
    const uid = Number(params.id);
    if (!Number.isInteger(uid) || uid <= 0) throw new HttpError(400, 'Некорректный ID');
    rejectUnknownFields(body || {}, ['language', 'resetPassword']);
    const clean = pickAllowed(body || {}, ['language', 'resetPassword']);
    const target = db.get(
      `SELECT id, name, email, access, active, must_change_password, nationality, preferred_language,
              invite_status, invite_lang, deleted_at, COALESCE(account_status, 'active') AS account_status
       FROM users WHERE id = ?`,
      uid
    );
    if (!target) throw new HttpError(404, 'Сотрудник не найден');
    if (isDeletedUser(target)) throw new HttpError(409, 'Удалённую учётную запись нельзя изменить или повторно активировать', 'USER_DELETED');
    const canResendPendingPeerSa = user.access === 'super_admin' && target.access === 'super_admin'
      && target.account_status === 'pending_activation' && target.id !== user.id;
    if (!canResendPendingPeerSa && !canActorManageSecurity(user, target)) throw deny(user, 'user.resend_invite_denied', target, ip, userAgent);
    if (!target.active) throw new HttpError(400, 'Учётная запись отключена');
    if (target.account_status !== 'pending_activation') {
      throw new HttpError(400, 'Сотрудник уже активировал учётную запись. Повторная отправка приглашения недоступна для активных аккаунтов.', 'ACCOUNT_ALREADY_ACTIVATED');
    }

    const langOverride = clean.language !== undefined ? normalizePreferredLanguage(clean.language, '') : '';
    const emailLang = resolveWelcomeLanguage({
      preferredLanguage: langOverride || target.invite_lang || target.preferred_language || '',
      nationality: target.nationality || '',
    });

    const welcomeEmail = await dispatchActivationInvitation({
      actorUser: user,
      target,
      emailLang,
      auditAction: 'user.invite_email_sent',
      ip,
      userAgent,
    });
    if (welcomeEmail.status === 'not_configured') {
      throw new HttpError(503, 'Отправка писем не настроена (SMTP). Настройте SMTP_* в shared/.env.', 'SMTP_NOT_CONFIGURED');
    }
    if (!welcomeEmail.delivered) {
      throw new HttpError(502, `Не удалось отправить приглашение: ${welcomeEmail.error || 'SMTP error'}`, 'SMTP_DELIVERY_FAILED');
    }
    return {
      ok: true,
      delivered: true,
      status: 'sent',
      lang: welcomeEmail.language,
      displayLanguage: welcomeEmail.displayLanguage,
      sentAt: welcomeEmail.sentAt,
      subject: welcomeEmail.subject,
      resetPassword: false,
      accountStatus: 'pending_activation',
      activationExpiresAt: welcomeEmail.activationExpiresAt,
    };
  });

  route('PUT', '/api/users/:id', { roles: ['super_admin', 'admin', 'hr'] }, async ({ user, params, body, ip, userAgent }) => {
    const uid = Number(params.id);
    if (!Number.isInteger(uid) || uid <= 0) throw new HttpError(400, 'Некорректный ID');
    let cur;
    try {
      cur = db.get(
        `SELECT id, name, title, position_id, department_id, COALESCE(department, '') AS department, manager_id, director_id,
                email, access, active, permissions_json, gender, nationality, preferred_language, deleted_at,
                COALESCE(account_status, 'active') AS account_status
         FROM users WHERE id = ?`,
        uid
      );
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
      try {
        cur = db.get(
          `SELECT id, name, title, position_id, COALESCE(department, '') AS department, manager_id, director_id,
                  email, access, active, permissions_json, gender, nationality, preferred_language, deleted_at,
                  COALESCE(account_status, 'active') AS account_status
           FROM users WHERE id = ?`,
          uid
        );
      } catch (err2) {
        if (!isMissingSchemaError(err2)) throw err2;
        cur = db.get(
          "SELECT id, name, title, email, access, active, permissions_json, gender, nationality, preferred_language, deleted_at, COALESCE(account_status, 'active') AS account_status FROM users WHERE id = ?",
          uid
        );
      }
    }
    if (!cur) throw new HttpError(404, 'Сотрудник не найден');
    if (isDeletedUser(cur)) {
      db.appendAuditLog({
        actorUserId: user.id,
        actorRole: user.access,
        action: 'user.reactivation_blocked',
        targetType: 'user',
        targetId: uid,
        status: 'denied',
        ipAddress: ip,
        userAgent,
        details: { reason: 'user_deleted' },
      });
      throw new HttpError(409, 'Удалённую учётную запись нельзя изменить или повторно активировать', 'USER_DELETED');
    }

    const allowed = [
      'name', 'title', 'email', 'access', 'active', 'password', 'permissions',
      'gender', 'nationality', 'preferredLanguage', 'positionId', 'departmentId', 'department', 'managerId', 'directorId',
    ];
    rejectUnknownFields(body, allowed);
    const clean = pickAllowed(body, allowed);

    const nextRole = clean.access !== undefined ? oneOf(clean.access, ROLES, cur.access, 'Права') : cur.access;
    if (!canActorManageUser(user, cur, nextRole)) {
      db.appendAuditLog({
        actorUserId: user.id,
        actorRole: user.access,
        action: 'user.update_denied',
        targetType: 'user',
        targetId: uid,
        status: 'denied',
        ipAddress: ip,
        userAgent,
        details: { targetRole: cur.access, desiredRole: nextRole },
      });
      throw new HttpError(403, 'Недостаточно прав для изменения этой учётной записи или назначения этой роли');
    }

    let nextPermsJson = cur.permissions_json ?? null;
    if (clean.permissions !== undefined) {
      let permRes;
      try {
        permRes = sanitizePermissionsInput(user, nextRole, clean.permissions);
      } catch (e) {
        throw new HttpError(403, e.message);
      }
      nextPermsJson = permRes.json;
    } else if (nextRole !== cur.access) {
      // Clear previous role's custom permissions cleanly when changing roles without explicit override
      nextPermsJson = null;
    }

    const nextEmail = clean.email !== undefined ? emailStr(clean.email) : cur.email;
    const nextActive = clean.active !== undefined ? (Number(clean.active) ? 1 : 0) : cur.active;

    const emailChanged = nextEmail !== String(cur.email).toLowerCase();
    if (clean.password && uid === user.id) {
      throw new HttpError(400, 'Свой пароль меняйте через «Сменить пароль» (нужен текущий пароль)');
    }
    const selfEmailBySuperAdmin = uid === user.id && user.access === 'super_admin' && !clean.password;
    if ((emailChanged || clean.password) && !selfEmailBySuperAdmin && !canActorManageSecurity(user, cur)) {
      db.appendAuditLog({
        actorUserId: user.id,
        actorRole: user.access,
        action: 'user.credentials_change_denied',
        targetType: 'user',
        targetId: uid,
        status: 'denied',
        ipAddress: ip,
        userAgent,
        details: { targetRole: cur.access, emailChanged, passwordChange: Boolean(clean.password) },
      });
      throw new HttpError(403, 'Недостаточно прав для смены email или пароля этой учётной записи');
    }
    const nextMgrRaw = clean.managerId !== undefined ? clean.managerId : (cur.manager_id ?? null);
    const nextDirRaw = clean.directorId !== undefined ? clean.directorId : (cur.director_id ?? null);
    const hierarchy = validateHierarchyLinks(db, uid, nextMgrRaw, nextDirRaw);
    const nextPosIdInput = clean.positionId !== undefined ? clean.positionId : (cur.position_id ?? null);
    const positionChanged = clean.positionId !== undefined && Number(clean.positionId || 0) !== Number(cur.position_id || 0);
    const rawTitleInput = clean.title !== undefined
      ? (positionChanged && clean.title === cur.title ? '' : str(clean.title, 'Должность'))
      : (positionChanged ? '' : cur.title);
    const rawDeptInput = clean.department !== undefined ? str(clean.department, 'Отдел', { max: 120 }) : (cur.department || '');
    const deptResolved = resolveDepartmentForUser(db, {
      departmentId: clean.departmentId,
      currentDepartmentId: cur.department_id ?? null,
      department: rawDeptInput,
    });
    const posResolved = resolvePositionForUser(db, {
      positionId: nextPosIdInput,
      currentPositionId: cur.position_id ?? null,
      title: rawTitleInput,
      department: deptResolved.department,
    });
    const finalDept = resolveDepartmentForUser(db, {
      departmentId: clean.departmentId !== undefined ? deptResolved.departmentId : (cur.department_id ?? deptResolved.departmentId),
      currentDepartmentId: cur.department_id ?? null,
      department: posResolved.department,
    });
    const u = {
      name: clean.name !== undefined ? str(clean.name, 'Имя', { required: true }) : cur.name,
      title: str(posResolved.title, 'Должность'),
      departmentId: finalDept.departmentId,
      department: str(finalDept.department, 'Отдел', { max: 120 }),
      positionId: posResolved.positionId,
      managerId: hierarchy.managerId,
      directorId: hierarchy.directorId,
      email: nextEmail,
      access: nextRole,
      active: nextActive,
      permissionsJson: nextPermsJson,
      gender: clean.gender !== undefined ? normalizeGender(clean.gender, cur.gender || 'unspecified') : (cur.gender || 'unspecified'),
      nationality: clean.nationality !== undefined ? normalizeNationality(clean.nationality, cur.nationality || '') : (cur.nationality || ''),
      preferredLanguage: clean.preferredLanguage !== undefined ? normalizePreferredLanguage(clean.preferredLanguage, cur.preferred_language || '') : (cur.preferred_language || ''),
    };

    if (db.get('SELECT id FROM users WHERE email = ? AND id <> ?', u.email, uid)) {
      throw new HttpError(409, 'Сотрудник с таким email уже есть');
    }

    const losesSuperAdmin = cur.access === 'super_admin' && cur.active === 1 && (u.access !== 'super_admin' || !u.active);
    if (losesSuperAdmin && uid === user.id) {
      throw new HttpError(400, 'Нельзя снять права Super Admin или отключить самого себя');
    }
    if (losesSuperAdmin && !activeSuperAdmins(uid)) {
      throw new HttpError(400, 'В системе должен остаться хотя бы один активный Super Admin');
    }
    if (uid === user.id && !u.active) {
      throw new HttpError(400, 'Нельзя отключить самого себя');
    }

    const nextPwHash = clean.password ? await hashPassword(validatePassword(clean.password, 'Пароль', { emailHint: u.email })) : null;
    const nowSql = utcNowSql();

    db.tx(() => {
      try {
        db.run(
          'UPDATE users SET name=?, title=?, position_id=?, department_id=?, department=?, manager_id=?, director_id=?, email=?, access=?, active=?, permissions_json=?, gender=?, nationality=?, preferred_language=?, updated_at=? WHERE id=?',
          u.name, u.title, u.positionId, u.departmentId, u.department, u.managerId, u.directorId, u.email, u.access, u.active, u.permissionsJson, u.gender, u.nationality, u.preferredLanguage, nowSql, uid
        );
        if (clean.department !== undefined || clean.departmentId !== undefined || positionChanged) {
          db.run('UPDATE employee_profiles SET department = ?, updated_at = ? WHERE user_id = ?', u.department, nowSql, uid);
        }
      } catch (err) {
        if (!isMissingSchemaError(err)) throw err;
        try {
          db.run(
            'UPDATE users SET name=?, title=?, position_id=?, department=?, manager_id=?, director_id=?, email=?, access=?, active=?, permissions_json=?, gender=?, nationality=?, preferred_language=?, updated_at=? WHERE id=?',
            u.name, u.title, u.positionId, u.department, u.managerId, u.directorId, u.email, u.access, u.active, u.permissionsJson, u.gender, u.nationality, u.preferredLanguage, nowSql, uid
          );
          if (clean.department !== undefined || positionChanged) {
            db.run('UPDATE employee_profiles SET department = ?, updated_at = ? WHERE user_id = ?', u.department, nowSql, uid);
          }
        } catch (err2) {
          if (!isMissingSchemaError(err2)) throw err2;
          db.run(
            'UPDATE users SET name=?, title=?, email=?, access=?, active=?, permissions_json=?, gender=?, nationality=?, preferred_language=?, updated_at=? WHERE id=?',
            u.name, u.title, u.email, u.access, u.active, u.permissionsJson, u.gender, u.nationality, u.preferredLanguage, nowSql, uid
          );
        }
      }
      if (nextPwHash) {
        db.run(
          'UPDATE users SET password_hash=?, must_change_password=1, password_changed_at=? WHERE id=?',
          nextPwHash, nowSql, uid
        );
        if (uid !== user.id) {
          db.run("UPDATE sessions SET revoked_at=?, revoked_reason='admin_password_reset' WHERE user_id=? AND revoked_at IS NULL", Date.now(), uid);
          revokeAllUserMcpConnections(db, uid, 'admin_password_reset', user.id, ip, userAgent);
        }
      }
      const permsChanged = (u.permissionsJson ?? null) !== (cur.permissions_json ?? null);
      if (!u.active || u.access !== cur.access || (emailChanged && uid !== user.id)) {
        db.run("UPDATE sessions SET revoked_at=?, revoked_reason='account_or_role_changed' WHERE user_id=? AND revoked_at IS NULL", Date.now(), uid);
      }
      if (!u.active || u.access !== cur.access || emailChanged || permsChanged) {
        revokeAllUserMcpConnections(db, uid, 'account_or_role_changed', user.id, ip, userAgent);
      }
      if (emailChanged) {
        const nowMs = Date.now();
        db.run('UPDATE password_resets SET used_at = ? WHERE user_id = ? AND used_at IS NULL', nowMs, uid);
        db.run('UPDATE account_activations SET revoked_at = ? WHERE user_id = ? AND used_at IS NULL AND revoked_at IS NULL', nowMs, uid);
      }
    });

    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'user.update',
      targetType: 'user',
      targetId: uid,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: {
        oldRole: cur.access,
        newRole: u.access,
        active: u.active,
        passwordReset: Boolean(nextPwHash),
        emailChanged,
        permissionsUpdated: clean.permissions !== undefined,
        positionId: u.positionId,
        department: u.department,
        managerId: u.managerId,
        directorId: u.directorId,
      },
    });

    let updRow;
    try {
      updRow = db.get(
        `SELECT u.id, u.name, u.title, u.email, u.access, u.active, u.mfa_enabled AS mfaEnabled, u.permissions_json AS permissionsJson,
                u.gender, u.nationality, u.preferred_language AS preferredLanguage,
                u.invite_status AS inviteStatus, u.invite_lang AS inviteLang, u.invite_sent_at AS inviteSentAt,
                u.invite_error AS inviteError, u.must_change_password AS mustChangePassword,
                COALESCE(u.account_status, 'active') AS accountStatus, u.activated_at AS activatedAt,
                u.position_id AS positionId, COALESCE(jp.name, '') AS positionName,
                u.department_id AS departmentId, COALESCE(NULLIF(d.name, ''), u.department, '') AS department, u.manager_id AS managerId, u.director_id AS directorId
         FROM users u LEFT JOIN job_positions jp ON jp.id = u.position_id LEFT JOIN departments d ON d.id = u.department_id WHERE u.id = ?`,
        uid
      );
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
      updRow = db.get(
        `SELECT id, name, title, email, access, active, mfa_enabled AS mfaEnabled, permissions_json AS permissionsJson,
                gender, nationality, preferred_language AS preferredLanguage,
                invite_status AS inviteStatus, invite_lang AS inviteLang, invite_sent_at AS inviteSentAt,
                invite_error AS inviteError, must_change_password AS mustChangePassword,
                COALESCE(account_status, 'active') AS accountStatus, activated_at AS activatedAt
         FROM users WHERE id = ?`,
        uid
      );
    }
    return formatAdminUserRow(updRow);
  });

  route('POST', '/api/users/:id/unlock', { roles: ['super_admin', 'admin', 'hr'] }, ({ user, params, ip, userAgent }) => {
    const uid = Number(params.id);
    if (!Number.isInteger(uid) || uid <= 0) throw new HttpError(400, 'Некорректный ID');
    const target = db.get("SELECT id, access, email, deleted_at, COALESCE(account_status, 'active') AS account_status FROM users WHERE id = ?", uid);
    if (!target) throw new HttpError(404, 'Сотрудник не найден');
    if (isDeletedUser(target)) throw new HttpError(409, 'Удалённую учётную запись нельзя изменить или разблокировать', 'USER_DELETED');
    if (!canActorManageSecurity(user, target)) throw deny(user, 'user.unlock_denied', target, ip, userAgent);
    clearLoginProtection(db, target.email);
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'user.unlock',
      targetType: 'user',
      targetId: uid,
      status: 'success',
      ipAddress: ip,
      userAgent,
    });
    return { ok: true };
  });

  route('POST', '/api/users/:id/revoke-sessions', { roles: ['super_admin', 'admin'] }, ({ user, params, ip, userAgent }) => {
    const uid = Number(params.id);
    if (!Number.isInteger(uid) || uid <= 0) throw new HttpError(400, 'Некорректный ID');
    const target = db.get("SELECT id, access, deleted_at, COALESCE(account_status, 'active') AS account_status FROM users WHERE id = ?", uid);
    if (!target) throw new HttpError(404, 'Сотрудник не найден');
    if (isDeletedUser(target)) throw new HttpError(409, 'Удалённая учётная запись уже не имеет активных сессий', 'USER_DELETED');
    if (!canActorRevokeSessions(user, target)) throw deny(user, 'user.revoke_sessions_denied', target, ip, userAgent);
    const r = db.run(
      "UPDATE sessions SET revoked_at = ?, revoked_reason = 'admin_revoked' WHERE user_id = ? AND revoked_at IS NULL",
      Date.now(), uid
    );
    revokeAllUserMcpConnections(db, uid, 'admin_revoked', user.id, ip, userAgent);
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'user.revoke_sessions',
      targetType: 'user',
      targetId: uid,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { count: r.changes },
    });
    return { ok: true, revokedCount: r.changes };
  });

  // The reset link is e-mailed to the employee only. The token is NEVER part of any API response.
  route('POST', '/api/users/:id/password-reset', { roles: ['super_admin', 'admin', 'hr'] }, async ({ user, params, ip, userAgent }) => {
    const uid = Number(params.id);
    if (!Number.isInteger(uid) || uid <= 0) throw new HttpError(400, 'Некорректный ID');
    const target = db.get("SELECT id, name, email, access, active, preferred_language, invite_lang, nationality, deleted_at, COALESCE(account_status, 'active') AS account_status FROM users WHERE id = ?", uid);
    if (!target) throw new HttpError(404, 'Сотрудник не найден');
    if (isDeletedUser(target)) throw new HttpError(409, 'Удалённую учётную запись нельзя изменить или сбросить пароль', 'USER_DELETED');
    if (!canActorManageSecurity(user, target)) throw deny(user, 'user.password_reset_denied', target, ip, userAgent);
    const res = await sendAdminPasswordReset(db, cfg, { target, actorUser: user, ip, userAgent });
    return { ok: true, delivered: res.delivered, expiresAt: res.expiresAt };
  });

  // Lost authenticator: an administrator of a strictly higher rank removes MFA; the user re-enrols at next login.
  route('POST', '/api/users/:id/mfa-reset', { roles: ['super_admin', 'admin'] }, ({ user, params, ip, userAgent }) => {
    const uid = Number(params.id);
    if (!Number.isInteger(uid) || uid <= 0) throw new HttpError(400, 'Некорректный ID');
    const target = db.get("SELECT id, access, deleted_at, COALESCE(account_status, 'active') AS account_status FROM users WHERE id = ?", uid);
    if (!target) throw new HttpError(404, 'Сотрудник не найден');
    if (isDeletedUser(target)) throw new HttpError(409, 'Удалённую учётную запись нельзя изменить', 'USER_DELETED');
    if (!canActorManageSecurity(user, target)) throw deny(user, 'user.mfa_reset_denied', target, ip, userAgent);
    resetUserMfa(db, user, uid, ip, userAgent);
    return { ok: true, mfaEnabled: false, reenrollmentRequired: needsMfaEnrollment(cfg, { access: target.access, mfa_enabled: 0 }) };
  });

  route('GET', '/api/users/:id/deletion-summary', { roles: ['super_admin'] }, ({ user, params }) => {
    return getEmployeeDeletionSummary(db, cfg, params.id, user);
  });

  route('DELETE', '/api/users/:id', { roles: ['super_admin'] }, ({ user, params, body, ip, userAgent }) => {
    rejectUnknownFields(body || {}, ['replacementUserId', 'confirm']);
    const clean = pickAllowed(body || {}, ['replacementUserId', 'confirm']);
    const res = softDeleteEmployee(db, cfg, {
      actorUser: user,
      targetId: params.id,
      replacementUserId: clean.replacementUserId ?? null,
      confirm: clean.confirm === true,
      ip,
      userAgent,
    });
    if (res.replacementUserId && (res.transferredTasks > 0 || res.transferredProjects > 0)) {
      const title = res.transferredTasks > 0 && res.transferredProjects > 0
        ? 'Вам переданы задачи и проекты'
        : (res.transferredTasks > 0 ? 'Вам переданы активные задачи' : 'Вам передано руководство проектами');
      const parts = [];
      if (res.transferredTasks > 0) parts.push(`задач: ${res.transferredTasks}`);
      if (res.transferredProjects > 0) parts.push(`проектов: ${res.transferredProjects}`);
      sendTaskNotifications({
        recipientIds: [res.replacementUserId],
        type: 'task_assigned',
        i18n: {
          key: 'user_handoff',
          params: {
            deletedUserName: res.deletedUserName,
            transferredTasks: res.transferredTasks,
            transferredProjects: res.transferredProjects,
          },
        },
        title,
        body: `После удаления сотрудника ${res.deletedUserName} вам переданы активные назначения (${parts.join(', ')}).`,
        taskId: res.firstTransferredTaskId || null,
        projectId: res.firstTransferredProjectId || null,
        url: res.firstTransferredTaskId
          ? `/#task/${res.firstTransferredTaskId}`
          : (res.firstTransferredProjectId ? `/#project/${res.firstTransferredProjectId}` : '/#board'),
        actorUserId: user.id,
      });
    }
    return res;
  });

  registerMonitoringAndIncidentRoutes(route, { db, workDb, cfg, notify: sendTaskNotifications });

  /* ==================== Employee Personal & HR Profiles (Encrypted PII in Workspace DB) ==================== */
  route('GET', '/api/employees', { roles: ['super_admin', 'admin', 'hr'] }, ({ user }) => {
    const rows = workDb.all(
      `SELECT u.id, u.name, u.title, u.email, u.access, u.active,
              u.gender, u.nationality, u.preferred_language,
              u.invite_status, u.invite_lang, u.invite_sent_at, u.invite_error, u.must_change_password,
              ep.department, ep.hire_date, ep.employment_status,
              ep.phone_enc, ep.address_enc, ep.national_id_enc, ep.emergency_contact_enc,
              ep.salary_enc, ep.hr_notes_enc, ep.updated_at
       FROM users u LEFT JOIN employee_profiles ep ON ep.user_id = u.id
       WHERE u.deleted_at IS NULL AND COALESCE(u.account_status, 'active') <> 'deleted'
       ORDER BY u.active DESC, u.name`
    );
    return rows.map(r => formatEmployeeProfile(r, r, user));
  });

  route('GET', '/api/employees/me', {}, ({ user }) => {
    const u = workDb.get(
      'SELECT id, name, title, email, access, active, gender, nationality, preferred_language, invite_status, invite_lang, invite_sent_at, invite_error, must_change_password FROM users WHERE id = ?',
      user.id
    );
    const ep = workDb.get('SELECT * FROM employee_profiles WHERE user_id = ?', user.id);
    return formatEmployeeProfile(u, ep, user);
  });

  route('PUT', '/api/employees/me', {}, ({ user, body, ip, userAgent }) => {
    const allowed = ['name', 'firstName', 'lastName', 'phone', 'address', 'emergencyContact', 'gender', 'nationality', 'preferredLanguage'];
    rejectUnknownFields(body, allowed);
    const clean = pickAllowed(body, allowed);
    const curUser = db.get('SELECT id, name, gender, nationality, preferred_language FROM users WHERE id = ?', user.id);
    if (!curUser) throw new HttpError(404, 'Пользователь не найден');

    let nextName = null;
    if (clean.firstName !== undefined || clean.lastName !== undefined) {
      const first = str(clean.firstName, 'Имя', { required: true, min: 1, max: 60 }).replace(/\s+/g, ' ').trim();
      const last = clean.lastName !== undefined
        ? str(clean.lastName, 'Фамилия', { required: false, max: 60 }).replace(/\s+/g, ' ').trim()
        : '';
      nextName = [first, last].filter(Boolean).join(' ');
      if (nextName.length > 120) {
        throw new HttpError(400, 'Поле «Имя и фамилия» длиннее 120 символов');
      }
    } else if (clean.name !== undefined) {
      nextName = str(clean.name, 'Имя и фамилия', { required: true, min: 1, max: 120 }).replace(/\s+/g, ' ').trim();
    }

    const nextGender = clean.gender !== undefined ? normalizeGender(clean.gender, curUser.gender || 'unspecified') : (curUser.gender || 'unspecified');
    const nextNationality = clean.nationality !== undefined ? normalizeNationality(clean.nationality, curUser.nationality || '') : (curUser.nationality || '');
    const nextPrefLang = clean.preferredLanguage !== undefined ? normalizePreferredLanguage(clean.preferredLanguage, curUser.preferred_language || '') : (curUser.preferred_language || '');

    const key = piiSubkey(cfg);
    const aad = `emp:${user.id}`;
    const cur = workDb.get('SELECT * FROM employee_profiles WHERE user_id = ?', user.id);
    const hasContactPatch = clean.phone !== undefined || clean.address !== undefined || clean.emergencyContact !== undefined;

    const phoneEnc = resolveEncryptedProfileField(clean.phone, { max: 60, label: 'Телефон', existingEnc: cur?.phone_enc, key, aad });
    const addressEnc = resolveEncryptedProfileField(clean.address, { max: 300, label: 'Адрес', existingEnc: cur?.address_enc, key, aad });
    const emergencyEnc = resolveEncryptedProfileField(clean.emergencyContact, { max: 200, label: 'Экстренный контакт', existingEnc: cur?.emergency_contact_enc, key, aad });

    const nameChanged = Boolean(nextName && nextName !== curUser.name);
    const profileAttrChanged = nextGender !== (curUser.gender || 'unspecified')
      || nextNationality !== (curUser.nationality || '')
      || nextPrefLang !== (curUser.preferred_language || '');
    if (nameChanged || profileAttrChanged) {
      db.run(
        'UPDATE users SET name = ?, gender = ?, nationality = ?, preferred_language = ?, updated_at = ? WHERE id = ?',
        nextName || curUser.name, nextGender, nextNationality, nextPrefLang, utcNowSql(), user.id
      );
      if (nextName) user.name = nextName;
    }

    if (hasContactPatch || !cur) {
      workDb.run(
        `INSERT INTO employee_profiles (user_id, phone_enc, address_enc, emergency_contact_enc, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?, datetime('now'))
         ON CONFLICT(user_id) DO UPDATE SET
           phone_enc=excluded.phone_enc,
           address_enc=excluded.address_enc,
           emergency_contact_enc=excluded.emergency_contact_enc,
           updated_by=excluded.updated_by,
           updated_at=datetime('now')`,
        user.id,
        phoneEnc,
        addressEnc,
        emergencyEnc,
        user.id
      );
    }

    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'employee.self_update',
      targetType: 'employee',
      targetId: user.id,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { nameChanged, profileAttrChanged, contactUpdated: hasContactPatch },
    });
    const u = workDb.get(
      'SELECT id, name, title, email, access, active, gender, nationality, preferred_language, invite_status, invite_lang, invite_sent_at, invite_error, must_change_password FROM users WHERE id = ?',
      user.id
    );
    const ep = workDb.get('SELECT * FROM employee_profiles WHERE user_id = ?', user.id);
    return formatEmployeeProfile(u, ep, user);
  });

  route('GET', '/api/employees/:id', {}, ({ user, params, ip, userAgent }) => {
    const uid = Number(params.id);
    if (!Number.isInteger(uid) || uid <= 0) throw new HttpError(400, 'Некорректный ID сотрудника');
    if (!canViewEmployeeProfile(user, uid)) {
      db.appendAuditLog({
        actorUserId: user.id,
        actorRole: user.access,
        action: 'employee.pii_read_idor_denied',
        targetType: 'employee',
        targetId: uid,
        status: 'denied',
        ipAddress: ip,
        userAgent,
      });
      throw new HttpError(403, 'Запрещён доступ к личным данным другого сотрудника');
    }
    const u = workDb.get(
      "SELECT id, name, title, email, original_email, access, active, gender, nationality, preferred_language, invite_status, invite_lang, invite_sent_at, invite_error, must_change_password, deleted_at, deleted_by, COALESCE(account_status, 'active') AS account_status FROM users WHERE id = ?",
      uid
    );
    if (!u) throw new HttpError(404, 'Сотрудник не найден');
    const ep = workDb.get('SELECT * FROM employee_profiles WHERE user_id = ?', uid);
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'employee.pii_read',
      targetType: 'employee',
      targetId: uid,
      status: 'success',
      ipAddress: ip,
      userAgent,
    });
    return {
      ...formatEmployeeProfile({ ...u, email: displayUserEmail(u) }, ep, user),
      accountStatus: u.account_status || 'active',
      deletedAt: u.deleted_at || null,
      deletedBy: u.deleted_by || null,
    };
  });

  route('PUT', '/api/employees/:id', { roles: ['super_admin', 'hr'] }, ({ user, params, body, ip, userAgent }) => {
    const uid = Number(params.id);
    if (!Number.isInteger(uid) || uid <= 0) throw new HttpError(400, 'Некорректный ID сотрудника');
    const u = workDb.get("SELECT id, name, title, email, access, active, deleted_at, COALESCE(account_status, 'active') AS account_status FROM users WHERE id = ?", uid);
    if (!u) throw new HttpError(404, 'Сотрудник не найден');
    if (isDeletedUser(u)) throw new HttpError(409, 'Удалённую учётную запись нельзя изменить', 'USER_DELETED');
    if (!canEditEmployeeHrFields(user)) throw new HttpError(403, 'Только HR или Super Admin могут менять HR-профиль');
    if (u.access === 'super_admin' && user.access !== 'super_admin') {
      throw new HttpError(403, 'HR не может редактировать профиль Super Admin');
    }
    if (uid === user.id && user.access !== 'super_admin') {
      // Separation of duties: nobody edits their own salary / HR notes. Personal contacts: PUT /api/employees/me.
      throw new HttpError(403, 'Свой HR-профиль (оклад, HR-заметки, статус) изменяет другой сотрудник HR или Super Admin');
    }

    const allowed = ['department', 'hireDate', 'employmentStatus', 'phone', 'address', 'nationalId', 'emergencyContact', 'salary', 'hrNotes'];
    rejectUnknownFields(body, allowed);
    const clean = pickAllowed(body, allowed);

    const cur = workDb.get('SELECT * FROM employee_profiles WHERE user_id = ?', uid);
    const key = piiSubkey(cfg);
    const aad = `emp:${uid}`;
    const encOr = (incoming, max, label, encVal) =>
      resolveEncryptedProfileField(incoming, { max, label, existingEnc: encVal, key, aad });

    const next = {
      department: clean.department !== undefined ? str(clean.department, 'Отдел', { max: 120 }) : (cur?.department || ''),
      hireDate: clean.hireDate !== undefined ? dateStr(clean.hireDate, 'Дата найма') : (cur?.hire_date || null),
      employmentStatus: clean.employmentStatus !== undefined
        ? oneOf(clean.employmentStatus, EMP_STATUS, 'active', 'Статус занятости')
        : (cur?.employment_status || 'active'),
      phoneEnc: encOr(clean.phone, 60, 'Телефон', cur?.phone_enc),
      addressEnc: encOr(clean.address, 300, 'Адрес', cur?.address_enc),
      nationalIdEnc: encOr(clean.nationalId, 80, 'Паспорт / ID', cur?.national_id_enc),
      emergencyContactEnc: encOr(clean.emergencyContact, 200, 'Экстренный контакт', cur?.emergency_contact_enc),
      salaryEnc: encOr(clean.salary, 80, 'Оклад', cur?.salary_enc),
      hrNotesEnc: encOr(clean.hrNotes, 2000, 'HR-заметки', cur?.hr_notes_enc),
    };

    workDb.run(
      `INSERT INTO employee_profiles (
         user_id, department, hire_date, employment_status,
         phone_enc, address_enc, national_id_enc, emergency_contact_enc, salary_enc, hr_notes_enc,
         updated_by, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(user_id) DO UPDATE SET
         department=excluded.department,
         hire_date=excluded.hire_date,
         employment_status=excluded.employment_status,
         phone_enc=excluded.phone_enc,
         address_enc=excluded.address_enc,
         national_id_enc=excluded.national_id_enc,
         emergency_contact_enc=excluded.emergency_contact_enc,
         salary_enc=excluded.salary_enc,
         hr_notes_enc=excluded.hr_notes_enc,
         updated_by=excluded.updated_by,
         updated_at=datetime('now')`,
      uid,
      next.department,
      next.hireDate,
      next.employmentStatus,
      next.phoneEnc,
      next.addressEnc,
      next.nationalIdEnc,
      next.emergencyContactEnc,
      next.salaryEnc,
      next.hrNotesEnc,
      user.id
    );
    try {
      workDb.run('UPDATE users SET department = ?, updated_at = ? WHERE id = ?', next.department, utcNowSql(), uid);
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
    }

    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'employee.hr_profile_updated',
      targetType: 'employee',
      targetId: uid,
      status: 'success',
      ipAddress: ip,
      userAgent,
    });
    const ep = workDb.get('SELECT * FROM employee_profiles WHERE user_id = ?', uid);
    return formatEmployeeProfile(u, ep, user);
  });

  /* ==================== Secure Documents (Upload & Download) ==================== */
  route('GET', '/api/documents', {}, ({ user, url }) => {
    const scope = url.searchParams.get('scope');
    const ownerUserId = url.searchParams.get('ownerUserId') ? Number(url.searchParams.get('ownerUserId')) : null;
    const projectId = url.searchParams.get('projectId') ? Number(url.searchParams.get('projectId')) : null;
    const taskId = url.searchParams.get('taskId') ? Number(url.searchParams.get('taskId')) : null;

    const where = [];
    const args = [];
    if (scope) { where.push('d.scope = ?'); args.push(String(scope)); }
    if (ownerUserId) { where.push('d.owner_user_id = ?'); args.push(ownerUserId); }
    if (projectId) { where.push('d.project_id = ?'); args.push(projectId); }
    if (taskId) { where.push('d.task_id = ?'); args.push(taskId); }
    for (const v of [ownerUserId, projectId, taskId]) {
      if (v !== null && (!Number.isInteger(v) || v <= 0)) throw new HttpError(400, 'Некорректный параметр фильтра');
    }
    const rows = workDb.all(
      `SELECT d.id, d.uuid, d.scope, d.owner_user_id AS ownerUserId, d.project_id AS projectId, d.task_id AS taskId,
              d.uploaded_by AS uploadedBy, d.original_name AS originalName, d.mime_type AS mimeType,
              d.size_bytes AS sizeBytes, d.sha256, d.created_at AS createdAt
       FROM documents d ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY d.id DESC`,
      ...args
    );
    // Access depends only on (scope, owner, project, task): evaluate each distinct combination once instead of
    // running the project/task permission queries for every document.
    const decided = new Map();
    return rows.filter(d => {
      const key = `${d.scope}|${d.ownerUserId}|${d.projectId}|${d.taskId}`;
      if (!decided.has(key)) decided.set(key, canAccessDocument(workDb, user, d));
      return decided.get(key);
    });
  });

  route('POST', '/api/documents', { multipart: true, maxBodyBytes: 15 * 1024 * 1024 }, ({ user, body, multipart, ip, userAgent }) => {
    let filename;
    let buffer;
    let scope;
    let ownerUserId = null;
    let projectId = null;
    let taskId = null;

    if (multipart) {
      if (!multipart.file) throw new HttpError(400, 'Файл не передан');
      filename = multipart.file.filename;
      buffer = multipart.file.buffer;
      scope = multipart.fields.scope;
      ownerUserId = multipart.fields.ownerUserId ? Number(multipart.fields.ownerUserId) : null;
      projectId = multipart.fields.projectId ? Number(multipart.fields.projectId) : null;
      taskId = multipart.fields.taskId ? Number(multipart.fields.taskId) : null;
    } else {
      const clean = pickAllowed(body, ['filename', 'dataBase64', 'scope', 'ownerUserId', 'projectId', 'taskId']);
      filename = clean.filename;
      if (typeof clean.dataBase64 !== 'string' || !clean.dataBase64) {
        throw new HttpError(400, 'Поле dataBase64 обязательно');
      }
      buffer = Buffer.from(clean.dataBase64, 'base64');
      scope = clean.scope;
      ownerUserId = clean.ownerUserId ? Number(clean.ownerUserId) : null;
      projectId = clean.projectId ? Number(clean.projectId) : null;
      taskId = clean.taskId ? Number(clean.taskId) : null;
    }

    const doc = saveEncryptedDocument(workDb, cfg, user, {
      filename,
      buffer,
      scope,
      ownerUserId,
      projectId,
      taskId,
    });
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'document.upload',
      targetType: 'document',
      targetId: doc.id,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { scope: doc.scope, sizeBytes: doc.sizeBytes },
    });
    return doc;
  });

  route('GET', '/api/documents/:id/download', {}, ({ user, params, res, ip, userAgent }) => {
    const docId = Number(params.id);
    if (!Number.isInteger(docId) || docId <= 0) throw new HttpError(400, 'Некорректный ID документа');
    const { doc, buffer } = readDecryptedDocument(workDb, cfg, user, docId);
    const asciiFallback = doc.originalName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
    const utf8Name = encodeURIComponent(doc.originalName);
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'document.download',
      targetType: 'document',
      targetId: docId,
      status: 'success',
      ipAddress: ip,
      userAgent,
    });
    res.writeHead(200, {
      'Content-Type': doc.mimeType,
      'Content-Length': buffer.length,
      'Content-Disposition': `attachment; filename="${asciiFallback}"; filename*=UTF-8''${utf8Name}`,
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    });
    res.end(buffer);
    return RAW_RESPONSE;
  });

  route('DELETE', '/api/documents/:id', {}, ({ user, params, ip, userAgent }) => {
    const docId = Number(params.id);
    if (!Number.isInteger(docId) || docId <= 0) throw new HttpError(400, 'Некорректный ID документа');
    const doc = deleteStoredDocument(workDb, cfg, user, docId);
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'document.delete',
      targetType: 'document',
      targetId: docId,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { scope: doc.scope },
    });
    return { ok: true };
  });

  /* ==================== Audit Logs, Backups & System Status ==================== */
  const CRITICAL_SUSPICIOUS_ACTIONS = new Set([
    'auth.refresh_reuse_detected',
    'auth.suspicious_activity',
  ]);
  const MFA_FAILURE_ACTIONS = new Set([
    'auth.mfa_failed',
    'auth.mfa_confirm_failed',
    'auth.mfa_disable_denied',
    'auth.mfa_setup_denied',
  ]);
  const UNAUTHORIZED_ACTIONS = new Set([
    'rbac.denied',
    'auth.session_revoke_idor_denied',
    'comment.read_idor_denied',
    'discussion.access_denied',
    'discussion.status_denied',
    'employee.pii_read_idor_denied',
    'file.download_denied',
    'project.update_denied',
    'task_checklist.read_idor_denied',
    'user.credentials_change_denied',
    'user.update_denied',
    'backup.restore_denied',
    'system.db_config_change_denied',
    'system.setup_bootstrap_denied',
    'migration.sqlite_recovery_denied',
  ]);

  function classifyAuditIncident(row) {
    const action = String(row.action || '');
    const status = String(row.status || '').toLowerCase();
    if (CRITICAL_SUSPICIOUS_ACTIONS.has(action)) {
      return { isIncident: true, category: 'suspicious_auth', severity: 'critical', incidentType: 'Подозрительная активность аутентификации' };
    }
    if (action === 'auth.login_blocked') {
      return { isIncident: true, category: 'account_lockout', severity: 'high', incidentType: 'Блокировка учётной записи' };
    }
    if (action === 'auth.login_failed') {
      return { isIncident: true, category: 'login_failed', severity: 'medium', incidentType: 'Неудачная попытка входа' };
    }
    if (MFA_FAILURE_ACTIONS.has(action)) {
      return { isIncident: true, category: 'mfa_failure', severity: 'high', incidentType: 'Ошибка проверки 2FA' };
    }
    if (UNAUTHORIZED_ACTIONS.has(action) || action.endsWith('_denied') || action.endsWith('.denied')) {
      return { isIncident: true, category: 'unauthorized_access', severity: 'high', incidentType: 'Попытка несанкционированного доступа' };
    }
    if (status === 'failure' || status === 'error' || status === 'denied') {
      const critical = action.startsWith('backup.') || action.startsWith('system.') || action.startsWith('migration.');
      return {
        isIncident: true,
        category: 'security_error',
        severity: critical ? 'critical' : 'high',
        incidentType: critical ? 'Критическая ошибка безопасности' : 'Ошибка безопасности',
      };
    }
    return { isIncident: false, category: 'routine', severity: 'info', incidentType: '' };
  }

  function enrichAuditRow(row, userNameMap) {
    const cls = classifyAuditIncident(row);
    let parsedDetails = null;
    if (row.detailsJson) {
      try { parsedDetails = JSON.parse(row.detailsJson); } catch { parsedDetails = null; }
    }
    const actorName = row.actorUserId
      ? (userNameMap.get(Number(row.actorUserId)) || `ID ${row.actorUserId}`)
      : (parsedDetails?.email || (row.targetType === 'user' && row.targetId ? (userNameMap.get(Number(row.targetId)) || String(row.targetId)) : ''));
    return {
      ...row,
      actorName: actorName || '',
      isIncident: cls.isIncident,
      category: cls.category,
      severity: cls.severity,
      incidentType: cls.incidentType,
      details: parsedDetails,
    };
  }

  function buildBackupGroups() {
    const allFiles = listBackupFiles(cfg).map(({ fileName, backupId, kind, createdAt, schemaVersion, sizeBytes, sha256, verified }) => ({
      fileName,
      backupId,
      kind,
      createdAt,
      schemaVersion,
      sizeBytes,
      sha256,
      verified: verified === true,
    }));
    const retentionKeep = Math.max(4, Number(cfg.backupRetentionWeeklyCount || 4));
    const verifiedWeekly = allFiles.filter(b => (b.kind === 'weekly' || b.kind === 'daily') && b.verified);
    const featuredWeekly = verifiedWeekly.slice(0, retentionKeep);
    const featuredIds = new Set(featuredWeekly.map(b => b.backupId));
    const historyFiles = allFiles.filter(b => !featuredIds.has(b.backupId));
    const latestVerified = allFiles.find(b => b.verified) || null;
    const weeklySchedule = shouldCreateWeeklyBackup(cfg);
    return {
      allFiles,
      featuredWeekly,
      historyFiles,
      totalCount: allFiles.length,
      verifiedCount: allFiles.filter(b => b.verified).length,
      lastSuccessfulAt: latestVerified?.createdAt || null,
      lastSuccessfulKind: latestVerified?.kind || null,
      weeklySchedule,
      retentionPolicy: {
        weeklyDays: cfg.backupRetentionWeeklyDays || 28,
        weeklyKeepCount: retentionKeep,
        preUpdateKeepCount: cfg.backupRetentionPreUpdate || 4,
      },
    };
  }

  const sqlList = items => items.map(s => `'${String(s).replace(/'/g, "''")}'`).join(', ');
  function auditSqlExpressions(alias = 'al') {
    const act = `${alias}.action`;
    const st = `LOWER(COALESCE(${alias}.status, ''))`;
    const errSt = `${st} IN ('failure', 'error', 'denied')`;
    const critList = sqlList([...CRITICAL_SUSPICIOUS_ACTIONS]);
    const mfaList = sqlList([...MFA_FAILURE_ACTIONS]);
    const unauthList = sqlList([...UNAUTHORIZED_ACTIONS]);

    const isSuspicious = `${act} IN (${critList})`;
    const isLockout = `${act} = 'auth.login_blocked'`;
    const isLoginFail = `${act} = 'auth.login_failed'`;
    const isMfaFail = `${act} IN (${mfaList})`;
    const isUnauth = `(${act} IN (${unauthList}) OR LOWER(${act}) LIKE '%|_denied' ESCAPE '|' OR LOWER(${act}) LIKE '%|.denied' ESCAPE '|')`;
    const isSecErrCrit = `(${errSt} AND (LOWER(${act}) LIKE 'backup.%' OR LOWER(${act}) LIKE 'system.%' OR LOWER(${act}) LIKE 'migration.%'))`;

    const isIncidentSql = `(${isSuspicious} OR ${isLockout} OR ${isLoginFail} OR ${isMfaFail} OR ${isUnauth} OR ${errSt})`;
    const categoryCaseSql = `(CASE
      WHEN ${isSuspicious} THEN 'suspicious_auth'
      WHEN ${isLockout} THEN 'account_lockout'
      WHEN ${isLoginFail} THEN 'login_failed'
      WHEN ${isMfaFail} THEN 'mfa_failure'
      WHEN ${isUnauth} THEN 'unauthorized_access'
      WHEN ${errSt} THEN 'security_error'
      ELSE 'routine'
    END)`;
    const severityCaseSql = `(CASE
      WHEN ${isSuspicious} THEN 'critical'
      WHEN ${isLockout} THEN 'high'
      WHEN ${isLoginFail} THEN 'medium'
      WHEN ${isMfaFail} THEN 'high'
      WHEN ${isUnauth} THEN 'high'
      WHEN ${isSecErrCrit} THEN 'critical'
      WHEN ${errSt} THEN 'high'
      ELSE 'info'
    END)`;
    return { isIncidentSql, categoryCaseSql, severityCaseSql };
  }

  function queryFilteredAuditLogs({ q = '', statusFilter = '', severityFilter = '', categoryFilter = '', incidentsOnly = false, limit = 25, offset = 0 }) {
    const { isIncidentSql, categoryCaseSql, severityCaseSql } = auditSqlExpressions('al');
    const where = [];
    const params = [];
    if (statusFilter && ['success', 'denied', 'failure', 'error'].includes(statusFilter)) {
      where.push('al.status = ?');
      params.push(statusFilter);
    }
    if (incidentsOnly) {
      where.push(isIncidentSql);
    }
    if (severityFilter && ['critical', 'high', 'medium', 'info'].includes(severityFilter)) {
      where.push(`${severityCaseSql} = ?`);
      params.push(severityFilter);
    }
    if (categoryFilter && ['suspicious_auth', 'account_lockout', 'login_failed', 'mfa_failure', 'unauthorized_access', 'security_error', 'routine'].includes(categoryFilter)) {
      where.push(`${categoryCaseSql} = ?`);
      params.push(categoryFilter);
    }
    if (q) {
      const like = `%${q.replace(/([%_|])/g, '|$1')}%`;
      where.push(`(LOWER(COALESCE(al.action, '')) LIKE ? ESCAPE '|' OR LOWER(COALESCE(al.actor_role, '')) LIKE ? ESCAPE '|' OR LOWER(COALESCE(al.ip_address, '')) LIKE ? ESCAPE '|' OR LOWER(COALESCE(al.target_type, '')) LIKE ? ESCAPE '|' OR LOWER(COALESCE(al.target_id, '')) LIKE ? ESCAPE '|' OR LOWER(COALESCE(al.status, '')) LIKE ? ESCAPE '|' OR LOWER(COALESCE(u.name, '')) LIKE ? ESCAPE '|' OR LOWER(COALESCE(u.email, '')) LIKE ? ESCAPE '|')`);
      params.push(like, like, like, like, like, like, like, like);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = Number(
      db.get(`SELECT COUNT(*) AS n FROM audit_logs al LEFT JOIN users u ON u.id = al.actor_user_id ${whereSql}`, ...params)?.n || 0
    );
    const userNameMap = new Map(
      db.all('SELECT id, name, email FROM users').map(u => [Number(u.id), u.name || u.email || `ID ${u.id}`])
    );
    const rows = db.all(
      `SELECT al.id, al.ts, al.actor_user_id AS actorUserId, al.actor_role AS actorRole, al.action,
              al.target_type AS targetType, al.target_id AS targetId, al.status, al.ip_address AS ipAddress,
              al.user_agent AS userAgent, al.details_json AS detailsJson
       FROM audit_logs al
       LEFT JOIN users u ON u.id = al.actor_user_id
       ${whereSql}
       ORDER BY al.id DESC LIMIT ? OFFSET ?`,
      ...params,
      limit,
      offset
    ).map(r => enrichAuditRow(r, userNameMap));
    return { rows, total };
  }

  route('GET', '/api/admin/audit-logs', {}, ({ user, url }) => {
    if (!isAdminOrAbove(user) && !hasPermission(user, 'security_view')) {
      throw new HttpError(403, 'Недостаточно прав для просмотра журнала аудита');
    }
    const paginated = url.searchParams.get('paginated') === '1'
      || url.searchParams.has('page')
      || url.searchParams.has('q')
      || url.searchParams.has('status')
      || url.searchParams.has('severity')
      || url.searchParams.has('category')
      || url.searchParams.has('incidentsOnly');

    if (!paginated) {
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 100));
      return db.all(
        `SELECT id, ts, actor_user_id AS actorUserId, actor_role AS actorRole, action,
                target_type AS targetType, target_id AS targetId, status, ip_address AS ipAddress, details_json AS detailsJson
         FROM audit_logs ORDER BY id DESC LIMIT ?`,
        limit
      );
    }

    const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
    const statusFilter = String(url.searchParams.get('status') || '').trim().toLowerCase();
    const severityFilter = String(url.searchParams.get('severity') || '').trim().toLowerCase();
    const categoryFilter = String(url.searchParams.get('category') || '').trim().toLowerCase();
    const incidentsOnly = url.searchParams.get('incidentsOnly') === '1';
    const pageSize = Math.min(100, Math.max(5, Number(url.searchParams.get('pageSize')) || 25));
    const page = Math.max(1, Number(url.searchParams.get('page')) || 1);

    const firstPass = queryFilteredAuditLogs({
      q, statusFilter, severityFilter, categoryFilter, incidentsOnly,
      limit: pageSize,
      offset: (page - 1) * pageSize,
    });
    const totalPages = Math.max(1, Math.ceil(firstPass.total / pageSize));
    const safePage = Math.min(page, totalPages);
    const items = safePage === page
      ? firstPass.rows
      : queryFilteredAuditLogs({
          q, statusFilter, severityFilter, categoryFilter, incidentsOnly,
          limit: pageSize,
          offset: (safePage - 1) * pageSize,
        }).rows;

    return { items, total: firstPass.total, page: safePage, pageSize, totalPages };
  });

  route('GET', '/api/admin/audit-logs/verify', {}, ({ user, url }) => {
    if (!isAdminOrAbove(user) && !hasPermission(user, 'security_view')) {
      throw new HttpError(403, 'Недостаточно прав для проверки целостности аудита');
    }
    const limit = Math.min(50_000, Math.max(10, Number(url.searchParams.get('limit')) || 5000));
    const chain = verifyAuditLogChain(db, { limit });
    const writeHealth = typeof db.getAuditHealth === 'function'
      ? db.getAuditHealth()
      : { failedCount: 0, lastErrorAt: null, lastErrorMessage: '', lastAction: '' };
    return {
      ...chain,
      writeFailures: Number(writeHealth.failedCount || 0),
      lastWriteErrorAt: writeHealth.lastErrorAt || null,
      lastWriteError: writeHealth.lastErrorMessage || '',
      healthy: chain.ok && Number(writeHealth.failedCount || 0) === 0,
    };
  });

  route('GET', '/api/admin/audit-logs/export', {}, ({ user, url }) => {
    if (!isAdminOrAbove(user) && !hasPermission(user, 'security_view')) {
      throw new HttpError(403, 'Недостаточно прав для экспорта журнала аудита');
    }
    const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
    const statusFilter = String(url.searchParams.get('status') || '').trim().toLowerCase();
    const severityFilter = String(url.searchParams.get('severity') || '').trim().toLowerCase();
    const categoryFilter = String(url.searchParams.get('category') || '').trim().toLowerCase();
    const incidentsOnly = url.searchParams.get('incidentsOnly') === '1';
    const limit = Math.min(10_000, Math.max(1, Number(url.searchParams.get('limit')) || 5000));
    const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
    const { rows, total } = queryFilteredAuditLogs({
      q, statusFilter, severityFilter, categoryFilter, incidentsOnly, limit, offset,
    });
    return { items: rows, total, limit, offset, truncated: offset + rows.length < total };
  });

  route('GET', '/api/admin/security/overview', {}, ({ user }) => {
    if (!isAdminOrAbove(user) && !hasPermission(user, 'security_view')) {
      throw new HttpError(403, 'Недостаточно прав для просмотра панели безопасности');
    }
    const userRows = db.all('SELECT id, name, email, access, active, mfa_enabled AS mfaEnabled FROM users');
    const userNameMap = new Map(userRows.map(u => [Number(u.id), u.name || u.email || `ID ${u.id}`]));
    const activeUsers = userRows.filter(u => Number(u.active) === 1);
    const privilegedActive = activeUsers.filter(u => ['super_admin', 'admin'].includes(u.access));
    const mfaEnabledUsers = activeUsers.filter(u => Number(u.mfaEnabled) === 1).length;
    const privilegedWithoutMfa = privilegedActive.filter(u => Number(u.mfaEnabled) !== 1).length;

    const nowMs = Date.now();
    let activeLockouts = 0;
    let activeSessions = 0;
    try {
      activeLockouts = Number(db.get('SELECT COUNT(*) AS n FROM login_rate_limits WHERE blocked_until IS NOT NULL AND blocked_until > ?', nowMs)?.n || 0);
    } catch { activeLockouts = 0; }
    try {
      activeSessions = Number(db.get('SELECT COUNT(*) AS n FROM sessions WHERE revoked_at IS NULL AND expires_at > ?', nowMs)?.n || 0);
    } catch { activeSessions = 0; }

    const totalAuditRecords = Number(db.get('SELECT COUNT(*) AS n FROM audit_logs')?.n || 0);
    const dayAgoIso = new Date(nowMs - 86_400_000).toISOString();
    const weekAgoIso = new Date(nowMs - 7 * 86_400_000).toISOString();
    const { isIncidentSql, severityCaseSql } = auditSqlExpressions('al');

    const statsRow = db.get(
      `SELECT
         COALESCE(SUM(CASE WHEN ${isIncidentSql} THEN 1 ELSE 0 END), 0) AS totalIncidents,
         COALESCE(SUM(CASE WHEN ${isIncidentSql} AND al.ts >= ? THEN 1 ELSE 0 END), 0) AS last24Hours,
         COALESCE(SUM(CASE WHEN ${isIncidentSql} AND al.ts >= ? THEN 1 ELSE 0 END), 0) AS last7Days,
         COALESCE(SUM(CASE WHEN ${isIncidentSql} AND al.ts >= ? AND ${severityCaseSql} = 'critical' THEN 1 ELSE 0 END), 0) AS critical7d,
         COALESCE(SUM(CASE WHEN ${isIncidentSql} AND al.ts >= ? AND ${severityCaseSql} = 'high' THEN 1 ELSE 0 END), 0) AS high7d,
         COALESCE(SUM(CASE WHEN ${isIncidentSql} AND al.ts >= ? AND ${severityCaseSql} = 'medium' THEN 1 ELSE 0 END), 0) AS medium7d
       FROM audit_logs al`,
      dayAgoIso, weekAgoIso, weekAgoIso, weekAgoIso, weekAgoIso
    ) || {};

    const topIncidents = db.all(
      `SELECT al.id, al.ts, al.actor_user_id AS actorUserId, al.actor_role AS actorRole, al.action,
              al.target_type AS targetType, al.target_id AS targetId, al.status, al.ip_address AS ipAddress,
              al.user_agent AS userAgent, al.details_json AS detailsJson
       FROM audit_logs al
       WHERE ${isIncidentSql}
       ORDER BY al.id DESC LIMIT 15`
    ).map(r => enrichAuditRow(r, userNameMap));

    const incidentCounts = {
      totalAllTime: Number(statsRow.totalIncidents || 0),
      totalRecent: Number(statsRow.last7Days || 0),
      last24Hours: Number(statsRow.last24Hours || 0),
      last7Days: Number(statsRow.last7Days || 0),
      critical: Number(statsRow.critical7d || 0),
      high: Number(statsRow.high7d || 0),
      medium: Number(statsRow.medium7d || 0),
    };

    const auditChain = verifyAuditLogChain(db, { limit: 2000 });
    const auditWriteHealth = typeof db.getAuditHealth === 'function'
      ? db.getAuditHealth()
      : { failedCount: 0, lastErrorAt: null, lastErrorMessage: '', lastAction: '' };
    const auditIntegrity = {
      ...auditChain,
      writeFailures: Number(auditWriteHealth.failedCount || 0),
      lastWriteErrorAt: auditWriteHealth.lastErrorAt || null,
      healthy: auditChain.ok && Number(auditWriteHealth.failedCount || 0) === 0,
    };

    const backupGroups = buildBackupGroups();

    let status = 'healthy';
    if (!auditIntegrity.healthy || incidentCounts.critical > 0 || (cfg.isProduction && privilegedWithoutMfa > 0)) {
      status = 'critical';
    } else if (incidentCounts.high > 0 || activeLockouts > 0 || privilegedWithoutMfa > 0 || backupGroups.weeklySchedule.due) {
      status = 'attention';
    }

    let system = null;
    if (user.access === 'super_admin') {
      const migrations = db.all('SELECT version, name, applied_at AS appliedAt FROM schema_migrations ORDER BY version');
      let dbConnected = false;
      let dbVersion = db.serverVersion || '';
      try {
        dbConnected = Boolean(db.get('SELECT 1 AS ok')?.ok === 1);
        if (!dbVersion) dbVersion = db.get('SELECT VERSION() AS v')?.v || '';
      } catch { dbConnected = false; }
      system = {
        nodeVersion: process.version,
        storageIsolatedFromAppRoot: !isSubpath(cfg.sharedDir || cfg.dataRoot, cfg.appRoot),
        cookieSecure: cfg.cookieSecure,
        trustProxy: cfg.trustProxy,
        httpsRedirect: cfg.httpsRedirect,
        smtpConfigured: isMailConfigured(cfg),
        dbEngine: 'mysql',
        dbConnected,
        dbVersion,
        schemaVersion: MYSQL_SCHEMA_VERSION,
        migrationsCount: migrations.length,
      };
    }

    return {
      status,
      incidents: topIncidents,
      incidentCounts,
      totalAuditRecords,
      auditIntegrity,
      mfa: {
        requireMfaForPrivileged: cfg.requireMfaForPrivileged,
        totalActiveUsers: activeUsers.length,
        mfaEnabledUsers,
        privilegedTotal: privilegedActive.length,
        privilegedWithoutMfa,
        activeLockouts,
        activeSessions,
      },
      backups: {
        featuredWeekly: backupGroups.featuredWeekly,
        historyFiles: backupGroups.historyFiles,
        totalCount: backupGroups.totalCount,
        verifiedCount: backupGroups.verifiedCount,
        lastSuccessfulAt: backupGroups.lastSuccessfulAt,
        lastSuccessfulKind: backupGroups.lastSuccessfulKind,
        weeklySchedule: backupGroups.weeklySchedule,
        retentionPolicy: backupGroups.retentionPolicy,
      },
      system,
    };
  });

  route('GET', '/api/admin/backups', {}, ({ user }) => {
    if (!isAdminOrAbove(user) && !hasPermission(user, 'security_view')) {
      throw new HttpError(403, 'Недостаточно прав для просмотра резервных копий');
    }
    const history = db.all(
      `SELECT backup_id AS backupId, kind, COALESCE(format, 'sqlite_encrypted') AS format,
              sha256, size_bytes AS sizeBytes, encrypted, verified,
              schema_version AS schemaVersion, created_by AS createdBy, created_at AS createdAt,
              verified_at AS verifiedAt, notes
       FROM backup_history ORDER BY id DESC LIMIT 50`
    );
    const center = buildBackupCenterData(db, cfg, buildBackupGroups);
    return {
      history,
      files: center.allFiles,
      featuredWeekly: center.featuredWeekly,
      historyFiles: center.historyFiles,
      entries: center.entries,
      summary: center.summary,
      lastSuccessfulAt: center.lastSuccessfulAt,
      backupFormat: 'sqlite_encrypted',
      weeklySchedule: center.weeklySchedule,
      retentionPolicy: center.retentionPolicy,
    };
  });

  route('POST', '/api/admin/backups/run', { roles: ['super_admin', 'admin'] }, ({ user, body, ip, userAgent }) => {
    const clean = pickAllowed(body || {}, ['kind']);
    const rawKind = oneOf(clean.kind, ['manual', 'weekly', 'daily', 'pre_update'], 'manual', 'Тип резервной копии');
    const kind = rawKind === 'daily' ? 'weekly' : rawKind;
    const res = createEncryptedBackup(db, cfg, { kind, createdBy: user.id, verifyAfter: true });
    let pruned = null;
    if (kind === 'weekly' && res.verified) {
      pruned = applyRetentionPolicy(cfg, kind, { db, replacementVerified: true, replacementBackupId: res.backupId }).deleted;
    }
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'backup.create',
      targetType: 'backup',
      targetId: res.backupId,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { kind, sizeBytes: res.sizeBytes, format: res.format || 'sqlite_encrypted', pruned },
    });
    return {
      ok: true,
      backupId: res.backupId,
      kind: res.kind,
      format: res.format || 'sqlite_encrypted',
      sha256: res.sha256,
      sizeBytes: res.sizeBytes,
      verified: res.verified,
      pruned,
    };
  });

  route('POST', '/api/admin/backups/restore', { roles: ['super_admin'] }, async ({ user, body, ip, userAgent }) => {
    const clean = pickAllowed(body || {}, ['backupId', 'confirm', 'forceOverwrite', 'currentPassword']);
    const backupId = str(clean.backupId, 'backupId', { required: true, max: 120 });
    if (clean.confirm !== true) {
      throw new HttpError(400, 'Подтвердите восстановление из резервной копии SQLite в MySQL');
    }
    const callerRow = db.get('SELECT password_hash FROM users WHERE id = ?', user.id);
    const pwOk = await verifyPassword(String(clean.currentPassword || ''), callerRow?.password_hash || '');
    if (!pwOk?.valid) {
      db.appendAuditLog({
        actorUserId: user.id,
        actorRole: user.access,
        action: 'backup.restore_denied',
        targetType: 'backup',
        targetId: backupId,
        status: 'denied',
        ipAddress: ip,
        userAgent,
      });
      throw new HttpError(403, 'Для восстановления из резервной копии введите действующий пароль Super Admin');
    }

    const match = listBackupFiles(cfg).find(f => f.backupId === backupId);
    if (!match) throw new HttpError(404, 'Резервная копия не найдена');

    const result = restoreEncryptedBackup(match.filePath, cfg, {
      liveDb: db,
      confirm: true,
      forceOverwrite: clean.forceOverwrite === true,
      actorUserId: user.id,
    });
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'backup.restore',
      targetType: 'backup',
      targetId: backupId,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: {
        safetyBackupId: result.safetyBackupId,
        schemaVersion: result.schemaVersion,
        forceOverwrite: clean.forceOverwrite === true,
        digestSha256: result.digestSha256,
      },
    });
    return { ok: true, backupId, ...result };
  });

  route('POST', '/api/admin/backups/verify', { roles: ['super_admin', 'admin'] }, ({ user, body, ip, userAgent }) => {
    const clean = pickAllowed(body, ['backupId']);
    const backupId = str(clean.backupId, 'backupId', { required: true, max: 120 });
    const match = listBackupFiles(cfg).find(f => f.backupId === backupId);
    if (!match) throw new HttpError(404, 'Резервная копия не найдена');
    const result = verifyEncryptedBackup(match.filePath, cfg, db);
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'backup.verify',
      targetType: 'backup',
      targetId: backupId,
      status: result.ok ? 'success' : 'failure',
      ipAddress: ip,
      userAgent,
      details: result,
    });
    return result;
  });

  route('POST', '/api/admin/backup', { roles: ['super_admin', 'admin'] }, ({ user, res, ip, userAgent }) => {
    const bk = createEncryptedBackup(db, cfg, { kind: 'manual', createdBy: user.id, verifyAfter: true });
    const buf = fs.readFileSync(bk.filePath);
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'backup.export_encrypted',
      targetType: 'backup',
      targetId: bk.backupId,
      status: 'success',
      ipAddress: ip,
      userAgent,
    });
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': buf.length,
      'Content-Disposition': `attachment; filename="${bk.backupId}.db.gz.enc"`,
      'X-Backup-Sha256': bk.sha256,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    });
    res.end(buf);
    return RAW_RESPONSE;
  });

  route('GET', '/api/admin/system/status', { roles: ['super_admin'] }, () => {
    const migrations = db.all('SELECT version, name, applied_at AS appliedAt FROM schema_migrations ORDER BY version');
    const updates = db.all(
      'SELECT update_id AS updateId, from_version AS fromVersion, to_version AS toVersion, status, started_at AS startedAt, finished_at AS finishedAt FROM system_updates ORDER BY id DESC LIMIT 20'
    );
    let dbConnected = false;
    let dbVersion = db.serverVersion || '';
    try {
      dbConnected = Boolean(db.get('SELECT 1 AS ok')?.ok === 1);
      if (!dbVersion) dbVersion = db.get('SELECT VERSION() AS v')?.v || '';
    } catch { dbConnected = false; }
    let sysRow = null;
    try {
      sysRow = db.get(
        'SELECT db_mode, mysql_host, mysql_port, mysql_database, mysql_user, mysql_schema_version, setup_locked, last_migrated_at FROM system_settings WHERE id = 1'
      );
    } catch { sysRow = null; }
    return {
      nodeVersion: process.version,
      storageIsolatedFromAppRoot: !isSubpath(cfg.sharedDir || cfg.dataRoot, cfg.appRoot),
      cookieSecure: cfg.cookieSecure,
      trustProxy: cfg.trustProxy,
      requireMfaForPrivileged: cfg.requireMfaForPrivileged,
      privilegedUsersWithoutMfa: db.get(
        "SELECT COUNT(*) AS n FROM users WHERE active = 1 AND mfa_enabled = 0 AND access IN ('super_admin', 'admin')"
      ).n,
      smtpConfigured: isMailConfigured(cfg),
      httpsRedirect: cfg.httpsRedirect,
      dbEngine: 'mysql',
      dbConnected,
      dbVersion,
      dbHost: sysRow?.mysql_host || cfg.mysqlConfig?.host || '',
      dbPort: Number(sysRow?.mysql_port || cfg.mysqlConfig?.port || 3306),
      dbName: sysRow?.mysql_database || cfg.mysqlConfig?.database || '',
      dbUser: sysRow?.mysql_user || cfg.mysqlConfig?.user || '',
      schemaVersion: sysRow?.mysql_schema_version || MYSQL_SCHEMA_VERSION,
      setupLocked: Boolean(cfg.setupLocked || sysRow?.setup_locked),
      lastMigratedAt: sysRow?.last_migrated_at || null,
      dbQuickCheck: dbConnected ? 'ok' : 'error',
      sqliteBackupFormat: true,
      weeklySchedule: shouldCreateWeeklyBackup(cfg),
      migrations,
      updates,
      backupsAvailable: listBackupFiles(cfg).length,
    };
  });

  registerStorageRoutes(route, workDb, cfg);
  registerSupportRoutes(route, { db: workDb, cfg });
  registerInternalSupportRoutes(route, { db, workDb, cfg, notify: sendTaskNotifications });
  registerDiscussionRoutes(route, { db, workDb, notify: sendTaskNotifications });
  registerIntegrationRoutes(route, { db, workDb, cfg, notify: sendTaskNotifications });
  routes.webmail = registerWebmailRoutes(route, { db, workDb, cfg, notify: sendTaskNotifications });
  registerNextcloudControlRoutes(route, { db, cfg });
  registerMcpManagementRoutes(route, { db, cfg });
  registerPositionRoutes(route, { db, workDb });
  registerDepartmentRoutes(route, { db, workDb });
  registerSystemAdminRoutes(route, {
    db,
    cfg,
    readAppVersionInfo,
    setupStatusPayload,
    buildBackupGroups,
    loadOpsModule,
    loadGitModule,
    triggerDeploymentWorker,
  });

  route('GET', '/api/admin/reminders/settings', { roles: ['super_admin', 'admin'] }, () => {
    return getReminderSettings(workDb);
  });

  route('GET', '/api/admin/reminders/email-preferences', { roles: ['super_admin', 'admin'] }, () => {
    try {
      const rows = workDb.all(
        `SELECT u.id, u.name, u.email, u.title,
                COALESCE(np.notify_email, 0) AS notifyEmail,
                COALESCE(np.task_reminder_email_allowed, 1) AS taskReminderEmailAllowed
         FROM users u
         LEFT JOIN notification_preferences np ON np.user_id = u.id
         WHERE u.active = 1 AND u.deleted_at IS NULL AND COALESCE(u.account_status, 'active') = 'active'
         ORDER BY u.name, u.id`
      );
      return {
        items: rows.map(r => ({
          userId: Number(r.id),
          name: r.name || '',
          email: r.email || '',
          title: r.title || '',
          notifyEmail: Boolean(r.notifyEmail),
          taskReminderEmailAllowed: Boolean(r.taskReminderEmailAllowed),
        })),
      };
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
      const rows = workDb.all(
        `SELECT id, name, email, title
         FROM users
         WHERE active = 1 AND deleted_at IS NULL AND COALESCE(account_status, 'active') = 'active'
         ORDER BY name, id`
      );
      return {
        items: rows.map(r => ({
          userId: Number(r.id),
          name: r.name || '',
          email: r.email || '',
          title: r.title || '',
          notifyEmail: false,
          taskReminderEmailAllowed: true,
        })),
      };
    }
  });

  route('PUT', '/api/admin/reminders/email-preferences', { roles: ['super_admin', 'admin'] }, ({ user, body, ip, userAgent }) => {
    rejectUnknownFields(body || {}, ['userId', 'taskReminderEmailAllowed']);
    const userId = Number(body?.userId);
    if (!Number.isInteger(userId) || userId <= 0) throw new HttpError(400, 'Укажите корректный userId');
    if (typeof body?.taskReminderEmailAllowed !== 'boolean') throw new HttpError(400, 'taskReminderEmailAllowed должен быть boolean');
    const target = workDb.get(
      `SELECT id FROM users
       WHERE id = ? AND active = 1 AND deleted_at IS NULL AND COALESCE(account_status, 'active') = 'active'`,
      userId
    );
    if (!target) throw new HttpError(404, 'Активный сотрудник не найден');
    const nowSql = utcNowSql();
    workDb.run(
      `INSERT INTO notification_preferences (user_id, notify_email, task_reminder_email_allowed, updated_at)
       VALUES (?, 0, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         task_reminder_email_allowed = excluded.task_reminder_email_allowed,
         updated_at = excluded.updated_at`,
      userId,
      body.taskReminderEmailAllowed ? 1 : 0,
      nowSql
    );
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'reminder.email_permission_updated',
      targetType: 'notification_preferences',
      targetId: userId,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { taskReminderEmailAllowed: body.taskReminderEmailAllowed },
    });
    return { ok: true, userId, taskReminderEmailAllowed: body.taskReminderEmailAllowed };
  });

  route('PUT', '/api/admin/reminders/settings', { roles: ['super_admin', 'admin'] }, ({ user, body, ip, userAgent }) => {
    const allowed = [
      'enabled', 'timezone', 'intervalsHours', 'notifyDueToday', 'notifyOverdueDaily',
      'notifyManagerOnDue', 'notifyDirectorOnOverdue', 'notifyCreatorOnOverdue',
      'escalationUserIds', 'channelInApp', 'channelPush', 'channelEmail',
    ];
    rejectUnknownFields(body || {}, allowed);
    const next = updateReminderSettings(workDb, pickAllowed(body || {}, allowed), user.id);
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'reminder.settings_updated',
      targetType: 'system',
      targetId: 'reminders',
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: next,
    });
    return next;
  });

  route('GET', '/api/admin/reminders/history', { roles: ['super_admin', 'admin'] }, ({ url }) => {
    const limit = Math.min(200, Math.max(10, Number(url.searchParams.get('limit') || 50)));
    const taskId = Number(url.searchParams.get('taskId') || 0);
    try {
      const where = taskId > 0 ? 'WHERE l.task_id = ?' : '';
      const params = taskId > 0 ? [taskId, limit] : [limit];
      const rows = workDb.all(
        `SELECT l.id, l.task_id AS taskId, COALESCE(t.title, '') AS taskTitle,
                l.stage_key AS stageKey, l.due_date AS dueDate, l.reminder_version AS reminderVersion,
                l.recipient_user_id AS recipientUserId, COALESCE(u.name, '') AS recipientName,
                l.recipient_role AS recipientRole, l.channels_json AS channelsJson, l.status, l.sent_at AS sentAt
         FROM task_reminder_logs l
         LEFT JOIN tasks t ON t.id = l.task_id
         LEFT JOIN users u ON u.id = l.recipient_user_id
         ${where}
         ORDER BY l.id DESC LIMIT ?`,
        ...params
      );
      return {
        items: rows.map(r => {
          let channels = [];
          try { channels = JSON.parse(String(r.channelsJson || '[]')); } catch { channels = []; }
          return { ...r, channels };
        }),
      };
    } catch (err) {
      if (isMissingSchemaError(err)) return { items: [] };
      throw err;
    }
  });

  route('POST', '/api/admin/reminders/run', { roles: ['super_admin', 'admin'] }, async ({ user, body, ip, userAgent }) => {
    rejectUnknownFields(body || {}, ['nowIso']);
    let nowMs = Date.now();
    if (body?.nowIso) {
      const parsed = Date.parse(String(body.nowIso));
      if (!Number.isFinite(parsed)) throw new HttpError(400, 'Некорректное время моделирования');
      nowMs = parsed;
    }
    const stats = await runTaskRemindersSweep(workDb, cfg, { nowMs, sendNotification: sendTaskNotifications });
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'reminder.manual_sweep',
      targetType: 'system',
      targetId: 'reminders',
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: stats,
    });
    return stats;
  });

  const auditFn = (actor, action, targetType, targetId, status, ipAddress, userAgent, details) => {
    db.appendAuditLog({
      actorUserId: actor?.id || null,
      actorRole: actor?.access || null,
      action,
      targetType,
      targetId,
      status,
      ipAddress,
      userAgent,
      details,
    });
  };
  registerDiagnosticsRoutes(route, { db, cfg, audit: auditFn });
  registerPresenceRoutes(route, { db, cfg, audit: auditFn });
  registerRecurringTaskRoutes(route, { db, workDb, audit: auditFn, sendTaskNotifications });
  workflowApi = registerTaskWorkflowRoutes(route, {
    db,
    workDb,
    getTaskOrThrow,
    listTaskAttachments,
    listTaskChecklist,
    sendTaskNotifications,
    saveTaskMembers,
    bumpTaskReminderVersion,
  });

  routes.sendTaskNotifications = sendTaskNotifications;
  routes.runIntegrationMonitoringSweep = () => runIntegrationMonitoringSweep(workDb, cfg, { notify: sendTaskNotifications });
  routes.runWebmailInboxSyncSweep = (opts = {}) => runWebmailInboxSyncSweep(db, cfg, { sendNotification: sendTaskNotifications, ...opts });
  routes.cleanupExpiredIncidents = () => cleanupExpiredIncidents(workDb);
  routes.triggerAutoUpdateSweep = triggerAutoUpdateSweep;
  return routes;
}
