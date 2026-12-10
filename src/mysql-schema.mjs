import crypto from 'node:crypto';
import { createEncryptedBackup } from './backup.mjs';
import { utcNowSql } from './db.mjs';
import { mysqlIdentifier } from './mysql-db.mjs';
import { HttpError } from './validation.mjs';

export const MYSQL_WORKSPACE_SCHEMA_VERSION = '010';

/**
 * DDL statements compatible with BOTH MySQL 8.x/9.x and MariaDB 10.2+/11.x (cPanel standard).
 * Uses utf8mb4_unicode_ci, VARCHAR(191) indexed columns, DATETIME DEFAULT CURRENT_TIMESTAMP,
 * InnoDB FKs, and zero SUPER-privilege TRIGGER requirements.
 */
const WORKSPACE_TABLES_DDL = [
  {
    name: 'work_schema_migrations',
    sql: `CREATE TABLE IF NOT EXISTS work_schema_migrations (
      version VARCHAR(32) PRIMARY KEY,
      name VARCHAR(191) NOT NULL,
      checksum VARCHAR(64) NOT NULL,
      applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  },
  {
    name: 'users',
    sql: `CREATE TABLE IF NOT EXISTS users (
      id BIGINT NOT NULL AUTO_INCREMENT,
      name VARCHAR(191) NOT NULL,
      title VARCHAR(191) NOT NULL DEFAULT '',
      email VARCHAR(191) NOT NULL,
      password_hash VARCHAR(255) NOT NULL DEFAULT '!auth-in-control-db',
      access VARCHAR(32) NOT NULL DEFAULT 'employee',
      active TINYINT NOT NULL DEFAULT 1,
      must_change_password TINYINT NOT NULL DEFAULT 0,
      permissions_json TEXT DEFAULT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uq_users_email (email),
      KEY idx_users_access_active (access, active)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  },
  {
    name: 'employee_profiles',
    sql: `CREATE TABLE IF NOT EXISTS employee_profiles (
      user_id BIGINT NOT NULL,
      department VARCHAR(191) NOT NULL DEFAULT '',
      hire_date VARCHAR(32) DEFAULT NULL,
      employment_status VARCHAR(32) NOT NULL DEFAULT 'active',
      phone_enc TEXT,
      address_enc TEXT,
      emergency_contact_enc TEXT,
      national_id_enc TEXT,
      salary_enc TEXT,
      hr_notes_enc TEXT,
      updated_by BIGINT DEFAULT NULL,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id),
      KEY idx_ep_updated_by (updated_by),
      CONSTRAINT fk_ep_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      CONSTRAINT fk_ep_updated_by FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  },
  {
    name: 'projects',
    sql: `CREATE TABLE IF NOT EXISTS projects (
      id BIGINT NOT NULL AUTO_INCREMENT,
      name VARCHAR(191) NOT NULL,
      client VARCHAR(191) NOT NULL DEFAULT '',
      description TEXT NOT NULL,
      status VARCHAR(32) NOT NULL DEFAULT 'planning',
      priority VARCHAR(32) NOT NULL DEFAULT 'medium',
      start_date VARCHAR(32) DEFAULT NULL,
      deadline VARCHAR(32) DEFAULT NULL,
      owner_id BIGINT DEFAULT NULL,
      budget DOUBLE DEFAULT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY idx_projects_name_client_uniq (name, client),
      KEY idx_projects_owner (owner_id),
      CONSTRAINT fk_proj_owner FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  },
  {
    name: 'project_members',
    sql: `CREATE TABLE IF NOT EXISTS project_members (
      project_id BIGINT NOT NULL,
      user_id BIGINT NOT NULL,
      role VARCHAR(32) NOT NULL DEFAULT 'member',
      added_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (project_id, user_id),
      KEY idx_project_members_user (user_id),
      CONSTRAINT fk_pm_project FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
      CONSTRAINT fk_pm_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  },
  {
    name: 'tasks',
    sql: `CREATE TABLE IF NOT EXISTS tasks (
      id BIGINT NOT NULL AUTO_INCREMENT,
      project_id BIGINT NOT NULL,
      title VARCHAR(191) NOT NULL,
      description TEXT NOT NULL,
      status VARCHAR(32) NOT NULL DEFAULT 'todo',
      priority VARCHAR(32) NOT NULL DEFAULT 'medium',
      assignee_id BIGINT DEFAULT NULL,
      due_date VARCHAR(32) DEFAULT NULL,
      estimate DOUBLE DEFAULT NULL,
      created_by BIGINT DEFAULT NULL,
      workflow_type VARCHAR(24) NOT NULL DEFAULT 'task',
      approval_stage VARCHAR(32) NOT NULL DEFAULT 'none',
      manager_id BIGINT DEFAULT NULL,
      director_id BIGINT DEFAULT NULL,
      manager_approved_by BIGINT DEFAULT NULL,
      manager_approved_at DATETIME DEFAULT NULL,
      director_approved_by BIGINT DEFAULT NULL,
      director_approved_at DATETIME DEFAULT NULL,
      approval_note TEXT DEFAULT NULL,
      checklist_total INT NOT NULL DEFAULT 0,
      checklist_done INT NOT NULL DEFAULT 0,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      KEY idx_tasks_project (project_id),
      KEY idx_tasks_assignee (assignee_id),
      KEY idx_tasks_created_by (created_by),
      KEY idx_tasks_approval_stage (approval_stage, manager_id, director_id),
      CONSTRAINT fk_tasks_project FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
      CONSTRAINT fk_tasks_assignee FOREIGN KEY (assignee_id) REFERENCES users(id) ON DELETE SET NULL,
      CONSTRAINT fk_tasks_creator FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL,
      CONSTRAINT fk_tasks_manager FOREIGN KEY (manager_id) REFERENCES users(id) ON DELETE SET NULL,
      CONSTRAINT fk_tasks_director FOREIGN KEY (director_id) REFERENCES users(id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  },
  {
    name: 'task_checklist_items',
    sql: `CREATE TABLE IF NOT EXISTS task_checklist_items (
      id BIGINT NOT NULL AUTO_INCREMENT,
      task_id BIGINT NOT NULL,
      position INT NOT NULL DEFAULT 0,
      title VARCHAR(500) NOT NULL,
      done TINYINT NOT NULL DEFAULT 0,
      checked_by BIGINT DEFAULT NULL,
      checked_at DATETIME DEFAULT NULL,
      created_by BIGINT DEFAULT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      KEY idx_task_checklist_task (task_id, position, id),
      CONSTRAINT fk_tci_task FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
      CONSTRAINT fk_tci_checker FOREIGN KEY (checked_by) REFERENCES users(id) ON DELETE SET NULL,
      CONSTRAINT fk_tci_creator FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    fallbackSql: `CREATE TABLE IF NOT EXISTS task_checklist_items (
      id BIGINT NOT NULL AUTO_INCREMENT,
      task_id BIGINT NOT NULL,
      position INT NOT NULL DEFAULT 0,
      title VARCHAR(500) NOT NULL,
      done TINYINT NOT NULL DEFAULT 0,
      checked_by BIGINT DEFAULT NULL,
      checked_at DATETIME DEFAULT NULL,
      created_by BIGINT DEFAULT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      KEY idx_task_checklist_task (task_id, position, id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  },
  {
    name: 'task_members',
    sql: `CREATE TABLE IF NOT EXISTS task_members (
      task_id BIGINT NOT NULL,
      user_id BIGINT NOT NULL,
      role VARCHAR(32) NOT NULL,
      PRIMARY KEY (task_id, user_id, role),
      KEY idx_task_members_user (user_id),
      CONSTRAINT fk_tm_task FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
      CONSTRAINT fk_tm_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  },
  {
    name: 'comments',
    sql: `CREATE TABLE IF NOT EXISTS comments (
      id BIGINT NOT NULL AUTO_INCREMENT,
      task_id BIGINT NOT NULL,
      user_id BIGINT DEFAULT NULL,
      body TEXT NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      KEY idx_comments_task (task_id),
      KEY idx_comments_user (user_id),
      CONSTRAINT fk_comments_task FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
      CONSTRAINT fk_comments_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  },
  {
    name: 'work_logs',
    sql: `CREATE TABLE IF NOT EXISTS work_logs (
      id BIGINT NOT NULL AUTO_INCREMENT,
      project_id BIGINT NOT NULL,
      task_id BIGINT DEFAULT NULL,
      user_id BIGINT NOT NULL,
      work_date VARCHAR(16) NOT NULL,
      hours DOUBLE NOT NULL,
      description VARCHAR(1000) NOT NULL DEFAULT '',
      billable TINYINT NOT NULL DEFAULT 1,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      KEY idx_work_logs_user_date (user_id, work_date),
      KEY idx_work_logs_project_date (project_id, work_date),
      KEY idx_work_logs_task (task_id),
      CONSTRAINT fk_wl_project FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
      CONSTRAINT fk_wl_task FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE SET NULL,
      CONSTRAINT fk_wl_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  },
  {
    name: 'documents',
    sql: `CREATE TABLE IF NOT EXISTS documents (
      id BIGINT NOT NULL AUTO_INCREMENT,
      uuid VARCHAR(64) NOT NULL,
      scope VARCHAR(32) NOT NULL,
      owner_user_id BIGINT DEFAULT NULL,
      project_id BIGINT DEFAULT NULL,
      task_id BIGINT DEFAULT NULL,
      uploaded_by BIGINT DEFAULT NULL,
      original_name VARCHAR(255) NOT NULL,
      stored_name VARCHAR(255) NOT NULL,
      mime_type VARCHAR(191) NOT NULL,
      size_bytes BIGINT NOT NULL,
      sha256 VARCHAR(64) NOT NULL,
      encrypted TINYINT NOT NULL DEFAULT 1,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uq_docs_uuid (uuid),
      KEY idx_docs_owner (owner_user_id),
      KEY idx_docs_project (project_id),
      KEY idx_docs_task (task_id),
      CONSTRAINT fk_docs_owner FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE CASCADE,
      CONSTRAINT fk_docs_project FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
      CONSTRAINT fk_docs_task FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
      CONSTRAINT fk_docs_uploader FOREIGN KEY (uploaded_by) REFERENCES users(id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  },
  {
    name: 'storage_settings',
    sql: `CREATE TABLE IF NOT EXISTS storage_settings (
      id BIGINT NOT NULL,
      default_max_storage_bytes BIGINT NOT NULL DEFAULT 524288000,
      default_max_file_bytes BIGINT NOT NULL DEFAULT 52428800,
      default_daily_upload_bytes BIGINT NOT NULL DEFAULT 209715200,
      default_daily_download_bytes BIGINT NOT NULL DEFAULT 524288000,
      default_allowed_extensions VARCHAR(512) NOT NULL DEFAULT '.pdf,.png,.jpg,.jpeg,.webp,.txt,.docx,.xlsx,.csv,.zip',
      default_retention_days INT NOT NULL DEFAULT 0,
      hosting_quota_bytes BIGINT DEFAULT NULL,
      warn_pct INT NOT NULL DEFAULT 70,
      notify_pct INT NOT NULL DEFAULT 80,
      block_upload_pct INT NOT NULL DEFAULT 90,
      critical_pct INT NOT NULL DEFAULT 95,
      max_concurrent_transfers INT NOT NULL DEFAULT 4,
      temp_ttl_hours INT NOT NULL DEFAULT 12,
      trash_retention_days INT NOT NULL DEFAULT 30,
      log_retention_days INT NOT NULL DEFAULT 30,
      updated_by BIGINT DEFAULT NULL,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      CONSTRAINT fk_ss_updater FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  },
  {
    name: 'user_storage_quotas',
    sql: `CREATE TABLE IF NOT EXISTS user_storage_quotas (
      user_id BIGINT NOT NULL,
      max_storage_bytes BIGINT DEFAULT NULL,
      max_file_bytes BIGINT DEFAULT NULL,
      daily_upload_bytes BIGINT DEFAULT NULL,
      daily_download_bytes BIGINT DEFAULT NULL,
      allowed_extensions VARCHAR(512) DEFAULT NULL,
      can_upload TINYINT NOT NULL DEFAULT 1,
      can_download TINYINT NOT NULL DEFAULT 1,
      retention_days INT DEFAULT NULL,
      updated_by BIGINT DEFAULT NULL,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id),
      CONSTRAINT fk_usq_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      CONSTRAINT fk_usq_updater FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  },
  {
    name: 'folders',
    sql: `CREATE TABLE IF NOT EXISTS folders (
      id BIGINT NOT NULL AUTO_INCREMENT,
      owner_id BIGINT NOT NULL,
      parent_id BIGINT DEFAULT NULL,
      name VARCHAR(191) NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      KEY idx_folders_owner (owner_id, parent_id),
      CONSTRAINT fk_folders_owner FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE,
      CONSTRAINT fk_folders_parent FOREIGN KEY (parent_id) REFERENCES folders(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  },
  {
    name: 'file_blobs',
    sql: `CREATE TABLE IF NOT EXISTS file_blobs (
      sha256 VARCHAR(64) NOT NULL,
      stored_name VARCHAR(255) NOT NULL,
      size_bytes BIGINT NOT NULL,
      encrypted_bytes BIGINT NOT NULL,
      ref_count BIGINT NOT NULL DEFAULT 1,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (sha256)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  },
  {
    name: 'files',
    sql: `CREATE TABLE IF NOT EXISTS files (
      id BIGINT NOT NULL AUTO_INCREMENT,
      uuid VARCHAR(64) NOT NULL,
      owner_id BIGINT NOT NULL,
      folder_id BIGINT DEFAULT NULL,
      task_id BIGINT DEFAULT NULL,
      project_id BIGINT DEFAULT NULL,
      blob_sha256 VARCHAR(64) NOT NULL,
      original_name VARCHAR(255) NOT NULL,
      mime_type VARCHAR(191) NOT NULL,
      ext VARCHAR(32) NOT NULL,
      size_bytes BIGINT NOT NULL,
      status VARCHAR(32) NOT NULL DEFAULT 'active',
      trashed_at DATETIME DEFAULT NULL,
      expires_at DATETIME DEFAULT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uq_files_uuid (uuid),
      KEY idx_files_owner_status (owner_id, status),
      KEY idx_files_task (task_id),
      KEY idx_files_blob (blob_sha256),
      KEY idx_files_folder (folder_id),
      CONSTRAINT fk_files_owner FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE,
      CONSTRAINT fk_files_folder FOREIGN KEY (folder_id) REFERENCES folders(id) ON DELETE SET NULL,
      CONSTRAINT fk_files_task FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
      CONSTRAINT fk_files_project FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
      CONSTRAINT fk_files_blob FOREIGN KEY (blob_sha256) REFERENCES file_blobs(sha256)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  },
  {
    name: 'file_shares',
    sql: `CREATE TABLE IF NOT EXISTS file_shares (
      id BIGINT NOT NULL AUTO_INCREMENT,
      file_id BIGINT NOT NULL,
      shared_by BIGINT NOT NULL,
      shared_with BIGINT NOT NULL,
      permission VARCHAR(32) NOT NULL DEFAULT 'download',
      note VARCHAR(500) NOT NULL DEFAULT '',
      expires_at DATETIME DEFAULT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uq_file_shares_pair (file_id, shared_with),
      KEY idx_file_shares_target (shared_with),
      CONSTRAINT fk_fs_file FOREIGN KEY (file_id) REFERENCES files(id) ON DELETE CASCADE,
      CONSTRAINT fk_fs_by FOREIGN KEY (shared_by) REFERENCES users(id) ON DELETE CASCADE,
      CONSTRAINT fk_fs_with FOREIGN KEY (shared_with) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  },
  {
    name: 'file_transfer_logs',
    sql: `CREATE TABLE IF NOT EXISTS file_transfer_logs (
      id BIGINT NOT NULL AUTO_INCREMENT,
      user_id BIGINT NOT NULL,
      file_id BIGINT DEFAULT NULL,
      direction VARCHAR(16) NOT NULL,
      bytes BIGINT NOT NULL DEFAULT 0,
      status VARCHAR(32) NOT NULL DEFAULT 'completed',
      error_reason VARCHAR(255) NOT NULL DEFAULT '',
      ip_address VARCHAR(100) NOT NULL DEFAULT '',
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      KEY idx_ftl_user_dir (user_id, direction, created_at),
      CONSTRAINT fk_ftl_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      CONSTRAINT fk_ftl_file FOREIGN KEY (file_id) REFERENCES files(id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  },
  {
    name: 'upload_reservations',
    sql: `CREATE TABLE IF NOT EXISTS upload_reservations (
      reservation_id VARCHAR(64) NOT NULL,
      user_id BIGINT NOT NULL,
      reserved_bytes BIGINT NOT NULL,
      temp_path VARCHAR(512) NOT NULL DEFAULT '',
      expires_at BIGINT NOT NULL,
      created_at BIGINT NOT NULL,
      PRIMARY KEY (reservation_id),
      KEY idx_ur_user (user_id, expires_at),
      CONSTRAINT fk_ur_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  },
  {
    name: 'storage_alerts',
    sql: `CREATE TABLE IF NOT EXISTS storage_alerts (
      id BIGINT NOT NULL AUTO_INCREMENT,
      level VARCHAR(32) NOT NULL,
      used_pct DOUBLE NOT NULL,
      message VARCHAR(500) NOT NULL,
      acknowledged TINYINT NOT NULL DEFAULT 0,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  },
  {
    name: 'notification_preferences',
    sql: `CREATE TABLE IF NOT EXISTS notification_preferences (
      user_id BIGINT NOT NULL,
      enabled TINYINT NOT NULL DEFAULT 1,
      notify_assigned TINYINT NOT NULL DEFAULT 1,
      notify_updated TINYINT NOT NULL DEFAULT 1,
      mobile_push_token VARCHAR(255) DEFAULT NULL,
      mobile_platform VARCHAR(32) DEFAULT NULL,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id),
      CONSTRAINT fk_np_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  },
  {
    name: 'notifications',
    sql: `CREATE TABLE IF NOT EXISTS notifications (
      id BIGINT NOT NULL AUTO_INCREMENT,
      user_id BIGINT NOT NULL,
      type VARCHAR(48) NOT NULL,
      title VARCHAR(191) NOT NULL,
      body TEXT NOT NULL,
      task_id BIGINT DEFAULT NULL,
      project_id BIGINT DEFAULT NULL,
      actor_user_id BIGINT DEFAULT NULL,
      read_at DATETIME DEFAULT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      KEY idx_notifications_user_unread (user_id, read_at, id),
      CONSTRAINT fk_notif_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      CONSTRAINT fk_notif_task FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
      CONSTRAINT fk_notif_project FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
      CONSTRAINT fk_notif_actor FOREIGN KEY (actor_user_id) REFERENCES users(id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  },
  {
    name: 'user_preferences',
    sql: `CREATE TABLE IF NOT EXISTS user_preferences (
      user_id BIGINT NOT NULL,
      prefs_json TEXT NOT NULL,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id),
      CONSTRAINT fk_uprefs_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  },
  {
    name: 'user_avatars',
    sql: `CREATE TABLE IF NOT EXISTS user_avatars (
      user_id BIGINT NOT NULL,
      mime VARCHAR(32) NOT NULL,
      data_b64 MEDIUMTEXT NOT NULL,
      version INT NOT NULL DEFAULT 1,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id),
      CONSTRAINT fk_uavatar_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  },
];

/**
 * Additive upgrade of an already initialized workspace (new tables only, CREATE TABLE IF NOT EXISTS), run once per
 * process on the first connection. Returns the schema version when it ran, null when nothing had to change.
 */
export function upgradeMysqlWorkspace(wdb) {
  let current;
  let tasksReady = false;
  let checklistReady = false;
  try {
    current = wdb.get('SELECT version FROM work_schema_migrations WHERE version = ?', MYSQL_WORKSPACE_SCHEMA_VERSION);
    const cols = new Set(
      wdb.raw.query(
        "SELECT COLUMN_NAME AS name FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'tasks'"
      ).map(r => String(r.name ?? r.COLUMN_NAME ?? '').toLowerCase())
    );
    tasksReady = TASK_APPROVAL_COLUMNS.every(([name]) => cols.has(name));
    checklistReady = wdb.raw.query(
      "SELECT 1 AS ok FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'task_checklist_items'"
    ).length > 0;
  } catch {
    return null; // never initialized: the setup wizard creates the full schema
  }
  if (current && tasksReady && checklistReady) return null;
  return initializeMysqlWorkspace(wdb, wdb.raw.config?.database || '', { skipForeignKeyAudit: true }).schemaVersion;
}

const TASK_APPROVAL_COLUMNS = [
  ['workflow_type', "VARCHAR(24) NOT NULL DEFAULT 'task'"],
  ['approval_stage', "VARCHAR(32) NOT NULL DEFAULT 'none'"],
  ['manager_id', 'BIGINT DEFAULT NULL'],
  ['director_id', 'BIGINT DEFAULT NULL'],
  ['manager_approved_by', 'BIGINT DEFAULT NULL'],
  ['manager_approved_at', 'DATETIME DEFAULT NULL'],
  ['director_approved_by', 'BIGINT DEFAULT NULL'],
  ['director_approved_at', 'DATETIME DEFAULT NULL'],
  ['approval_note', 'TEXT DEFAULT NULL'],
  ['checklist_total', 'INT NOT NULL DEFAULT 0'],
  ['checklist_done', 'INT NOT NULL DEFAULT 0'],
];

const MYSQL_DATETIME_COLS = new Set([
  'created_at', 'updated_at', 'added_at', 'trashed_at', 'expires_at', 'read_at',
  'manager_approved_at', 'director_approved_at', 'checked_at',
]);

export function normalizeMysqlDatetime(val) {
  if (val === undefined || val === null || val === '') return null;
  const s = String(val).trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) return s;
  const iso = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?$/i.exec(s);
  if (iso) return `${iso[1]} ${iso[2]}`;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return `${s} 00:00:00`;
  const parsed = new Date(s);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toISOString().slice(0, 19).replace('T', ' ');
  }
  return s;
}

export function sortFoldersParentFirst(rows) {
  if (!Array.isArray(rows) || rows.length <= 1) return rows || [];
  const remaining = new Map(rows.map(r => [r.id, r]));
  const inserted = new Set();
  const ordered = [];
  let progressed = true;
  while (remaining.size && progressed) {
    progressed = false;
    for (const [id, r] of remaining) {
      if (r.parent_id == null || inserted.has(r.parent_id) || !remaining.has(r.parent_id)) {
        ordered.push(r);
        inserted.add(id);
        remaining.delete(id);
        progressed = true;
      }
    }
  }
  for (const r of remaining.values()) ordered.push(r);
  return ordered;
}

export function initializeMysqlWorkspace(wdb, databaseName = '', { skipForeignKeyAudit = false } = {}) {
  const lockName = 'smarttech-ws-' + crypto.createHash('sha256').update(String(databaseName || 'default')).digest('hex').slice(0, 24);
  let lockAcquired = false;
  try {
    const lockRow = wdb.raw.query('SELECT GET_LOCK(?, 8) AS acquired', [lockName])[0];
    const acquired = lockRow?.acquired === null || lockRow?.acquired === undefined ? null : Number(lockRow.acquired);
    if (acquired === 0) {
      throw new HttpError(409, 'Другая инициализация MySQL/MariaDB уже выполняется');
    }
    lockAcquired = acquired === 1;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    lockAcquired = false;
  }
  try {
    let createdOrVerified = 0;
    for (const tbl of WORKSPACE_TABLES_DDL) {
      try {
        wdb.raw.query(tbl.sql);
      } catch (err) {
        if (tbl.fallbackSql && (err?.errno === 1005 || err?.errno === 150 || err?.errno === 1215 || err?.errno === 1142 || /foreign key|ER_CANT_CREATE_TABLE|errno:\s*150/i.test(String(err?.message || '')))) {
          wdb.raw.query(tbl.fallbackSql);
        } else {
          throw err;
        }
      }
      createdOrVerified++;
    }
    // Ensure additive columns exist on pre-existing MySQL/MariaDB tasks tables from v1.4/v1.5
    const existingTaskCols = new Set(
      wdb.raw.query(
        "SELECT COLUMN_NAME AS name FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'tasks'"
      ).map(r => String(r.name ?? r.COLUMN_NAME ?? '').toLowerCase())
    );
    let addedTaskCol = false;
    for (const [colName, colDef] of TASK_APPROVAL_COLUMNS) {
      if (!existingTaskCols.has(colName)) {
        try {
          wdb.raw.query(`ALTER TABLE tasks ADD COLUMN ${mysqlIdentifier(colName)} ${colDef}`);
          addedTaskCol = true;
        } catch (err) {
          if (err?.errno !== 1060 && err?.code !== 'ER_DUP_FIELDNAME') throw err;
        }
      }
    }
    if (addedTaskCol) {
      try {
        wdb.raw.query('CREATE INDEX idx_tasks_approval_stage ON tasks (approval_stage, manager_id, director_id)');
      } catch { /* ignore if index already exists or non-critical */ }
    }
    wdb.raw.query('INSERT IGNORE INTO storage_settings (id) VALUES (1)');

    if (!skipForeignKeyAudit) {
      const fkErrors = wdb.raw.foreignKeyErrors();
      if (fkErrors.length) {
        throw new HttpError(400, `Проверка внешних ключей MySQL не пройдена: ${fkErrors.map(e => e.table).join(', ')}`);
      }
    }

    const checksum = crypto.createHash('sha256').update(WORKSPACE_TABLES_DDL.map(t => t.sql).join('\n')).digest('hex');
    const applied = wdb.get('SELECT checksum FROM work_schema_migrations WHERE version = ?', MYSQL_WORKSPACE_SCHEMA_VERSION);
    if (!applied) {
      wdb.run(
        'INSERT INTO work_schema_migrations (version, name, checksum) VALUES (?, ?, ?)',
        MYSQL_WORKSPACE_SCHEMA_VERSION,
        `${MYSQL_WORKSPACE_SCHEMA_VERSION}_workspace_baseline.sql`,
        checksum
      );
    }
    return {
      ok: true,
      schemaVersion: MYSQL_WORKSPACE_SCHEMA_VERSION,
      tablesCount: createdOrVerified,
      serverVersion: wdb.raw.serverVersion || '',
    };
  } finally {
    if (lockAcquired) {
      try { wdb.raw.query('SELECT RELEASE_LOCK(?)', [lockName]); } catch { /* ignore */ }
    }
  }
}

const MIGRATION_SPECS = [
  {
    table: 'users',
    pk: ['id'],
    autoInc: true,
    cols: ['id', 'name', 'title', 'email', 'access', 'active', 'must_change_password', 'permissions_json', 'created_at', 'updated_at'],
    readSql: 'SELECT id, name, title, email, access, active, must_change_password, permissions_json, created_at, updated_at FROM users ORDER BY id',
    mapRow: r => [r.id, r.name, r.title ?? '', r.email, '!auth-in-control-db', r.access, r.active ?? 1, r.must_change_password ?? 0, r.permissions_json ?? null, r.created_at, r.updated_at],
    insertCols: ['id', 'name', 'title', 'email', 'password_hash', 'access', 'active', 'must_change_password', 'permissions_json', 'created_at', 'updated_at'],
    updateCols: ['name', 'title', 'email', 'access', 'active', 'must_change_password', 'permissions_json', 'updated_at'],
  },
  {
    table: 'employee_profiles',
    pk: ['user_id'],
    cols: ['user_id', 'department', 'hire_date', 'employment_status', 'phone_enc', 'address_enc', 'emergency_contact_enc', 'national_id_enc', 'salary_enc', 'hr_notes_enc', 'updated_by', 'updated_at'],
  },
  {
    table: 'projects',
    pk: ['id'],
    autoInc: true,
    cols: ['id', 'name', 'client', 'description', 'status', 'priority', 'start_date', 'deadline', 'owner_id', 'budget', 'created_at', 'updated_at'],
  },
  {
    table: 'project_members',
    pk: ['project_id', 'user_id'],
    cols: ['project_id', 'user_id', 'role', 'added_at'],
  },
  {
    table: 'tasks',
    pk: ['id'],
    autoInc: true,
    cols: [
      'id', 'project_id', 'title', 'description', 'status', 'priority', 'assignee_id', 'due_date', 'estimate',
      'created_by', 'workflow_type', 'approval_stage', 'manager_id', 'director_id', 'manager_approved_by',
      'manager_approved_at', 'director_approved_by', 'director_approved_at', 'approval_note', 'checklist_total',
      'checklist_done', 'created_at', 'updated_at',
    ],
  },
  {
    table: 'task_checklist_items',
    pk: ['id'],
    autoInc: true,
    cols: ['id', 'task_id', 'position', 'title', 'done', 'checked_by', 'checked_at', 'created_by', 'created_at'],
  },
  {
    table: 'task_members',
    pk: ['task_id', 'user_id', 'role'],
    cols: ['task_id', 'user_id', 'role'],
  },
  {
    table: 'comments',
    pk: ['id'],
    autoInc: true,
    cols: ['id', 'task_id', 'user_id', 'body', 'created_at'],
  },
  {
    table: 'work_logs',
    pk: ['id'],
    autoInc: true,
    cols: ['id', 'project_id', 'task_id', 'user_id', 'work_date', 'hours', 'description', 'billable', 'created_at', 'updated_at'],
  },
  {
    table: 'documents',
    pk: ['id'],
    autoInc: true,
    cols: ['id', 'uuid', 'scope', 'owner_user_id', 'project_id', 'task_id', 'uploaded_by', 'original_name', 'stored_name', 'mime_type', 'size_bytes', 'sha256', 'encrypted', 'created_at'],
  },
  {
    table: 'storage_settings',
    pk: ['id'],
    cols: ['id', 'default_max_storage_bytes', 'default_max_file_bytes', 'default_daily_upload_bytes', 'default_daily_download_bytes', 'default_allowed_extensions', 'default_retention_days', 'hosting_quota_bytes', 'warn_pct', 'notify_pct', 'block_upload_pct', 'critical_pct', 'max_concurrent_transfers', 'temp_ttl_hours', 'trash_retention_days', 'log_retention_days', 'updated_by', 'updated_at'],
  },
  {
    table: 'user_storage_quotas',
    pk: ['user_id'],
    cols: ['user_id', 'max_storage_bytes', 'max_file_bytes', 'daily_upload_bytes', 'daily_download_bytes', 'allowed_extensions', 'can_upload', 'can_download', 'retention_days', 'updated_by', 'updated_at'],
  },
  {
    table: 'folders',
    pk: ['id'],
    autoInc: true,
    cols: ['id', 'owner_id', 'parent_id', 'name', 'created_at'],
    sortRows: sortFoldersParentFirst,
  },
  {
    table: 'file_blobs',
    pk: ['sha256'],
    cols: ['sha256', 'stored_name', 'size_bytes', 'encrypted_bytes', 'ref_count', 'created_at'],
  },
  {
    table: 'files',
    pk: ['id'],
    autoInc: true,
    cols: ['id', 'uuid', 'owner_id', 'folder_id', 'task_id', 'project_id', 'blob_sha256', 'original_name', 'mime_type', 'ext', 'size_bytes', 'status', 'trashed_at', 'expires_at', 'created_at', 'updated_at'],
  },
  {
    table: 'file_shares',
    pk: ['id'],
    autoInc: true,
    cols: ['id', 'file_id', 'shared_by', 'shared_with', 'permission', 'note', 'expires_at', 'created_at'],
  },
  {
    table: 'file_transfer_logs',
    pk: ['id'],
    autoInc: true,
    cols: ['id', 'user_id', 'file_id', 'direction', 'bytes', 'status', 'error_reason', 'ip_address', 'created_at'],
  },
  {
    table: 'storage_alerts',
    pk: ['id'],
    autoInc: true,
    cols: ['id', 'level', 'used_pct', 'message', 'acknowledged', 'created_at'],
  },
  {
    table: 'notification_preferences',
    pk: ['user_id'],
    cols: ['user_id', 'enabled', 'notify_assigned', 'notify_updated', 'mobile_push_token', 'mobile_platform', 'updated_at'],
  },
  {
    table: 'notifications',
    pk: ['id'],
    autoInc: true,
    cols: ['id', 'user_id', 'type', 'title', 'body', 'task_id', 'project_id', 'actor_user_id', 'read_at', 'created_at'],
  },
  {
    table: 'user_preferences',
    pk: ['user_id'],
    cols: ['user_id', 'prefs_json', 'updated_at'],
  },
  {
    table: 'user_avatars',
    pk: ['user_id'],
    cols: ['user_id', 'mime', 'data_b64', 'version', 'updated_at'],
  },
];

function sqliteTableExists(db, name) {
  return Boolean(db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name));
}

export function migrateSqliteToMysql(controlDb, wdb, cfg) {
  const integrity = controlDb.get('PRAGMA integrity_check')?.integrity_check;
  if (integrity !== 'ok') throw new Error('SQLite integrity_check failed before migration');
  if (controlDb.get('PRAGMA foreign_key_check')) throw new Error('SQLite foreign_key_check failed before migration');

  let backupFile = null;
  const userCount = sqliteTableExists(controlDb, 'users') ? (controlDb.get('SELECT COUNT(*) AS n FROM users')?.n || 0) : 0;
  if (userCount > 0 && cfg.backupKey) {
    const bk = createEncryptedBackup(controlDb, cfg, { kind: 'pre_migrate', verifyAfter: true });
    if (!bk.verified) throw new Error('Pre-migration encrypted backup verification failed');
    backupFile = bk.filePath;
  }

  const initRes = initializeMysqlWorkspace(wdb, wdb.raw.config?.database || '');
  const summary = {};

  const autoIncTables = [];
  wdb.tx(() => {
    for (const spec of MIGRATION_SPECS) {
      if (!sqliteTableExists(controlDb, spec.table)) {
        summary[spec.table] = { sourceRows: 0, migratedRows: 0, targetRows: 0 };
        continue;
      }
      const cols = spec.insertCols || spec.cols;
      const readSql = spec.readSql || `SELECT ${spec.cols.join(', ')} FROM ${spec.table}`;
      const rawRows = controlDb.all(readSql);
      const rows = spec.sortRows ? spec.sortRows(rawRows) : rawRows;
      const qCols = cols.map(c => mysqlIdentifier(c)).join(', ');
      const placeholders = cols.map(() => '?').join(', ');
      const updateCols = spec.updateCols || cols.filter(c => !spec.pk.includes(c));
      const upsertClause = updateCols.length
        ? 'ON DUPLICATE KEY UPDATE ' + updateCols.map(c => `${mysqlIdentifier(c)} = VALUES(${mysqlIdentifier(c)})`).join(', ')
        : `ON DUPLICATE KEY UPDATE ${mysqlIdentifier(spec.pk[0])} = VALUES(${mysqlIdentifier(spec.pk[0])})`;
      const sql = `INSERT INTO ${mysqlIdentifier(spec.table)} (${qCols}) VALUES (${placeholders}) ${upsertClause}`;

      for (const r of rows) {
        const rawVals = spec.mapRow ? spec.mapRow(r) : cols.map(c => (r[c] === undefined ? null : r[c]));
        const vals = rawVals.map((v, idx) => (MYSQL_DATETIME_COLS.has(cols[idx]) ? normalizeMysqlDatetime(v) : v));
        wdb.run(sql, ...vals);
      }

      if (spec.autoInc) autoIncTables.push(spec.table);

      const targetCount = wdb.get(`SELECT COUNT(*) AS n FROM ${mysqlIdentifier(spec.table)}`)?.n || 0;
      if (targetCount < rows.length) {
        throw new HttpError(500, `Ошибка проверки миграции таблицы ${spec.table}: ожидалось >= ${rows.length}, получено ${targetCount}`);
      }
      summary[spec.table] = { sourceRows: rows.length, migratedRows: rows.length, targetRows: targetCount };
    }
  });

  // Sync AUTO_INCREMENT outside transaction so MySQL DDL implicit commit cannot split data inserts
  for (const tbl of autoIncTables) {
    const maxId = wdb.get(`SELECT COALESCE(MAX(id), 0) AS m FROM ${mysqlIdentifier(tbl)}`)?.m || 0;
    wdb.raw.query(`ALTER TABLE ${mysqlIdentifier(tbl)} AUTO_INCREMENT = ${Number(maxId) + 1}`);
  }

  const fkErrors = wdb.raw.foreignKeyErrors();
  if (fkErrors.length) {
    throw new HttpError(400, `Нарушение внешних ключей MySQL после миграции: ${fkErrors.map(e => e.table).join(', ')}`);
  }

  // Record completion cleanly in local controlDb without removing any SQLite data
  const nowSql = utcNowSql();
  if (sqliteTableExists(controlDb, 'system_settings')) {
    controlDb.run(
      `UPDATE system_settings
       SET mysql_initialized_at = COALESCE(mysql_initialized_at, ?),
           mysql_schema_version = ?,
           mysql_server_version = ?,
           last_migrated_at = ?,
           last_migration_summary = ?,
           updated_at = ?
       WHERE id = 1`,
      nowSql,
      initRes.schemaVersion,
      initRes.serverVersion || '',
      nowSql,
      JSON.stringify(summary),
      nowSql
    );
  }

  return {
    ok: true,
    backupFile,
    schemaVersion: initRes.schemaVersion,
    serverVersion: initRes.serverVersion,
    summary,
  };
}
