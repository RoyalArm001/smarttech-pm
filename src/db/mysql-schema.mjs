import fs from 'node:fs';
import path from 'node:path';
import { MIGRATIONS_DIR } from '../core/config.mjs';
import { sha256Hex } from '../auth/crypto.mjs';
import { mysqlIdentifier } from './mysql-db.mjs';

export const MYSQL_SCHEMA_VERSION = '037';
export const MYSQL_WORKSPACE_SCHEMA_VERSION = MYSQL_SCHEMA_VERSION;

export function normalizeMysqlDatetime(val) {
  if (val === undefined || val === null || val === '') return null;
  if (val instanceof Date) {
    if (Number.isNaN(val.getTime())) return null;
    return val.toISOString().slice(0, 19).replace('T', ' ');
  }
  const s = String(val).trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) return s;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return `${s} 00:00:00`;
  const parsed = new Date(s);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toISOString().slice(0, 19).replace('T', ' ');
  }
  return s.slice(0, 19).replace('T', ' ');
}

export function sortFoldersParentFirst(rows) {
  const byId = new Map(rows.map(r => [r.id, r]));
  const remaining = new Map(rows.map(r => [r.id, r]));
  const ordered = [];
  let progressed = true;
  while (remaining.size && progressed) {
    progressed = false;
    for (const [id, row] of [...remaining.entries()]) {
      const pid = row.parent_id;
      if (!pid || pid === id || !remaining.has(pid)) {
        ordered.push(pid === id || (pid && !byId.has(pid)) ? { ...row, parent_id: null } : row);
        remaining.delete(id);
        progressed = true;
      }
    }
  }
  for (const row of remaining.values()) {
    ordered.push({ ...row, parent_id: null });
  }
  return ordered;
}

/**
 * Complete unified MySQL/MariaDB schema (v012).
 * Compatible with both MySQL 8.0/8.4 and MariaDB 10.2–11.4+ on cPanel (InnoDB, utf8mb4_unicode_ci,
 * index prefixes <= 191 chars, no TEXT column defaults, no triggers requiring SUPER).
 */
export const UNIFIED_TABLES_DDL = [
  `CREATE TABLE IF NOT EXISTS schema_migrations (
    version VARCHAR(32) NOT NULL PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    checksum VARCHAR(64) NOT NULL DEFAULT '',
    applied_at VARCHAR(40) NOT NULL DEFAULT ''
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS work_schema_migrations (
    version VARCHAR(32) NOT NULL PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    checksum VARCHAR(64) NOT NULL DEFAULT '',
    applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS users (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    title VARCHAR(255) NOT NULL DEFAULT '',
    email VARCHAR(191) NOT NULL UNIQUE,
    password_hash VARCHAR(255) NOT NULL,
    access VARCHAR(32) NOT NULL DEFAULT 'employee',
    active TINYINT NOT NULL DEFAULT 1,
    failed_login_attempts INT NOT NULL DEFAULT 0,
    locked_until BIGINT NULL DEFAULT NULL,
    must_change_password TINYINT NOT NULL DEFAULT 0,
    password_changed_at DATETIME NULL DEFAULT NULL,
    mfa_enabled TINYINT NOT NULL DEFAULT 0,
    mfa_secret_enc TEXT NULL,
    mfa_pending_secret_enc TEXT NULL,
    mfa_pending_expires_at BIGINT NULL DEFAULT NULL,
    mfa_last_used_step BIGINT NULL DEFAULT NULL,
    permissions_json MEDIUMTEXT NULL,
    gender VARCHAR(16) NOT NULL DEFAULT 'unspecified',
    nationality VARCHAR(8) NOT NULL DEFAULT '',
    preferred_language VARCHAR(8) NOT NULL DEFAULT '',
    invite_status VARCHAR(24) NOT NULL DEFAULT '',
    invite_lang VARCHAR(8) NOT NULL DEFAULT '',
    invite_sent_at DATETIME NULL DEFAULT NULL,
    invite_error VARCHAR(255) NOT NULL DEFAULT '',
    account_status VARCHAR(24) NOT NULL DEFAULT 'active',
    activated_at DATETIME NULL DEFAULT NULL,
    deleted_at DATETIME NULL DEFAULT NULL,
    deleted_by BIGINT NULL DEFAULT NULL,
    original_email VARCHAR(191) NULL DEFAULT NULL,
    position_id BIGINT NULL DEFAULT NULL,
    department_id BIGINT NULL DEFAULT NULL,
    department VARCHAR(120) NOT NULL DEFAULT '',
    manager_id BIGINT NULL DEFAULT NULL,
    director_id BIGINT NULL DEFAULT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_users_deleted_at (deleted_at),
    KEY idx_users_account_status (account_status),
    KEY idx_users_position (position_id),
    KEY idx_users_department_id (department_id),
    KEY idx_users_manager (manager_id),
    KEY idx_users_director (director_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS sessions (
    id VARCHAR(64) NOT NULL PRIMARY KEY,
    token_hash CHAR(64) NOT NULL UNIQUE,
    token_family VARCHAR(64) NOT NULL DEFAULT '',
    refresh_token_hash CHAR(64) NULL DEFAULT NULL UNIQUE,
    prev_refresh_hash CHAR(64) NULL DEFAULT NULL,
    user_id BIGINT NOT NULL,
    client_type VARCHAR(16) NOT NULL DEFAULT 'web',
    ip_address VARCHAR(128) NOT NULL DEFAULT '',
    user_agent VARCHAR(512) NOT NULL DEFAULT '',
    created_at BIGINT NOT NULL,
    last_used_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL,
    refresh_expires_at BIGINT NULL DEFAULT NULL,
    revoked_at BIGINT NULL DEFAULT NULL,
    revoked_reason VARCHAR(64) NULL DEFAULT NULL,
    mfa_restricted TINYINT NOT NULL DEFAULT 0,
    KEY idx_sessions_user (user_id),
    KEY idx_sessions_family (token_family),
    KEY idx_sessions_prev_refresh (prev_refresh_hash),
    KEY idx_sessions_expires (expires_at),
    CONSTRAINT fk_sessions_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS mfa_recovery_codes (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    user_id BIGINT NOT NULL,
    code_hash CHAR(64) NOT NULL,
    used_at BIGINT NULL DEFAULT NULL,
    created_at BIGINT NOT NULL,
    KEY idx_mfa_rc_user (user_id),
    KEY idx_mfa_rc_lookup (user_id, code_hash),
    CONSTRAINT fk_mfa_rc_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS mfa_challenges (
    challenge_id VARCHAR(96) NOT NULL PRIMARY KEY,
    user_id BIGINT NOT NULL,
    client_type VARCHAR(16) NOT NULL DEFAULT 'web',
    ip_address VARCHAR(128) NOT NULL DEFAULT '',
    attempts INT NOT NULL DEFAULT 0,
    expires_at BIGINT NOT NULL,
    consumed_at BIGINT NULL DEFAULT NULL,
    KEY idx_mfa_chal_user (user_id),
    KEY idx_mfa_chal_exp (expires_at),
    CONSTRAINT fk_mfa_chal_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS password_resets (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    user_id BIGINT NOT NULL,
    token_hash CHAR(64) NOT NULL UNIQUE,
    requested_by_ip VARCHAR(128) NOT NULL DEFAULT '',
    requested_by_user_id BIGINT NULL DEFAULT NULL,
    expires_at BIGINT NOT NULL,
    used_at BIGINT NULL DEFAULT NULL,
    created_at BIGINT NOT NULL,
    KEY idx_pwreset_user (user_id),
    KEY idx_pwreset_exp (expires_at),
    CONSTRAINT fk_pwreset_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    CONSTRAINT fk_pwreset_actor FOREIGN KEY (requested_by_user_id) REFERENCES users(id) ON DELETE SET NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS account_activations (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    user_id BIGINT NOT NULL,
    token_hash CHAR(64) NOT NULL UNIQUE,
    created_by BIGINT NULL DEFAULT NULL,
    expires_at BIGINT NOT NULL,
    used_at BIGINT NULL DEFAULT NULL,
    revoked_at BIGINT NULL DEFAULT NULL,
    created_at BIGINT NOT NULL,
    KEY idx_act_user (user_id),
    KEY idx_act_exp (expires_at),
    CONSTRAINT fk_act_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    CONSTRAINT fk_act_actor FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS login_rate_limits (
    bucket_key VARCHAR(191) NOT NULL PRIMARY KEY,
    attempts INT NOT NULL DEFAULT 0,
    first_attempt_at BIGINT NOT NULL,
    blocked_until BIGINT NULL DEFAULT NULL,
    updated_at BIGINT NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS trusted_devices (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    user_id BIGINT NOT NULL,
    token_hash CHAR(64) NOT NULL UNIQUE,
    created_at BIGINT NOT NULL,
    last_used_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL,
    KEY idx_td_user (user_id),
    CONSTRAINT fk_td_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS security_notifications (
    user_id BIGINT NOT NULL,
    kind VARCHAR(64) NOT NULL,
    last_sent_at BIGINT NOT NULL,
    PRIMARY KEY (user_id, kind),
    CONSTRAINT fk_secnotif_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS audit_logs (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    ts VARCHAR(48) NOT NULL,
    actor_user_id BIGINT NULL DEFAULT NULL,
    actor_role VARCHAR(32) NULL DEFAULT NULL,
    action VARCHAR(128) NOT NULL,
    target_type VARCHAR(64) NULL DEFAULT NULL,
    target_id VARCHAR(128) NULL DEFAULT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'success',
    ip_address VARCHAR(128) NULL DEFAULT NULL,
    user_agent VARCHAR(512) NULL DEFAULT NULL,
    details_json MEDIUMTEXT NULL,
    prev_hash CHAR(64) NOT NULL DEFAULT '',
    entry_hash CHAR(64) NOT NULL DEFAULT '',
    KEY idx_audit_ts (ts),
    KEY idx_audit_actor (actor_user_id),
    KEY idx_audit_action (action)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS system_settings (
    id INT NOT NULL PRIMARY KEY,
    db_mode VARCHAR(32) NOT NULL DEFAULT 'mysql_only',
    mysql_host VARCHAR(191) NOT NULL DEFAULT 'localhost',
    mysql_port INT NOT NULL DEFAULT 3306,
    mysql_database VARCHAR(128) NOT NULL DEFAULT '',
    mysql_user VARCHAR(128) NOT NULL DEFAULT '',
    mysql_password_enc TEXT NULL,
    mysql_ssl_ca TEXT NULL,
    mysql_server_version VARCHAR(128) NOT NULL DEFAULT '',
    mysql_initialized_at DATETIME NULL DEFAULT NULL,
    mysql_schema_version VARCHAR(32) NOT NULL DEFAULT '',
    last_migrated_at DATETIME NULL DEFAULT NULL,
    last_migration_summary MEDIUMTEXT NULL,
    setup_completed_at DATETIME NULL DEFAULT NULL,
    setup_locked TINYINT NOT NULL DEFAULT 0,
    google_client_id VARCHAR(255) NOT NULL DEFAULT '',
    google_client_secret_enc TEXT NULL,
    google_api_key VARCHAR(255) NOT NULL DEFAULT '',
    google_app_id VARCHAR(128) NOT NULL DEFAULT '',
    google_redirect_uri VARCHAR(512) NOT NULL DEFAULT '',
    vapid_public_key VARCHAR(255) NOT NULL DEFAULT '',
    vapid_private_key_enc TEXT NULL,
    vapid_subject VARCHAR(255) NOT NULL DEFAULT '',
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS backup_history (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    backup_id VARCHAR(128) NOT NULL UNIQUE,
    kind VARCHAR(32) NOT NULL,
    file_path VARCHAR(512) NOT NULL,
    sha256 CHAR(64) NOT NULL,
    size_bytes BIGINT NOT NULL,
    encrypted TINYINT NOT NULL DEFAULT 1,
    verified TINYINT NOT NULL DEFAULT 0,
    schema_version VARCHAR(32) NOT NULL DEFAULT '12',
    created_by BIGINT NULL DEFAULT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    verified_at DATETIME NULL DEFAULT NULL,
    format VARCHAR(32) NOT NULL DEFAULT 'sqlite_enc_v1',
    notes VARCHAR(500) NOT NULL DEFAULT '',
    KEY idx_bk_kind (kind, created_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS system_updates (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    update_id VARCHAR(128) NOT NULL UNIQUE,
    from_version VARCHAR(32) NULL DEFAULT NULL,
    to_version VARCHAR(32) NULL DEFAULT NULL,
    git_commit VARCHAR(64) NULL DEFAULT NULL,
    release_sha256 CHAR(64) NULL DEFAULT NULL,
    backup_id VARCHAR(128) NULL DEFAULT NULL,
    status VARCHAR(32) NOT NULL,
    initiated_by BIGINT NULL DEFAULT NULL,
    started_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    finished_at DATETIME NULL DEFAULT NULL,
    notes MEDIUMTEXT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS user_integrations (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    user_id BIGINT NOT NULL,
    provider VARCHAR(40) NOT NULL,
    base_url VARCHAR(191) NOT NULL DEFAULT '',
    auth_type VARCHAR(40) NOT NULL DEFAULT 'oauth2',
    account_id VARCHAR(128) NOT NULL DEFAULT '',
    login_name VARCHAR(128) NOT NULL DEFAULT '',
    account_email VARCHAR(191) NOT NULL DEFAULT '',
    account_name VARCHAR(255) NOT NULL DEFAULT '',
    access_secret_enc TEXT NULL,
    refresh_secret_enc TEXT NULL,
    token_expires_at DATETIME NULL DEFAULT NULL,
    scopes_json MEDIUMTEXT NULL,
    capabilities_json MEDIUMTEXT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'connected',
    files_status VARCHAR(32) NOT NULL DEFAULT 'unknown',
    talk_status VARCHAR(32) NOT NULL DEFAULT 'unknown',
    last_error VARCHAR(512) NOT NULL DEFAULT '',
    last_checked_at DATETIME NULL DEFAULT NULL,
    last_attempt_at DATETIME NULL DEFAULT NULL,
    last_sync_at DATETIME NULL DEFAULT NULL,
    error_count INT NOT NULL DEFAULT 0,
    consecutive_failures INT NOT NULL DEFAULT 0,
    next_retry_after DATETIME NULL DEFAULT NULL,
    connected_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_ui_user_provider (user_id, provider),
    KEY idx_user_integrations_provider_account (provider, base_url(128), account_id),
    CONSTRAINT fk_ui_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS integration_oauth_states (
    state_hash CHAR(64) NOT NULL PRIMARY KEY,
    user_id BIGINT NOT NULL,
    provider VARCHAR(40) NOT NULL,
    base_url VARCHAR(255) NOT NULL DEFAULT '',
    redirect_uri VARCHAR(512) NOT NULL DEFAULT '',
    payload_enc MEDIUMTEXT NOT NULL,
    expires_at DATETIME NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_ios_expires (expires_at),
    KEY idx_ios_user (user_id, provider),
    CONSTRAINT fk_ios_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS employee_profiles (
    user_id BIGINT NOT NULL PRIMARY KEY,
    department VARCHAR(120) NOT NULL DEFAULT '',
    hire_date VARCHAR(20) NULL DEFAULT NULL,
    employment_status VARCHAR(32) NOT NULL DEFAULT 'active',
    phone_enc TEXT NULL,
    address_enc TEXT NULL,
    national_id_enc TEXT NULL,
    emergency_contact_enc TEXT NULL,
    salary_enc TEXT NULL,
    hr_notes_enc TEXT NULL,
    updated_by BIGINT NULL DEFAULT NULL,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_emp_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS projects (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    client VARCHAR(255) NOT NULL DEFAULT '',
    description TEXT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'planning',
    priority VARCHAR(32) NOT NULL DEFAULT 'medium',
    start_date VARCHAR(20) NULL DEFAULT NULL,
    deadline VARCHAR(20) NULL DEFAULT NULL,
    owner_id BIGINT NULL DEFAULT NULL,
    budget DOUBLE NULL DEFAULT NULL,
    cloud_folder VARCHAR(512) NOT NULL DEFAULT '',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_projects_owner (owner_id),
    CONSTRAINT fk_proj_owner FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE SET NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS project_members (
    project_id BIGINT NOT NULL,
    user_id BIGINT NOT NULL,
    role VARCHAR(32) NOT NULL DEFAULT 'member',
    added_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (project_id, user_id),
    KEY idx_pm_user (user_id),
    CONSTRAINT fk_pm_proj FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
    CONSTRAINT fk_pm_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS tasks (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    project_id BIGINT NOT NULL,
    title VARCHAR(255) NOT NULL,
    description MEDIUMTEXT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'todo',
    priority VARCHAR(32) NOT NULL DEFAULT 'medium',
    assignee_id BIGINT NULL DEFAULT NULL,
    due_date VARCHAR(20) NULL DEFAULT NULL,
    estimate DOUBLE NULL DEFAULT NULL,
    created_by BIGINT NULL DEFAULT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    workflow_type VARCHAR(16) NOT NULL DEFAULT 'task',
    approval_stage VARCHAR(32) NOT NULL DEFAULT 'none',
    manager_id BIGINT NULL DEFAULT NULL,
    director_id BIGINT NULL DEFAULT NULL,
    manager_approved_by BIGINT NULL DEFAULT NULL,
    manager_approved_at DATETIME NULL DEFAULT NULL,
    director_approved_by BIGINT NULL DEFAULT NULL,
    director_approved_at DATETIME NULL DEFAULT NULL,
    approval_note TEXT NULL,
    checklist_total INT NOT NULL DEFAULT 0,
    checklist_done INT NOT NULL DEFAULT 0,
    reminder_version INT NOT NULL DEFAULT 1,
    created_source VARCHAR(32) NOT NULL DEFAULT 'web',
    completed_at DATETIME NULL DEFAULT NULL,
    completed_by BIGINT NULL DEFAULT NULL,
    instructions MEDIUMTEXT NULL,
    workflow_status VARCHAR(32) NOT NULL DEFAULT 'assigned',
    reviewer_id BIGINT NULL DEFAULT NULL,
    started_at DATETIME NULL DEFAULT NULL,
    submitted_at DATETIME NULL DEFAULT NULL,
    archived_at DATETIME NULL DEFAULT NULL,
    KEY idx_tasks_project (project_id),
    KEY idx_tasks_assignee (assignee_id),
    KEY idx_tasks_approval_stage (approval_stage, manager_id, director_id),
    KEY idx_tasks_workflow_status (workflow_status),
    KEY idx_tasks_reviewer (reviewer_id),
    CONSTRAINT fk_task_proj FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
    CONSTRAINT fk_task_assignee FOREIGN KEY (assignee_id) REFERENCES users(id) ON DELETE SET NULL,
    CONSTRAINT fk_task_creator FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL,
    CONSTRAINT fk_task_manager FOREIGN KEY (manager_id) REFERENCES users(id) ON DELETE SET NULL,
    CONSTRAINT fk_task_director FOREIGN KEY (director_id) REFERENCES users(id) ON DELETE SET NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS task_checklist_items (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    task_id BIGINT NOT NULL,
    position INT NOT NULL DEFAULT 0,
    title VARCHAR(500) NOT NULL,
    done TINYINT NOT NULL DEFAULT 0,
    checked_by BIGINT NULL DEFAULT NULL,
    checked_at DATETIME NULL DEFAULT NULL,
    created_by BIGINT NULL DEFAULT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_tci_task (task_id, position, id),
    CONSTRAINT fk_tci_task FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
    CONSTRAINT fk_tci_checked_by FOREIGN KEY (checked_by) REFERENCES users(id) ON DELETE SET NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS task_members (
    task_id BIGINT NOT NULL,
    user_id BIGINT NOT NULL,
    role VARCHAR(32) NOT NULL,
    PRIMARY KEY (task_id, user_id, role),
    KEY idx_tm_user (user_id),
    CONSTRAINT fk_tm_task FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
    CONSTRAINT fk_tm_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS comments (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    task_id BIGINT NOT NULL,
    user_id BIGINT NULL DEFAULT NULL,
    body MEDIUMTEXT NOT NULL,
    mentions_json MEDIUMTEXT NULL,
    created_source VARCHAR(32) NOT NULL DEFAULT 'web',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_comments_task (task_id),
    CONSTRAINT fk_cmt_task FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
    CONSTRAINT fk_cmt_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS work_logs (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    project_id BIGINT NOT NULL,
    task_id BIGINT NULL DEFAULT NULL,
    user_id BIGINT NOT NULL,
    work_date VARCHAR(20) NOT NULL,
    hours DOUBLE NOT NULL,
    description VARCHAR(1000) NOT NULL DEFAULT '',
    billable TINYINT NOT NULL DEFAULT 1,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_wl_proj_date (project_id, work_date),
    KEY idx_wl_user_date (user_id, work_date),
    KEY idx_wl_task (task_id),
    CONSTRAINT fk_wl_proj FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
    CONSTRAINT fk_wl_task FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE SET NULL,
    CONSTRAINT fk_wl_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS documents (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    uuid VARCHAR(64) NOT NULL UNIQUE,
    scope VARCHAR(32) NOT NULL,
    owner_user_id BIGINT NULL DEFAULT NULL,
    project_id BIGINT NULL DEFAULT NULL,
    task_id BIGINT NULL DEFAULT NULL,
    uploaded_by BIGINT NULL DEFAULT NULL,
    original_name VARCHAR(255) NOT NULL,
    stored_name VARCHAR(255) NOT NULL,
    mime_type VARCHAR(128) NOT NULL,
    size_bytes BIGINT NOT NULL,
    sha256 CHAR(64) NOT NULL,
    encrypted TINYINT NOT NULL DEFAULT 1,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_docs_owner (owner_user_id),
    KEY idx_docs_proj (project_id),
    KEY idx_docs_task (task_id),
    CONSTRAINT fk_doc_owner FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE CASCADE,
    CONSTRAINT fk_doc_proj FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
    CONSTRAINT fk_doc_task FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS storage_settings (
    id INT NOT NULL PRIMARY KEY,
    default_max_storage_bytes BIGINT NOT NULL DEFAULT 524288000,
    default_max_file_bytes BIGINT NOT NULL DEFAULT 52428800,
    default_daily_upload_bytes BIGINT NOT NULL DEFAULT 209715200,
    default_daily_download_bytes BIGINT NOT NULL DEFAULT 524288000,
    default_allowed_extensions VARCHAR(500) NOT NULL DEFAULT '.pdf,.png,.jpg,.jpeg,.webp,.txt,.docx,.xlsx,.csv,.zip',
    default_retention_days INT NOT NULL DEFAULT 0,
    hosting_quota_bytes BIGINT NULL DEFAULT NULL,
    warn_pct INT NOT NULL DEFAULT 70,
    notify_pct INT NOT NULL DEFAULT 80,
    block_upload_pct INT NOT NULL DEFAULT 90,
    critical_pct INT NOT NULL DEFAULT 95,
    max_concurrent_transfers INT NOT NULL DEFAULT 4,
    temp_ttl_hours INT NOT NULL DEFAULT 12,
    trash_retention_days INT NOT NULL DEFAULT 30,
    log_retention_days INT NOT NULL DEFAULT 30,
    updated_by BIGINT NULL DEFAULT NULL,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS user_storage_quotas (
    user_id BIGINT NOT NULL PRIMARY KEY,
    max_storage_bytes BIGINT NULL DEFAULT NULL,
    max_file_bytes BIGINT NULL DEFAULT NULL,
    daily_upload_bytes BIGINT NULL DEFAULT NULL,
    daily_download_bytes BIGINT NULL DEFAULT NULL,
    allowed_extensions VARCHAR(500) NULL DEFAULT NULL,
    can_upload TINYINT NOT NULL DEFAULT 1,
    can_download TINYINT NOT NULL DEFAULT 1,
    retention_days INT NULL DEFAULT NULL,
    updated_by BIGINT NULL DEFAULT NULL,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_usq_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS folders (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    owner_id BIGINT NOT NULL,
    parent_id BIGINT NULL DEFAULT NULL,
    name VARCHAR(180) NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_folders_owner (owner_id, parent_id),
    CONSTRAINT fk_folder_owner FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE,
    CONSTRAINT fk_folder_parent FOREIGN KEY (parent_id) REFERENCES folders(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS file_blobs (
    sha256 CHAR(64) NOT NULL PRIMARY KEY,
    stored_name VARCHAR(255) NOT NULL,
    size_bytes BIGINT NOT NULL,
    encrypted_bytes BIGINT NOT NULL,
    ref_count INT NOT NULL DEFAULT 1,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS files (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    uuid VARCHAR(64) NOT NULL UNIQUE,
    owner_id BIGINT NOT NULL,
    folder_id BIGINT NULL DEFAULT NULL,
    task_id BIGINT NULL DEFAULT NULL,
    project_id BIGINT NULL DEFAULT NULL,
    blob_sha256 CHAR(64) NOT NULL,
    original_name VARCHAR(255) NOT NULL,
    mime_type VARCHAR(128) NOT NULL,
    ext VARCHAR(32) NOT NULL,
    size_bytes BIGINT NOT NULL,
    status VARCHAR(24) NOT NULL DEFAULT 'active',
    trashed_at DATETIME NULL DEFAULT NULL,
    expires_at DATETIME NULL DEFAULT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_files_owner (owner_id, status),
    KEY idx_files_task (task_id),
    KEY idx_files_blob (blob_sha256),
    CONSTRAINT fk_files_owner FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE,
    CONSTRAINT fk_files_folder FOREIGN KEY (folder_id) REFERENCES folders(id) ON DELETE SET NULL,
    CONSTRAINT fk_files_task FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE SET NULL,
    CONSTRAINT fk_files_project FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE SET NULL,
    CONSTRAINT fk_files_blob FOREIGN KEY (blob_sha256) REFERENCES file_blobs(sha256)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS file_shares (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    file_id BIGINT NOT NULL,
    shared_by BIGINT NOT NULL,
    shared_with BIGINT NOT NULL,
    permission VARCHAR(24) NOT NULL DEFAULT 'download',
    note VARCHAR(500) NOT NULL DEFAULT '',
    expires_at DATETIME NULL DEFAULT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_file_share_user (file_id, shared_with),
    KEY idx_shares_recipient (shared_with),
    CONSTRAINT fk_fsh_file FOREIGN KEY (file_id) REFERENCES files(id) ON DELETE CASCADE,
    CONSTRAINT fk_fsh_by FOREIGN KEY (shared_by) REFERENCES users(id) ON DELETE CASCADE,
    CONSTRAINT fk_fsh_with FOREIGN KEY (shared_with) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS file_transfer_logs (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    user_id BIGINT NULL DEFAULT NULL,
    file_id BIGINT NULL DEFAULT NULL,
    direction VARCHAR(16) NOT NULL,
    bytes BIGINT NOT NULL DEFAULT 0,
    status VARCHAR(24) NOT NULL,
    error_reason VARCHAR(255) NULL DEFAULT NULL,
    ip_address VARCHAR(128) NOT NULL DEFAULT '',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_ftl_user (user_id, created_at),
    CONSTRAINT fk_ftl_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL,
    CONSTRAINT fk_ftl_file FOREIGN KEY (file_id) REFERENCES files(id) ON DELETE SET NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS upload_reservations (
    reservation_id VARCHAR(64) NOT NULL PRIMARY KEY,
    user_id BIGINT NOT NULL,
    reserved_bytes BIGINT NOT NULL,
    temp_path VARCHAR(512) NOT NULL,
    expires_at BIGINT NOT NULL,
    created_at BIGINT NOT NULL,
    KEY idx_upres_user (user_id, expires_at),
    CONSTRAINT fk_upres_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS storage_alerts (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    level VARCHAR(32) NOT NULL,
    used_pct DOUBLE NOT NULL,
    message VARCHAR(500) NOT NULL,
    acknowledged TINYINT NOT NULL DEFAULT 0,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS notification_preferences (
    user_id BIGINT NOT NULL PRIMARY KEY,
    enabled TINYINT NOT NULL DEFAULT 1,
    notify_assigned TINYINT NOT NULL DEFAULT 1,
    notify_updated TINYINT NOT NULL DEFAULT 1,
    notify_mail TINYINT NOT NULL DEFAULT 1,
    notify_email TINYINT NOT NULL DEFAULT 0,
    task_reminder_email_allowed TINYINT NOT NULL DEFAULT 1,
    mobile_push_token VARCHAR(255) NULL DEFAULT NULL,
    mobile_platform VARCHAR(16) NULL DEFAULT NULL,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_np_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS notifications (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    user_id BIGINT NOT NULL,
    type VARCHAR(32) NOT NULL,
    title VARCHAR(191) NOT NULL,
    body VARCHAR(1000) NOT NULL DEFAULT '',
    task_id BIGINT NULL DEFAULT NULL,
    project_id BIGINT NULL DEFAULT NULL,
    discussion_id BIGINT NULL DEFAULT NULL,
    target_url VARCHAR(255) NOT NULL DEFAULT '',
    actor_user_id BIGINT NULL DEFAULT NULL,
    read_at DATETIME NULL DEFAULT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_notif_user_unread (user_id, read_at, id),
    CONSTRAINT fk_notif_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    CONSTRAINT fk_notif_task FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
    CONSTRAINT fk_notif_proj FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
    CONSTRAINT fk_notif_actor FOREIGN KEY (actor_user_id) REFERENCES users(id) ON DELETE SET NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS push_subscriptions (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    user_id BIGINT NOT NULL,
    endpoint_hash CHAR(64) NOT NULL UNIQUE,
    endpoint VARCHAR(1024) NOT NULL,
    p256dh VARCHAR(255) NOT NULL,
    auth_enc TEXT NOT NULL,
    user_agent VARCHAR(255) NOT NULL DEFAULT '',
    app_version VARCHAR(32) NOT NULL DEFAULT '',
    fail_count INT NOT NULL DEFAULT 0,
    last_error VARCHAR(255) NOT NULL DEFAULT '',
    last_success_at DATETIME NULL DEFAULT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_push_sub_user (user_id),
    CONSTRAINT fk_push_sub_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS user_preferences (
    user_id BIGINT NOT NULL PRIMARY KEY,
    prefs_json MEDIUMTEXT NOT NULL,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_up_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS user_avatars (
    user_id BIGINT NOT NULL PRIMARY KEY,
    mime VARCHAR(32) NOT NULL,
    data_b64 MEDIUMTEXT NOT NULL,
    version INT NOT NULL DEFAULT 1,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_ua_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS external_file_links (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    provider VARCHAR(32) NOT NULL DEFAULT 'google_drive',
    remote_file_id VARCHAR(200) NOT NULL,
    file_name VARCHAR(255) NOT NULL,
    mime_type VARCHAR(191) NOT NULL DEFAULT 'application/octet-stream',
    size_bytes BIGINT NOT NULL DEFAULT 0,
    web_url VARCHAR(1000) NOT NULL,
    preview_url VARCHAR(1000) NOT NULL DEFAULT '',
    target_type VARCHAR(32) NOT NULL,
    project_id BIGINT NULL DEFAULT NULL,
    task_id BIGINT NULL DEFAULT NULL,
    comment_id BIGINT NULL DEFAULT NULL,
    owner_user_id BIGINT NULL DEFAULT NULL,
    doc_scope VARCHAR(32) NOT NULL DEFAULT '',
    attached_by BIGINT NULL DEFAULT NULL,
    internal_file_id BIGINT NULL DEFAULT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_efl_target (target_type, doc_scope),
    KEY idx_efl_project (project_id),
    KEY idx_efl_task (task_id),
    KEY idx_efl_comment (comment_id),
    KEY idx_efl_owner (owner_user_id),
    KEY idx_efl_attached_by (attached_by),
    KEY idx_efl_internal_file (internal_file_id),
    CONSTRAINT fk_efl_project FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
    CONSTRAINT fk_efl_task FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
    CONSTRAINT fk_efl_comment FOREIGN KEY (comment_id) REFERENCES comments(id) ON DELETE CASCADE,
    CONSTRAINT fk_efl_owner FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE CASCADE,
    CONSTRAINT fk_efl_attached_by FOREIGN KEY (attached_by) REFERENCES users(id) ON DELETE SET NULL,
    CONSTRAINT fk_efl_internal_file FOREIGN KEY (internal_file_id) REFERENCES files(id) ON DELETE SET NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // v013: project suggestions & discussions (additive). Status history lives in project_discussion_events.
  `CREATE TABLE IF NOT EXISTS project_discussions (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    project_id BIGINT NOT NULL,
    kind VARCHAR(16) NOT NULL DEFAULT 'suggestion',
    title VARCHAR(200) NOT NULL,
    body MEDIUMTEXT NOT NULL,
    status VARCHAR(24) NOT NULL DEFAULT 'pending',
    author_id BIGINT NULL DEFAULT NULL,
    converted_task_id BIGINT NULL DEFAULT NULL,
    mentions_json TEXT NULL,
    reply_count INT NOT NULL DEFAULT 0,
    last_activity_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_pdis_project (project_id, last_activity_at),
    KEY idx_pdis_status (project_id, kind, status),
    CONSTRAINT fk_pdis_project FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE CASCADE,
    CONSTRAINT fk_pdis_author FOREIGN KEY (author_id) REFERENCES users (id) ON DELETE SET NULL,
    CONSTRAINT fk_pdis_task FOREIGN KEY (converted_task_id) REFERENCES tasks (id) ON DELETE SET NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS project_discussion_replies (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    discussion_id BIGINT NOT NULL,
    author_id BIGINT NULL DEFAULT NULL,
    body MEDIUMTEXT NOT NULL,
    mentions_json TEXT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_pdr_discussion (discussion_id, id),
    CONSTRAINT fk_pdr_discussion FOREIGN KEY (discussion_id) REFERENCES project_discussions (id) ON DELETE CASCADE,
    CONSTRAINT fk_pdr_author FOREIGN KEY (author_id) REFERENCES users (id) ON DELETE SET NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS project_discussion_attachments (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    discussion_id BIGINT NOT NULL,
    reply_id BIGINT NULL DEFAULT NULL,
    file_id BIGINT NOT NULL,
    added_by BIGINT NULL DEFAULT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_pda_discussion (discussion_id),
    KEY idx_pda_reply (reply_id),
    KEY idx_pda_file (file_id),
    CONSTRAINT fk_pda_discussion FOREIGN KEY (discussion_id) REFERENCES project_discussions (id) ON DELETE CASCADE,
    CONSTRAINT fk_pda_reply FOREIGN KEY (reply_id) REFERENCES project_discussion_replies (id) ON DELETE CASCADE,
    CONSTRAINT fk_pda_file FOREIGN KEY (file_id) REFERENCES files (id) ON DELETE CASCADE,
    CONSTRAINT fk_pda_added_by FOREIGN KEY (added_by) REFERENCES users (id) ON DELETE SET NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS project_discussion_events (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    discussion_id BIGINT NOT NULL,
    actor_id BIGINT NULL DEFAULT NULL,
    event VARCHAR(24) NOT NULL,
    from_status VARCHAR(24) NULL DEFAULT NULL,
    to_status VARCHAR(24) NULL DEFAULT NULL,
    task_id BIGINT NULL DEFAULT NULL,
    note VARCHAR(1000) NOT NULL DEFAULT '',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_pde_discussion (discussion_id, id),
    CONSTRAINT fk_pde_discussion FOREIGN KEY (discussion_id) REFERENCES project_discussions (id) ON DELETE CASCADE,
    CONSTRAINT fk_pde_actor FOREIGN KEY (actor_id) REFERENCES users (id) ON DELETE SET NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // v017: job positions, reporting hierarchy & persistent task deadline reminders/escalation
  `CREATE TABLE IF NOT EXISTS job_positions (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(160) NOT NULL UNIQUE,
    department VARCHAR(120) NOT NULL DEFAULT '',
    active TINYINT NOT NULL DEFAULT 1,
    created_by BIGINT NULL DEFAULT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_jp_creator FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS reminder_settings (
    id TINYINT NOT NULL PRIMARY KEY,
    enabled TINYINT NOT NULL DEFAULT 1,
    timezone VARCHAR(64) NOT NULL DEFAULT 'Asia/Yerevan',
    intervals_hours_json VARCHAR(255) NOT NULL DEFAULT '[48,24]',
    notify_due_today TINYINT NOT NULL DEFAULT 1,
    notify_overdue_daily TINYINT NOT NULL DEFAULT 1,
    notify_manager_on_due TINYINT NOT NULL DEFAULT 1,
    notify_director_on_overdue TINYINT NOT NULL DEFAULT 1,
    notify_creator_on_overdue TINYINT NOT NULL DEFAULT 1,
    escalation_user_ids_json TEXT NOT NULL,
    channel_in_app TINYINT NOT NULL DEFAULT 1,
    channel_push TINYINT NOT NULL DEFAULT 1,
    channel_email TINYINT NOT NULL DEFAULT 1,
    updated_by BIGINT NULL DEFAULT NULL,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS task_reminder_logs (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    task_id BIGINT NOT NULL,
    stage_key VARCHAR(64) NOT NULL,
    due_date VARCHAR(20) NOT NULL,
    reminder_version INT NOT NULL DEFAULT 1,
    assignee_scope VARCHAR(120) NOT NULL DEFAULT '',
    recipient_user_id BIGINT NOT NULL,
    recipient_role VARCHAR(32) NOT NULL,
    channels_json VARCHAR(120) NOT NULL DEFAULT '[]',
    status VARCHAR(24) NOT NULL DEFAULT 'sent',
    sent_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_trl_dedup (task_id, stage_key, due_date, reminder_version, recipient_user_id, assignee_scope),
    KEY idx_trl_task (task_id, sent_at),
    KEY idx_trl_recipient (recipient_user_id, sent_at),
    CONSTRAINT fk_trl_task FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
    CONSTRAINT fk_trl_recipient FOREIGN KEY (recipient_user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // v018: departments, internal employee support, integration monitoring/history & technical incidents
  `CREATE TABLE IF NOT EXISTS departments (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(160) NOT NULL UNIQUE,
    description VARCHAR(500) NOT NULL DEFAULT '',
    head_user_id BIGINT NULL DEFAULT NULL,
    active TINYINT NOT NULL DEFAULT 1,
    created_by BIGINT NULL DEFAULT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_dept_head FOREIGN KEY (head_user_id) REFERENCES users(id) ON DELETE SET NULL,
    CONSTRAINT fk_dept_creator FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS integration_monitoring_settings (
    id TINYINT NOT NULL PRIMARY KEY,
    enabled TINYINT NOT NULL DEFAULT 1,
    check_interval_seconds INT NOT NULL DEFAULT 300,
    request_timeout_ms INT NOT NULL DEFAULT 5000,
    retry_backoff_seconds INT NOT NULL DEFAULT 120,
    max_retries INT NOT NULL DEFAULT 2,
    notify_super_admin_on_failure TINYINT NOT NULL DEFAULT 1,
    incident_retention_days INT NOT NULL DEFAULT 90,
    updated_by BIGINT NULL DEFAULT NULL,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS integration_connection_history (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    user_id BIGINT NOT NULL,
    provider VARCHAR(40) NOT NULL,
    status VARCHAR(32) NOT NULL,
    files_ok TINYINT NULL DEFAULT NULL,
    talk_ok TINYINT NULL DEFAULT NULL,
    drive_ok TINYINT NULL DEFAULT NULL,
    sanitized_error VARCHAR(512) NOT NULL DEFAULT '',
    error_code VARCHAR(64) NOT NULL DEFAULT '',
    checked_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    succeeded_at DATETIME NULL DEFAULT NULL,
    duration_ms INT NOT NULL DEFAULT 0,
    trigger_source VARCHAR(32) NOT NULL DEFAULT 'manual',
    KEY idx_ich_user_provider (user_id, provider, checked_at, id),
    KEY idx_ich_checked_at (checked_at),
    CONSTRAINT fk_ich_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS support_requests (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    request_code VARCHAR(32) NOT NULL UNIQUE,
    employee_id BIGINT NOT NULL,
    subject VARCHAR(200) NOT NULL,
    description TEXT NOT NULL,
    category VARCHAR(48) NOT NULL,
    priority VARCHAR(24) NOT NULL DEFAULT 'medium',
    status VARCHAR(32) NOT NULL DEFAULT 'new',
    progress INT NOT NULL DEFAULT 0,
    unread_by_admin TINYINT NOT NULL DEFAULT 1,
    unread_by_employee TINYINT NOT NULL DEFAULT 0,
    read_by_admin_at DATETIME NULL DEFAULT NULL,
    read_by_employee_at DATETIME NULL DEFAULT NULL,
    resolution_description TEXT NOT NULL,
    resolved_by BIGINT NULL DEFAULT NULL,
    resolved_at DATETIME NULL DEFAULT NULL,
    archived_at DATETIME NULL DEFAULT NULL,
    converted_task_id BIGINT NULL DEFAULT NULL,
    linked_incident_id BIGINT NULL DEFAULT NULL,
    last_activity_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_sr_employee_status (employee_id, status, id),
    KEY idx_sr_status_unread (status, unread_by_admin, id),
    KEY idx_sr_category_priority (category, priority),
    KEY idx_sr_created (created_at),
    KEY idx_sr_resolved (resolved_at),
    CONSTRAINT fk_sr_employee FOREIGN KEY (employee_id) REFERENCES users(id) ON DELETE CASCADE,
    CONSTRAINT fk_sr_resolver FOREIGN KEY (resolved_by) REFERENCES users(id) ON DELETE SET NULL,
    CONSTRAINT fk_sr_task FOREIGN KEY (converted_task_id) REFERENCES tasks(id) ON DELETE SET NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS support_request_messages (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    request_id BIGINT NOT NULL,
    author_user_id BIGINT NULL DEFAULT NULL,
    message_type VARCHAR(24) NOT NULL DEFAULT 'reply',
    body TEXT NOT NULL,
    progress_value INT NULL DEFAULT NULL,
    status_value VARCHAR(32) NULL DEFAULT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_srm_request (request_id, id),
    CONSTRAINT fk_srm_request FOREIGN KEY (request_id) REFERENCES support_requests(id) ON DELETE CASCADE,
    CONSTRAINT fk_srm_author FOREIGN KEY (author_user_id) REFERENCES users(id) ON DELETE SET NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS support_request_attachments (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    request_id BIGINT NOT NULL,
    message_id BIGINT NULL DEFAULT NULL,
    file_id BIGINT NOT NULL,
    uploaded_by BIGINT NULL DEFAULT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_sra_request (request_id, id),
    KEY idx_sra_file (file_id),
    CONSTRAINT fk_sra_request FOREIGN KEY (request_id) REFERENCES support_requests(id) ON DELETE CASCADE,
    CONSTRAINT fk_sra_message FOREIGN KEY (message_id) REFERENCES support_request_messages(id) ON DELETE SET NULL,
    CONSTRAINT fk_sra_file FOREIGN KEY (file_id) REFERENCES files(id) ON DELETE CASCADE,
    CONSTRAINT fk_sra_uploader FOREIGN KEY (uploaded_by) REFERENCES users(id) ON DELETE SET NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS employee_incidents (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    incident_code VARCHAR(32) NOT NULL UNIQUE,
    employee_id BIGINT NULL DEFAULT NULL,
    component VARCHAR(48) NOT NULL,
    category VARCHAR(48) NOT NULL,
    severity VARCHAR(24) NOT NULL DEFAULT 'medium',
    sanitized_message VARCHAR(1000) NOT NULL DEFAULT '',
    error_code VARCHAR(64) NOT NULL DEFAULT '',
    correlation_id VARCHAR(64) NOT NULL DEFAULT '',
    occurrences INT NOT NULL DEFAULT 1,
    first_seen_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_seen_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    status VARCHAR(32) NOT NULL DEFAULT 'new',
    dedupe_key VARCHAR(64) NOT NULL DEFAULT '',
    investigation_notes TEXT NOT NULL,
    resolution_notes TEXT NOT NULL,
    resolved_by BIGINT NULL DEFAULT NULL,
    resolved_at DATETIME NULL DEFAULT NULL,
    converted_task_id BIGINT NULL DEFAULT NULL,
    linked_request_id BIGINT NULL DEFAULT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_ei_emp_status (employee_id, status, last_seen_at),
    KEY idx_ei_severity_status (severity, status),
    KEY idx_ei_component (component, category),
    KEY idx_ei_dedupe (dedupe_key, status),
    KEY idx_ei_last_seen (last_seen_at),
    CONSTRAINT fk_ei_emp FOREIGN KEY (employee_id) REFERENCES users(id) ON DELETE SET NULL,
    CONSTRAINT fk_ei_resolver FOREIGN KEY (resolved_by) REFERENCES users(id) ON DELETE SET NULL,
    CONSTRAINT fk_ei_task FOREIGN KEY (converted_task_id) REFERENCES tasks(id) ON DELETE SET NULL,
    CONSTRAINT fk_ei_request FOREIGN KEY (linked_request_id) REFERENCES support_requests(id) ON DELETE SET NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS mcp_settings (
    id INT PRIMARY KEY,
    enabled TINYINT NOT NULL DEFAULT 1,
    allowed_roles_json TEXT NULL,
    allowed_scopes_json TEXT NULL,
    personal_tokens_enabled TINYINT NOT NULL DEFAULT 0,
    rate_limit_per_min INT NOT NULL DEFAULT 120,
    updated_by BIGINT NULL DEFAULT NULL,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_mcp_set_user FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE SET NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS mcp_oauth_clients (
    client_id VARCHAR(128) PRIMARY KEY,
    client_name VARCHAR(200) NOT NULL DEFAULT '',
    client_uri VARCHAR(512) NOT NULL DEFAULT '',
    redirect_uris_json TEXT NULL,
    grant_types_json TEXT NULL,
    scope VARCHAR(255) NOT NULL DEFAULT 'pm.read',
    token_endpoint_auth_method VARCHAR(64) NOT NULL DEFAULT 'none',
    client_secret_hash VARCHAR(128) NOT NULL DEFAULT '',
    is_dynamic TINYINT NOT NULL DEFAULT 1,
    is_verified_claude TINYINT NOT NULL DEFAULT 0,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS mcp_oauth_codes (
    code_hash VARCHAR(128) PRIMARY KEY,
    client_id VARCHAR(128) NOT NULL,
    user_id BIGINT NOT NULL,
    redirect_uri VARCHAR(512) NOT NULL,
    scope VARCHAR(255) NOT NULL DEFAULT 'pm.read',
    resource VARCHAR(512) NOT NULL DEFAULT '',
    code_challenge VARCHAR(255) NOT NULL,
    code_challenge_method VARCHAR(16) NOT NULL DEFAULT 'S256',
    mfa_verified TINYINT NOT NULL DEFAULT 1,
    expires_at DATETIME NOT NULL,
    consumed_at DATETIME NULL DEFAULT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_mcp_codes_user (user_id, expires_at),
    CONSTRAINT fk_mcp_codes_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS mcp_connections (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    user_id BIGINT NOT NULL,
    client_id VARCHAR(128) NOT NULL,
    client_name VARCHAR(200) NOT NULL DEFAULT '',
    connection_type VARCHAR(24) NOT NULL DEFAULT 'oauth',
    label VARCHAR(160) NOT NULL DEFAULT '',
    scopes VARCHAR(255) NOT NULL DEFAULT 'pm.read',
    resource VARCHAR(512) NOT NULL DEFAULT '',
    is_verified_claude TINYINT NOT NULL DEFAULT 0,
    token_family_id VARCHAR(64) NOT NULL DEFAULT '',
    total_requests INT NOT NULL DEFAULT 0,
    last_request_at DATETIME NULL DEFAULT NULL,
    last_error VARCHAR(500) NOT NULL DEFAULT '',
    expires_at DATETIME NULL DEFAULT NULL,
    revoked_at DATETIME NULL DEFAULT NULL,
    revoked_by BIGINT NULL DEFAULT NULL,
    revoked_reason VARCHAR(120) NOT NULL DEFAULT '',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_mcp_conn_user (user_id, revoked_at, id),
    KEY idx_mcp_conn_family (token_family_id),
    CONSTRAINT fk_mcp_conn_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    CONSTRAINT fk_mcp_conn_revoker FOREIGN KEY (revoked_by) REFERENCES users(id) ON DELETE SET NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS mcp_tokens (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    connection_id BIGINT NOT NULL,
    user_id BIGINT NOT NULL,
    token_type VARCHAR(24) NOT NULL,
    token_hash VARCHAR(128) NOT NULL UNIQUE,
    token_prefix VARCHAR(16) NOT NULL DEFAULT '',
    token_family_id VARCHAR(64) NOT NULL DEFAULT '',
    scopes VARCHAR(255) NOT NULL DEFAULT 'pm.read',
    resource VARCHAR(512) NOT NULL DEFAULT '',
    expires_at DATETIME NOT NULL,
    rotated_at DATETIME NULL DEFAULT NULL,
    revoked_at DATETIME NULL DEFAULT NULL,
    last_used_at DATETIME NULL DEFAULT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_mcp_tokens_conn (connection_id, token_type, revoked_at),
    KEY idx_mcp_tokens_family (token_family_id, revoked_at),
    CONSTRAINT fk_mcp_tokens_conn FOREIGN KEY (connection_id) REFERENCES mcp_connections(id) ON DELETE CASCADE,
    CONSTRAINT fk_mcp_tokens_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS mcp_idempotency_keys (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    user_id BIGINT NOT NULL,
    tool_name VARCHAR(64) NOT NULL,
    idempotency_key VARCHAR(128) NOT NULL,
    request_hash VARCHAR(64) NOT NULL,
    response_json MEDIUMTEXT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at DATETIME NOT NULL,
    UNIQUE KEY uq_mcp_idem (user_id, tool_name, idempotency_key),
    KEY idx_mcp_idem_expires (expires_at),
    CONSTRAINT fk_mcp_idem_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS mcp_rate_limits (
    bucket_key VARCHAR(128) PRIMARY KEY,
    window_start BIGINT NOT NULL,
    request_count INT NOT NULL DEFAULT 1,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS nextcloud_control_settings (
    id TINYINT PRIMARY KEY,
    operating_mode VARCHAR(16) NOT NULL DEFAULT 'balanced',
    pause_background TINYINT NOT NULL DEFAULT 0,
    suspend_all TINYINT NOT NULL DEFAULT 0,
    emergency_reason VARCHAR(280) NOT NULL DEFAULT '',
    emergency_updated_by BIGINT NULL DEFAULT NULL,
    emergency_updated_at DATETIME NULL DEFAULT NULL,
    auto_connect_enabled TINYINT NOT NULL DEFAULT 1,
    auto_auth_verify_enabled TINYINT NOT NULL DEFAULT 0,
    background_monitoring_enabled TINYINT NOT NULL DEFAULT 1,
    auto_reconnect_enabled TINYINT NOT NULL DEFAULT 0,
    files_background_sync_enabled TINYINT NOT NULL DEFAULT 0,
    talk_background_polling_enabled TINYINT NOT NULL DEFAULT 0,
    unread_polling_enabled TINYINT NOT NULL DEFAULT 0,
    auto_incident_recovery_enabled TINYINT NOT NULL DEFAULT 1,
    scheduled_verification_enabled TINYINT NOT NULL DEFAULT 1,
    global_rpm_limit INT NOT NULL DEFAULT 120,
    per_user_rpm_limit INT NOT NULL DEFAULT 30,
    max_concurrent_requests INT NOT NULL DEFAULT 3,
    monitoring_interval_seconds INT NOT NULL DEFAULT 3600,
    talk_poll_interval_seconds INT NOT NULL DEFAULT 20,
    files_refresh_interval_seconds INT NOT NULL DEFAULT 60,
    request_timeout_ms INT NOT NULL DEFAULT 10000,
    retry_interval_seconds INT NOT NULL DEFAULT 120,
    max_retry_attempts INT NOT NULL DEFAULT 1,
    rate_limit_cooldown_seconds INT NOT NULL DEFAULT 60,
    circuit_breaker_recovery_seconds INT NOT NULL DEFAULT 60,
    high_latency_threshold_ms INT NOT NULL DEFAULT 4000,
    updated_by BIGINT NULL DEFAULT NULL,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_nc_ctrl_emg_by FOREIGN KEY (emergency_updated_by) REFERENCES users(id) ON DELETE SET NULL,
    CONSTRAINT fk_nc_ctrl_upd_by FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE SET NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS nextcloud_runtime_state (
    installation_key VARCHAR(191) PRIMARY KEY,
    cooldown_until_ms BIGINT NOT NULL DEFAULT 0,
    cooldown_reason VARCHAR(64) NOT NULL DEFAULT '',
    rate_limit_hits INT NOT NULL DEFAULT 0,
    circuit_state VARCHAR(24) NOT NULL DEFAULT 'closed',
    circuit_open_until_ms BIGINT NOT NULL DEFAULT 0,
    circuit_failures INT NOT NULL DEFAULT 0,
    half_open_probe_in_flight TINYINT NOT NULL DEFAULT 0,
    half_open_probe_started_ms BIGINT NOT NULL DEFAULT 0,
    adaptive_bg_suspended_until_ms BIGINT NOT NULL DEFAULT 0,
    adaptive_reason VARCHAR(64) NOT NULL DEFAULT '',
    high_latency_streak INT NOT NULL DEFAULT 0,
    last_success_at DATETIME NULL DEFAULT NULL,
    last_failure_at DATETIME NULL DEFAULT NULL,
    last_failure_code VARCHAR(64) NOT NULL DEFAULT '',
    last_latency_ms INT NOT NULL DEFAULT 0,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS nextcloud_rate_buckets (
    bucket_key VARCHAR(160) PRIMARY KEY,
    window_start BIGINT NOT NULL,
    request_count INT NOT NULL DEFAULT 0,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_nc_rate_window (window_start)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS nextcloud_request_metrics (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    bucket_granularity VARCHAR(16) NOT NULL DEFAULT 'minute',
    bucket_start DATETIME NOT NULL,
    installation_key VARCHAR(191) NOT NULL DEFAULT '',
    component VARCHAR(48) NOT NULL DEFAULT 'nextcloud',
    trigger_mode VARCHAR(16) NOT NULL DEFAULT 'interactive',
    employee_id BIGINT NOT NULL DEFAULT 0,
    total_requests INT NOT NULL DEFAULT 0,
    success_count INT NOT NULL DEFAULT 0,
    failure_count INT NOT NULL DEFAULT 0,
    status_2xx INT NOT NULL DEFAULT 0,
    status_3xx INT NOT NULL DEFAULT 0,
    status_401 INT NOT NULL DEFAULT 0,
    status_403 INT NOT NULL DEFAULT 0,
    status_404 INT NOT NULL DEFAULT 0,
    status_429 INT NOT NULL DEFAULT 0,
    status_5xx INT NOT NULL DEFAULT 0,
    timeout_count INT NOT NULL DEFAULT 0,
    deduped_count INT NOT NULL DEFAULT 0,
    rate_limited_count INT NOT NULL DEFAULT 0,
    retry_count INT NOT NULL DEFAULT 0,
    blocked_count INT NOT NULL DEFAULT 0,
    total_latency_ms BIGINT NOT NULL DEFAULT 0,
    latency_samples INT NOT NULL DEFAULT 0,
    UNIQUE KEY uq_nc_metric_bucket (bucket_granularity, bucket_start, installation_key, component, trigger_mode, employee_id),
    KEY idx_nc_metric_time (bucket_granularity, bucket_start),
    KEY idx_nc_metric_comp (bucket_granularity, component, bucket_start),
    KEY idx_nc_metric_emp (bucket_granularity, employee_id, bucket_start)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS diagnostic_settings (
    id BIGINT PRIMARY KEY,
    pre_update_enabled TINYINT NOT NULL DEFAULT 1,
    post_update_enabled TINYINT NOT NULL DEFAULT 1,
    scheduled_local_enabled TINYINT NOT NULL DEFAULT 1,
    employee_integrity_enabled TINYINT NOT NULL DEFAULT 1,
    external_verification_enabled TINYINT NOT NULL DEFAULT 0,
    auto_recovery_enabled TINYINT NOT NULL DEFAULT 1,
    background_monitoring_enabled TINYINT NOT NULL DEFAULT 1,
    critical_notifications_enabled TINYINT NOT NULL DEFAULT 1,
    pause_background_diagnostics TINYINT NOT NULL DEFAULT 0,
    emergency_integration_suspension TINYINT NOT NULL DEFAULT 0,
    diagnostic_interval_seconds INT NOT NULL DEFAULT 3600,
    max_concurrent_jobs INT NOT NULL DEFAULT 2,
    max_retry_attempts INT NOT NULL DEFAULT 2,
    external_request_budget INT NOT NULL DEFAULT 10,
    history_retention_days INT NOT NULL DEFAULT 90,
    cpu_pressure_threshold_pct INT NOT NULL DEFAULT 85,
    memory_pressure_threshold_pct INT NOT NULL DEFAULT 85,
    db_latency_threshold_ms INT NOT NULL DEFAULT 500,
    app_latency_threshold_ms INT NOT NULL DEFAULT 1500,
    min_free_disk_mb INT NOT NULL DEFAULT 256,
    max_queue_size INT NOT NULL DEFAULT 20,
    updated_by BIGINT NULL DEFAULT NULL,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS diagnostic_runs (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    run_uuid VARCHAR(64) NOT NULL,
    run_kind VARCHAR(32) NOT NULL DEFAULT 'local',
    trigger_source VARCHAR(32) NOT NULL DEFAULT 'manual',
    app_version VARCHAR(32) NOT NULL DEFAULT '',
    schema_version VARCHAR(16) NOT NULL DEFAULT '',
    overall_status VARCHAR(40) NOT NULL DEFAULT 'not_verified',
    target_employee_id BIGINT NULL DEFAULT NULL,
    target_component VARCHAR(64) NOT NULL DEFAULT '',
    checked_components_json TEXT NOT NULL,
    passed_count INT NOT NULL DEFAULT 0,
    warning_count INT NOT NULL DEFAULT 0,
    failed_count INT NOT NULL DEFAULT 0,
    recovery_count INT NOT NULL DEFAULT 0,
    outbound_requests_count INT NOT NULL DEFAULT 0,
    duration_ms INT NOT NULL DEFAULT 0,
    summary_json LONGTEXT NOT NULL,
    started_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    finished_at DATETIME NULL DEFAULT NULL,
    created_by BIGINT NULL DEFAULT NULL,
    UNIQUE KEY uq_diag_run_uuid (run_uuid),
    KEY idx_diag_runs_started (started_at),
    KEY idx_diag_runs_kind_started (run_kind, started_at),
    KEY idx_diag_runs_status (overall_status, started_at),
    KEY idx_diag_runs_version (app_version),
    KEY idx_diag_runs_employee (target_employee_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS update_diagnostic_baselines (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    baseline_uuid VARCHAR(64) NOT NULL,
    job_id BIGINT NULL DEFAULT NULL,
    from_version VARCHAR(32) NOT NULL DEFAULT '',
    to_version VARCHAR(32) NOT NULL DEFAULT '',
    schema_before VARCHAR(16) NOT NULL DEFAULT '',
    schema_after VARCHAR(16) NOT NULL DEFAULT '',
    status VARCHAR(32) NOT NULL DEFAULT 'pre_only',
    key_fingerprint_before VARCHAR(191) NOT NULL DEFAULT '',
    key_fingerprint_after VARCHAR(191) NOT NULL DEFAULT '',
    backup_id VARCHAR(160) NOT NULL DEFAULT '',
    backup_verified TINYINT NOT NULL DEFAULT 0,
    pre_run_uuid VARCHAR(64) NOT NULL DEFAULT '',
    post_run_uuid VARCHAR(64) NOT NULL DEFAULT '',
    pre_snapshot_json LONGTEXT NOT NULL,
    post_snapshot_json LONGTEXT NOT NULL,
    comparison_json LONGTEXT NOT NULL,
    rollback_available TINYINT NOT NULL DEFAULT 0,
    started_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    finished_at DATETIME NULL DEFAULT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_update_diag_uuid (baseline_uuid),
    KEY idx_update_diag_created (created_at),
    KEY idx_update_diag_status (status, created_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS diagnostic_recovery_actions (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    action_uuid VARCHAR(64) NOT NULL,
    run_uuid VARCHAR(64) NOT NULL DEFAULT '',
    action_type VARCHAR(64) NOT NULL DEFAULT '',
    target_component VARCHAR(64) NOT NULL DEFAULT '',
    target_id VARCHAR(128) NOT NULL DEFAULT '',
    status VARCHAR(32) NOT NULL DEFAULT 'pending',
    attempt_count INT NOT NULL DEFAULT 0,
    max_attempts INT NOT NULL DEFAULT 2,
    idempotency_key VARCHAR(128) NOT NULL DEFAULT '',
    details_json LONGTEXT NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    finished_at DATETIME NULL DEFAULT NULL,
    UNIQUE KEY uq_diag_recovery_uuid (action_uuid),
    KEY idx_diag_recovery_run (run_uuid),
    KEY idx_diag_recovery_created (created_at),
    KEY idx_diag_recovery_idem (idempotency_key)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS presence_settings (
    id BIGINT PRIMARY KEY,
    enabled TINYINT NOT NULL DEFAULT 1,
    heartbeat_interval_seconds INT NOT NULL DEFAULT 60,
    away_timeout_seconds INT NOT NULL DEFAULT 300,
    offline_timeout_seconds INT NOT NULL DEFAULT 180,
    dashboard_refresh_seconds INT NOT NULL DEFAULT 30,
    history_retention_days INT NOT NULL DEFAULT 30,
    visibility_mode VARCHAR(32) NOT NULL DEFAULT 'all_authenticated',
    updated_by BIGINT NULL DEFAULT NULL,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS employee_presence (
    user_id BIGINT PRIMARY KEY,
    last_login_at BIGINT NULL DEFAULT NULL,
    last_heartbeat_at BIGINT NULL DEFAULT NULL,
    last_activity_at BIGINT NULL DEFAULT NULL,
    last_online_at BIGINT NULL DEFAULT NULL,
    disconnected_at BIGINT NULL DEFAULT NULL,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_emp_presence_hb (last_heartbeat_at),
    KEY idx_emp_presence_act (last_activity_at),
    KEY idx_emp_presence_login (last_login_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS employee_presence_sessions (
    session_id VARCHAR(128) PRIMARY KEY,
    user_id BIGINT NOT NULL,
    client_type VARCHAR(24) NOT NULL DEFAULT 'web',
    device_label VARCHAR(120) NOT NULL DEFAULT '',
    started_at BIGINT NOT NULL,
    last_heartbeat_at BIGINT NOT NULL,
    last_activity_at BIGINT NOT NULL,
    is_away TINYINT NOT NULL DEFAULT 0,
    ended_at BIGINT NULL DEFAULT NULL,
    end_reason VARCHAR(40) NOT NULL DEFAULT '',
    KEY idx_emp_pres_sess_user (user_id, ended_at, last_heartbeat_at),
    KEY idx_emp_pres_sess_active (ended_at, last_heartbeat_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
];

UNIFIED_TABLES_DDL.push(`CREATE TABLE IF NOT EXISTS mcp_employee_permissions (
 user_id BIGINT PRIMARY KEY,
 enabled TINYINT NOT NULL DEFAULT 0,
 policy_mode VARCHAR(16) NOT NULL DEFAULT 'inherit',
 allowed_scopes_json TEXT NULL,
 updated_by BIGINT NULL,
 updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
UNIFIED_TABLES_DDL.push(`CREATE TABLE IF NOT EXISTS mcp_department_permissions (
 department_id BIGINT PRIMARY KEY,
 enabled TINYINT NOT NULL DEFAULT 0,
 policy_mode VARCHAR(16) NOT NULL DEFAULT 'inherit',
 allowed_scopes_json TEXT NULL,
 updated_by BIGINT NULL,
 updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
UNIFIED_TABLES_DDL.push(`CREATE TABLE IF NOT EXISTS employee_work_time_daily (
 user_id BIGINT NOT NULL,
 work_date VARCHAR(10) NOT NULL,
 active_seconds INT NOT NULL DEFAULT 0,
 idle_seconds INT NOT NULL DEFAULT 0,
 total_seconds INT NOT NULL DEFAULT 0,
 sessions_count INT NOT NULL DEFAULT 0,
 first_seen_at BIGINT NULL DEFAULT NULL,
 last_seen_at BIGINT NULL DEFAULT NULL,
 updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
 PRIMARY KEY (user_id, work_date),
 KEY idx_emp_work_time_date (work_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
UNIFIED_TABLES_DDL.push(`CREATE TABLE IF NOT EXISTS recurring_tasks (
 id BIGINT AUTO_INCREMENT PRIMARY KEY,
 project_id BIGINT NOT NULL,
 title VARCHAR(240) NOT NULL,
 description MEDIUMTEXT NULL,
 priority VARCHAR(16) NOT NULL DEFAULT 'medium',
 workflow_type VARCHAR(16) NOT NULL DEFAULT 'task',
 assignee_id BIGINT NULL DEFAULT NULL,
 manager_id BIGINT NULL DEFAULT NULL,
 director_id BIGINT NULL DEFAULT NULL,
 coassignees_json TEXT NULL,
 watchers_json TEXT NULL,
 checklist_json MEDIUMTEXT NULL,
 estimate DOUBLE NULL DEFAULT NULL,
 frequency VARCHAR(16) NOT NULL DEFAULT 'monthly',
 interval_value INT NOT NULL DEFAULT 1,
 day_of_month INT NULL DEFAULT NULL,
 day_of_week INT NULL DEFAULT NULL,
 month_of_year INT NULL DEFAULT NULL,
 timezone VARCHAR(64) NOT NULL DEFAULT 'Asia/Yerevan',
 due_offset_days INT NOT NULL DEFAULT 0,
 start_date VARCHAR(10) NOT NULL,
 end_date VARCHAR(10) NULL DEFAULT NULL,
 next_run_date VARCHAR(10) NOT NULL,
 last_run_date VARCHAR(10) NULL DEFAULT NULL,
 last_task_id BIGINT NULL DEFAULT NULL,
 occurrences_created INT NOT NULL DEFAULT 0,
 active TINYINT NOT NULL DEFAULT 1,
 created_by BIGINT NULL DEFAULT NULL,
 created_source VARCHAR(32) NOT NULL DEFAULT 'web',
 created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
 updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
 KEY idx_recurring_tasks_due (active, next_run_date),
 KEY idx_recurring_tasks_project (project_id, active)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
UNIFIED_TABLES_DDL.push(`CREATE TABLE IF NOT EXISTS recurring_task_runs (
 id BIGINT AUTO_INCREMENT PRIMARY KEY,
 recurring_task_id BIGINT NOT NULL,
 occurrence_date VARCHAR(10) NOT NULL,
 task_id BIGINT NULL DEFAULT NULL,
 created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
 UNIQUE KEY uq_recurring_run_occ (recurring_task_id, occurrence_date),
 KEY idx_recurring_runs_rule (recurring_task_id, occurrence_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
UNIFIED_TABLES_DDL.push(`CREATE TABLE IF NOT EXISTS task_participant_progress (
 task_id BIGINT NOT NULL,
 user_id BIGINT NOT NULL,
 role VARCHAR(24) NOT NULL DEFAULT 'assignee',
 status VARCHAR(32) NOT NULL DEFAULT 'not_started',
 started_at DATETIME NULL DEFAULT NULL,
 submitted_at DATETIME NULL DEFAULT NULL,
 reviewed_at DATETIME NULL DEFAULT NULL,
 reviewed_by BIGINT NULL DEFAULT NULL,
 draft_note MEDIUMTEXT NULL,
 submission_note MEDIUMTEXT NULL,
 revision_note MEDIUMTEXT NULL,
 revision_count INT NOT NULL DEFAULT 0,
 updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
 PRIMARY KEY (task_id, user_id),
 KEY idx_tpp_user_status (user_id, status),
 KEY idx_tpp_task_status (task_id, status),
 CONSTRAINT fk_tpp_task FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
 CONSTRAINT fk_tpp_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
 CONSTRAINT fk_tpp_reviewer FOREIGN KEY (reviewed_by) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
UNIFIED_TABLES_DDL.push(`CREATE TABLE IF NOT EXISTS task_submissions (
 id BIGINT AUTO_INCREMENT PRIMARY KEY,
 task_id BIGINT NOT NULL,
 user_id BIGINT NULL DEFAULT NULL,
 submission_number INT NOT NULL DEFAULT 1,
 status VARCHAR(32) NOT NULL DEFAULT 'submitted',
 note MEDIUMTEXT NULL,
 file_ids_json MEDIUMTEXT NULL,
 link_ids_json MEDIUMTEXT NULL,
 reviewer_id BIGINT NULL DEFAULT NULL,
 review_note MEDIUMTEXT NULL,
 idempotency_key VARCHAR(128) NULL DEFAULT NULL,
 submitted_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
 reviewed_at DATETIME NULL DEFAULT NULL,
 KEY idx_tsub_task (task_id, id),
 KEY idx_tsub_user (task_id, user_id, submission_number),
 UNIQUE KEY uq_tsub_idempotency (task_id, user_id, idempotency_key),
 CONSTRAINT fk_tsub_task FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
 CONSTRAINT fk_tsub_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL,
 CONSTRAINT fk_tsub_reviewer FOREIGN KEY (reviewer_id) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
UNIFIED_TABLES_DDL.push(`CREATE TABLE IF NOT EXISTS task_attachment_meta (
 id BIGINT AUTO_INCREMENT PRIMARY KEY,
 task_id BIGINT NOT NULL,
 source_type VARCHAR(24) NOT NULL,
 file_id BIGINT NULL DEFAULT NULL,
 link_id BIGINT NULL DEFAULT NULL,
 uploader_user_id BIGINT NULL DEFAULT NULL,
 submission_id BIGINT NULL DEFAULT NULL,
 category VARCHAR(24) NOT NULL DEFAULT 'reference',
 title VARCHAR(200) NOT NULL DEFAULT '',
 description TEXT NULL,
 tags_json TEXT NULL,
 comment TEXT NULL,
 created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
 updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
 KEY idx_tatt_meta_task (task_id, uploader_user_id),
 KEY idx_tatt_meta_cat (task_id, category),
 KEY idx_tatt_meta_file (task_id, source_type, file_id),
 KEY idx_tatt_meta_link (task_id, source_type, link_id),
 CONSTRAINT fk_tatt_meta_task FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
 CONSTRAINT fk_tatt_meta_uploader FOREIGN KEY (uploader_user_id) REFERENCES users(id) ON DELETE SET NULL,
 CONSTRAINT fk_tatt_meta_sub FOREIGN KEY (submission_id) REFERENCES task_submissions(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
UNIFIED_TABLES_DDL.push(`CREATE TABLE IF NOT EXISTS task_workflow_events (
 id BIGINT AUTO_INCREMENT PRIMARY KEY,
 task_id BIGINT NOT NULL,
 actor_user_id BIGINT NULL DEFAULT NULL,
 target_user_id BIGINT NULL DEFAULT NULL,
 submission_id BIGINT NULL DEFAULT NULL,
 event_type VARCHAR(48) NOT NULL,
 from_status VARCHAR(32) NOT NULL DEFAULT '',
 to_status VARCHAR(32) NOT NULL DEFAULT '',
 note TEXT NULL,
 details_json MEDIUMTEXT NULL,
 created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
 KEY idx_twe_task (task_id, id),
 CONSTRAINT fk_twe_task FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
 CONSTRAINT fk_twe_actor FOREIGN KEY (actor_user_id) REFERENCES users(id) ON DELETE SET NULL,
 CONSTRAINT fk_twe_target FOREIGN KEY (target_user_id) REFERENCES users(id) ON DELETE SET NULL,
 CONSTRAINT fk_twe_sub FOREIGN KEY (submission_id) REFERENCES task_submissions(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
UNIFIED_TABLES_DDL.push(`CREATE TABLE IF NOT EXISTS user_workspace_backgrounds (
 user_id BIGINT NOT NULL PRIMARY KEY,
 mime VARCHAR(32) NOT NULL,
 data_b64 LONGTEXT NULL,
 storage_key VARCHAR(128) NULL DEFAULT NULL,
 width INT NOT NULL DEFAULT 0,
 height INT NOT NULL DEFAULT 0,
 size_bytes INT NOT NULL DEFAULT 0,
 version INT NOT NULL DEFAULT 1,
 updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
 CONSTRAINT fk_uwb_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
UNIFIED_TABLES_DDL.push(`CREATE TABLE IF NOT EXISTS user_onboarding_state (
 user_id BIGINT NOT NULL PRIMARY KEY,
 status VARCHAR(24) NOT NULL DEFAULT 'not_started',
 current_step INT NOT NULL DEFAULT 1,
 completed_steps_json TEXT NULL,
 skipped_steps_json TEXT NULL,
 seen_tours_json TEXT NULL,
 seen_features_json TEXT NULL,
 recommended_template VARCHAR(32) NOT NULL DEFAULT 'standard',
 started_at DATETIME NULL DEFAULT NULL,
 completed_at DATETIME NULL DEFAULT NULL,
 updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
 KEY idx_uos_status (status),
 CONSTRAINT fk_uos_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
UNIFIED_TABLES_DDL.push(`CREATE TABLE IF NOT EXISTS workspace_admin_defaults (
 id INT NOT NULL PRIMARY KEY,
 onboarding_enabled TINYINT NOT NULL DEFAULT 1,
 role_templates_json TEXT NULL,
 default_visible_sections_json TEXT NULL,
 enabled_backgrounds_json TEXT NULL,
 onboarding_steps_json TEXT NULL,
 mandatory_steps_json TEXT NULL,
 feature_hints_version INT NOT NULL DEFAULT 1,
 updated_by BIGINT NULL DEFAULT NULL,
 updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
 CONSTRAINT fk_wad_actor FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
UNIFIED_TABLES_DDL.push(`CREATE TABLE IF NOT EXISTS mail_system_settings (
 id INT NOT NULL PRIMARY KEY,
 enabled TINYINT NOT NULL DEFAULT 1,
 imap_host VARCHAR(180) NOT NULL DEFAULT 'mail.smarttechllc.am',
 imap_port INT NOT NULL DEFAULT 993,
 imap_security VARCHAR(16) NOT NULL DEFAULT 'tls',
 smtp_host VARCHAR(180) NOT NULL DEFAULT 'mail.smarttechllc.am',
 smtp_port INT NOT NULL DEFAULT 465,
 smtp_security VARCHAR(16) NOT NULL DEFAULT 'tls',
 allowed_hosts VARCHAR(512) NOT NULL DEFAULT 'mail.smarttechllc.am',
 allow_custom_host TINYINT NOT NULL DEFAULT 0,
 allow_custom_email TINYINT NOT NULL DEFAULT 0,
 auto_mode VARCHAR(32) NOT NULL DEFAULT 'auto_only',
 cpanel_url VARCHAR(255) NOT NULL DEFAULT '',
 cpanel_user VARCHAR(120) NOT NULL DEFAULT '',
 cpanel_token_enc TEXT NULL,
 signature_enabled TINYINT NOT NULL DEFAULT 1,
 signature_default_lang VARCHAR(12) NOT NULL DEFAULT 'auto',
 signatures_json MEDIUMTEXT NULL DEFAULT NULL,
 signature_logo_mime VARCHAR(40) NOT NULL DEFAULT '',
 signature_logo_b64 MEDIUMTEXT NULL DEFAULT NULL,
 mail_notify_enabled TINYINT NOT NULL DEFAULT 1,
 force_notifications TINYINT NOT NULL DEFAULT 1,
 updated_by BIGINT NULL DEFAULT NULL,
 updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
 CONSTRAINT fk_mss_actor FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
UNIFIED_TABLES_DDL.push(`CREATE TABLE IF NOT EXISTS user_mail_accounts (
 user_id BIGINT NOT NULL PRIMARY KEY,
 email VARCHAR(190) NOT NULL,
 display_name VARCHAR(160) NOT NULL DEFAULT '',
 imap_host VARCHAR(180) NOT NULL DEFAULT '',
 imap_port INT NOT NULL DEFAULT 993,
 imap_security VARCHAR(16) NOT NULL DEFAULT 'tls',
 smtp_host VARCHAR(180) NOT NULL DEFAULT '',
 smtp_port INT NOT NULL DEFAULT 465,
 smtp_security VARCHAR(16) NOT NULL DEFAULT 'tls',
 password_enc TEXT NULL,
 auth_mode VARCHAR(32) NOT NULL DEFAULT 'manual',
 status VARCHAR(32) NOT NULL DEFAULT 'connected',
 last_error VARCHAR(255) NOT NULL DEFAULT '',
 last_checked_at DATETIME NULL DEFAULT NULL,
 connected_at DATETIME NULL DEFAULT NULL,
 signature_lang VARCHAR(12) NOT NULL DEFAULT 'auto',
 signature_phone VARCHAR(64) NOT NULL DEFAULT '',
 signature_title VARCHAR(120) NOT NULL DEFAULT '',
 last_notified_uid BIGINT NOT NULL DEFAULT 0,
 last_inbox_uidnext BIGINT NOT NULL DEFAULT 0,
 last_inbox_sync_at DATETIME NULL DEFAULT NULL,
 updated_by BIGINT NULL DEFAULT NULL,
 updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
 KEY idx_uma_status (status),
 CONSTRAINT fk_uma_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
 CONSTRAINT fk_uma_actor FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
UNIFIED_TABLES_DDL.push(`CREATE TABLE IF NOT EXISTS user_mail_extras (
 account_id CHAR(36) NOT NULL PRIMARY KEY,
 user_id BIGINT NOT NULL,
 email VARCHAR(190) NOT NULL,
 display_name VARCHAR(160) NOT NULL DEFAULT '',
 imap_host VARCHAR(180) NOT NULL DEFAULT '',
 imap_port INT NOT NULL DEFAULT 993,
 imap_security VARCHAR(16) NOT NULL DEFAULT 'tls',
 smtp_host VARCHAR(180) NOT NULL DEFAULT '',
 smtp_port INT NOT NULL DEFAULT 465,
 smtp_security VARCHAR(16) NOT NULL DEFAULT 'tls',
 password_enc TEXT NULL,
 auth_mode VARCHAR(32) NOT NULL DEFAULT 'manual',
 status VARCHAR(32) NOT NULL DEFAULT 'connected',
 last_error VARCHAR(255) NOT NULL DEFAULT '',
 last_checked_at DATETIME NULL DEFAULT NULL,
 connected_at DATETIME NULL DEFAULT NULL,
 signature_lang VARCHAR(12) NOT NULL DEFAULT 'auto',
 signature_phone VARCHAR(64) NOT NULL DEFAULT '',
 signature_title VARCHAR(120) NOT NULL DEFAULT '',
 last_notified_uid BIGINT NOT NULL DEFAULT 0,
 last_inbox_uidnext BIGINT NOT NULL DEFAULT 0,
 last_inbox_sync_at DATETIME NULL DEFAULT NULL,
 updated_by BIGINT NULL DEFAULT NULL,
 updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
 UNIQUE KEY uq_extra_email (user_id, email),
 CONSTRAINT fk_extra_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
 CONSTRAINT fk_extra_actor FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
UNIFIED_TABLES_DDL.push(`CREATE TABLE IF NOT EXISTS company_shared_mailbox (
 id INT NOT NULL PRIMARY KEY,
 enabled TINYINT NOT NULL DEFAULT 0,
 email VARCHAR(190) NOT NULL DEFAULT '',
 display_name VARCHAR(160) NOT NULL DEFAULT '',
 imap_host VARCHAR(180) NOT NULL DEFAULT '',
 imap_port INT NOT NULL DEFAULT 993,
 imap_security VARCHAR(16) NOT NULL DEFAULT 'tls',
 smtp_host VARCHAR(180) NOT NULL DEFAULT '',
 smtp_port INT NOT NULL DEFAULT 465,
 smtp_security VARCHAR(16) NOT NULL DEFAULT 'tls',
 username VARCHAR(190) NOT NULL DEFAULT '',
 password_enc TEXT NULL,
 mcp_send_enabled TINYINT NOT NULL DEFAULT 0,
 mcp_allow_personal_mailboxes TINYINT NOT NULL DEFAULT 0,
 status VARCHAR(32) NOT NULL DEFAULT 'disconnected',
 last_error VARCHAR(255) NOT NULL DEFAULT '',
 last_checked_at DATETIME NULL DEFAULT NULL,
 connected_at DATETIME NULL DEFAULT NULL,
 updated_by BIGINT NULL DEFAULT NULL,
 updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
 CONSTRAINT fk_csm_actor FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
UNIFIED_TABLES_DDL.push(`CREATE TABLE IF NOT EXISTS mail_email_links (
 id BIGINT AUTO_INCREMENT PRIMARY KEY,
 mailbox_email VARCHAR(190) NOT NULL DEFAULT '',
 mailbox_folder VARCHAR(190) NOT NULL DEFAULT 'INBOX',
 uid BIGINT NOT NULL DEFAULT 0,
 message_id VARCHAR(255) NOT NULL DEFAULT '',
 thread_key VARCHAR(255) NOT NULL DEFAULT '',
 subject VARCHAR(512) NOT NULL DEFAULT '',
 from_address VARCHAR(190) NOT NULL DEFAULT '',
 from_name VARCHAR(190) NOT NULL DEFAULT '',
 email_date DATETIME NULL DEFAULT NULL,
 project_id BIGINT NOT NULL,
 task_id BIGINT NULL DEFAULT NULL,
 note TEXT NULL,
 created_by BIGINT NULL DEFAULT NULL,
 created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
 KEY idx_mel_project (project_id, created_at),
 KEY idx_mel_task (task_id),
 KEY idx_mel_message (message_id(191), thread_key(191)),
 CONSTRAINT fk_mel_project FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
 CONSTRAINT fk_mel_task FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
 CONSTRAINT fk_mel_actor FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
export const WORKSPACE_TABLES_DDL = UNIFIED_TABLES_DDL;

const SCHEMA_LEDGER = [
  ['001', '001_initial_schema.sql'],
  ['002', '002_security_and_rbac_hardening.sql'],
  ['003', '003_pii_documents_mfa_audit.sql'],
  ['004', '004_storage_and_file_sharing.sql'],
  ['005', '005_security_hardening_v132.sql'],
  ['006', '006_dual_database_and_work_logs.sql'],
  ['007', '007_user_permissions.sql'],
  ['008', '008_notifications.sql'],
  ['009', '009_user_settings.sql'],
  ['010', '010_task_approvals_and_checklists.sql'],
  ['011', '011_user_integrations.sql'],
  ['012', '012_unified_mysql_exclusive.sql'],
  ['013', '013_project_discussions.sql'],
  ['014', '014_activation_and_mentions.sql'],
  ['015', '015_user_soft_delete.sql'],
  ['016', '016_internal_attachment_storage.sql'],
  ['017', '017_task_reminders_and_positions.sql'],
  ['018', '018_employee_support_and_monitoring.sql'],
  ['019', '019_mcp_claude_integration.sql'],
  ['020', '020_nextcloud_control_and_telemetry.sql'],
  ['021', '021_system_diagnostics_and_recovery.sql'],
  ['022', '022_employee_presence_monitoring.sql'],
  ['023', '023_mcp_employee_permissions.sql'],
  ['024', '024_mcp_department_permissions.sql'],
  ['025', '025_employee_work_time_tracking.sql'],
  ['026', '026_admin_task_reminder_email_control.sql'],
  ['027', '027_recurring_tasks.sql'],
  ['028', '028_task_completion_tracking.sql'],
  ['029', '029_intelligent_task_workflow.sql'],
  ['030', '030_workspace_customization_and_onboarding.sql'],
  ['031', '031_background_file_storage.sql'],
  ['032', '032_webmail.sql'],
  ['033', '033_webmail_admin_managed_default.sql'],
  ['034', '034_webmail_signatures.sql'],
  ['035', '035_webmail_extra_accounts.sql'],
  ['036', '036_webmail_notifications.sql'],
  ['037', '037_mcp_cloud_folder_and_shared_mail.sql'],
];

function mysqlTableExists(db, table) {
  const row = db.get(
    'SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?',
    table
  );
  return Boolean(row);
}

function mysqlColumnExists(db, table, column) {
  const row = db.get(
    'SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?',
    table,
    column
  );
  return Boolean(row);
}

function mysqlIndexExists(db, table, indexName) {
  const row = db.get(
    'SELECT 1 FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ? LIMIT 1',
    table,
    indexName
  );
  return Boolean(row);
}

const SYSTEM_SETTINGS_COLUMN_SPECS = [
  { name: 'db_mode', ddl: "VARCHAR(32) NOT NULL DEFAULT 'mysql_only'", nullable: false },
  { name: 'mysql_host', ddl: "VARCHAR(191) NOT NULL DEFAULT 'localhost'", nullable: false },
  { name: 'mysql_port', ddl: 'INT NOT NULL DEFAULT 3306', nullable: false },
  { name: 'mysql_database', ddl: "VARCHAR(128) NOT NULL DEFAULT ''", nullable: false },
  { name: 'mysql_user', ddl: "VARCHAR(128) NOT NULL DEFAULT ''", nullable: false },
  { name: 'mysql_password_enc', ddl: 'TEXT NULL', nullable: true },
  { name: 'mysql_ssl_ca', ddl: 'TEXT NULL', nullable: true },
  { name: 'mysql_server_version', ddl: "VARCHAR(128) NOT NULL DEFAULT ''", nullable: false },
  { name: 'mysql_initialized_at', ddl: 'DATETIME NULL DEFAULT NULL', nullable: true },
  { name: 'mysql_schema_version', ddl: "VARCHAR(32) NOT NULL DEFAULT ''", nullable: false },
  { name: 'last_migrated_at', ddl: 'DATETIME NULL DEFAULT NULL', nullable: true },
  { name: 'last_migration_summary', ddl: 'MEDIUMTEXT NULL', nullable: true, expectedDataType: 'mediumtext' },
  { name: 'setup_completed_at', ddl: 'DATETIME NULL DEFAULT NULL', nullable: true },
  { name: 'setup_locked', ddl: 'TINYINT NOT NULL DEFAULT 0', nullable: false },
  { name: 'google_client_id', ddl: "VARCHAR(255) NOT NULL DEFAULT ''", nullable: false },
  { name: 'google_client_secret_enc', ddl: 'TEXT NULL', nullable: true },
  { name: 'google_api_key', ddl: "VARCHAR(255) NOT NULL DEFAULT ''", nullable: false },
  { name: 'google_app_id', ddl: "VARCHAR(128) NOT NULL DEFAULT ''", nullable: false },
  { name: 'google_redirect_uri', ddl: "VARCHAR(512) NOT NULL DEFAULT ''", nullable: false },
  { name: 'vapid_public_key', ddl: "VARCHAR(255) NOT NULL DEFAULT ''", nullable: false },
  { name: 'vapid_private_key_enc', ddl: 'TEXT NULL', nullable: true },
  { name: 'vapid_subject', ddl: "VARCHAR(255) NOT NULL DEFAULT ''", nullable: false },
  { name: 'updated_at', ddl: 'DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP', nullable: false },
];

/**
 * Adds missing columns and non-destructively normalizes pre-existing strict-mode
 * columns (e.g. legacy TEXT NOT NULL columns missing defaults) to match canonical DDL.
 */
function reconcileMysqlColumns(db, table, specs) {
  if (!mysqlTableExists(db, table)) return false;
  const rows = typeof db.all === 'function'
    ? db.all(
        `SELECT COLUMN_NAME AS colName, DATA_TYPE AS dataType, IS_NULLABLE AS isNullable, COLUMN_DEFAULT AS colDefault
         FROM information_schema.columns
         WHERE table_schema = DATABASE() AND table_name = ?`,
        table
      )
    : (db.raw?.query?.(
        `SELECT COLUMN_NAME AS colName, DATA_TYPE AS dataType, IS_NULLABLE AS isNullable, COLUMN_DEFAULT AS colDefault
         FROM information_schema.columns
         WHERE table_schema = DATABASE() AND table_name = ?`,
        [table]
      ) || []);
  // Lightweight mock DBs in unit tests may stub column lookups per-column rather than metadata rows.
  if (!rows.some(r => r.colName !== undefined || r.COLUMN_NAME !== undefined)) {
    let fallbackModified = false;
    for (const spec of specs) {
      if (ensureColumn(db, table, spec.name, spec.ddl)) fallbackModified = true;
    }
    return fallbackModified;
  }
  const existing = new Map(rows.map(r => [String(r.colName ?? r.COLUMN_NAME ?? '').toLowerCase(), {
    colName: r.colName ?? r.COLUMN_NAME,
    dataType: r.dataType ?? r.DATA_TYPE,
    isNullable: r.isNullable ?? r.IS_NULLABLE,
    colDefault: r.colDefault !== undefined ? r.colDefault : r.COLUMN_DEFAULT,
  }]));
  let modified = false;
  for (const spec of specs) {
    const cur = existing.get(spec.name.toLowerCase());
    if (!cur) {
      db.raw.query(`ALTER TABLE ${mysqlIdentifier(table)} ADD COLUMN ${mysqlIdentifier(spec.name)} ${spec.ddl}`);
      modified = true;
      continue;
    }
    const isNotNull = String(cur.isNullable || '').toUpperCase() === 'NO';
    const hasNoDefault = cur.colDefault === null || cur.colDefault === undefined;
    const needsNullableRelax = Boolean(spec.nullable) && isNotNull;
    const needsDefaultRestore = !spec.nullable && isNotNull && hasNoDefault;
    const needsTypeUpgrade = Boolean(spec.expectedDataType) && String(cur.dataType || '').toLowerCase() !== spec.expectedDataType;
    if (needsNullableRelax || needsDefaultRestore || needsTypeUpgrade) {
      db.raw.query(`ALTER TABLE ${mysqlIdentifier(table)} MODIFY COLUMN ${mysqlIdentifier(spec.name)} ${spec.ddl}`);
      modified = true;
    }
  }
  return modified;
}

function ensureColumn(db, table, column, columnDdl) {
  if (!mysqlTableExists(db, table) || mysqlColumnExists(db, table, column)) return false;
  db.raw.query(`ALTER TABLE ${mysqlIdentifier(table)} ADD COLUMN ${mysqlIdentifier(column)} ${columnDdl}`);
  return true;
}

function ensureIndex(db, table, indexName, colsSql) {
  if (!mysqlTableExists(db, table) || mysqlIndexExists(db, table, indexName)) return false;
  db.raw.query(`CREATE INDEX ${mysqlIdentifier(indexName)} ON ${mysqlIdentifier(table)} (${colsSql})`);
  return true;
}

function execUnifiedDdl(db, ddl) {
  try {
    db.raw.query(ddl);
  } catch (err) {
    const isFkErrno = err?.errno === 1005 || err?.errno === 150 || /Foreign key constraint is incorrectly formed|errno:\s*150/i.test(String(err?.message || ''));
    if (isFkErrno && /CREATE TABLE IF NOT EXISTS (?:task_checklist_items|external_file_links|push_subscriptions)/i.test(ddl)) {
      const noFkDdl = ddl.replace(/,\s*CONSTRAINT\s+fk_(?:tci|efl|push_sub)_[a-z0-9_]+\s+FOREIGN KEY[^)\n]*\([^)]+\)\s+REFERENCES\s+[^)\n]+(?:\([^)]+\))?(?:\s+ON DELETE\s+[A-Z ]+)?/gi, '');
      db.raw.query(noFkDdl);
      return;
    }
    if (isFkErrno && /CREATE TABLE IF NOT EXISTS project_discussion/i.test(ddl)) {
      const noFkDdl = ddl.replace(/,\s*CONSTRAINT\s+fk_pd[a-z]*_[a-z_]+\s+FOREIGN KEY\s*\([^)]*\)\s*REFERENCES\s+[a-z_]+\s*\([^)]*\)(?:\s+ON DELETE\s+(?:CASCADE|SET NULL))?/gi, '');
      db.raw.query(noFkDdl);
      return;
    }
    if (isFkErrno && /CREATE TABLE IF NOT EXISTS account_activations/i.test(ddl)) {
      const noFkDdl = ddl.replace(/,\s*CONSTRAINT\s+fk_act_[a-z_]+\s+FOREIGN KEY\s*\([^)]*\)\s*REFERENCES\s+[a-z_]+\s*\([^)]*\)(?:\s+ON DELETE\s+(?:CASCADE|SET NULL))?/gi, '');
      db.raw.query(noFkDdl);
      return;
    }
    throw err;
  }
}

const LEGACY_UNIFIED_CHECKSUM = 'mysql-unified-v012';

// Fixed canonical checksums for virtual ledger entries that do not have a standalone .sql file.
// Permanently decoupled from mutable UNIFIED_TABLES_DDL so future additive tables never invalidate historical rows.
const VIRTUAL_MIGRATION_CHECKSUMS = Object.freeze({
  '012': 'e7b196d8083434290a01e84b3c6fe645764e61e88c1bd095fcc90291be5488ff', // canonical v1.9.0+ ledger digest
});

// SHA-256 digests from prior published releases whose SQL files or virtual ledgers were later extended additively.
const HISTORICAL_MIGRATION_CHECKSUMS = Object.freeze({
  '012': new Set([
    '38279c987f71f6dec852eecdf201af834a88778a14f72b16a0a5d376d7c9b27c', // v1.8.2-v1.8.5 (schema 016)
  ]),
  '016': new Set([
    '1ced16b51a02a02afc12d052ae59bcfb22278c620021f0b8c2258ea36832c8e7', // v1.7.8 (LF)
    '3124dc6f50df15dc5a5477dc2854a6e962fc11749665d36c998060181f87505b', // v1.7.8 (CRLF)
  ]),
});

export function computeMysqlLedgerChecksum(ver, name, migrationsDir = MIGRATIONS_DIR) {
  const migPath = path.join(migrationsDir, name);
  if (fs.existsSync(migPath) && fs.statSync(migPath).isFile()) {
    return sha256Hex(fs.readFileSync(migPath, 'utf8'));
  }
  const key = String(ver);
  if (Object.hasOwn(VIRTUAL_MIGRATION_CHECKSUMS, key)) {
    return VIRTUAL_MIGRATION_CHECKSUMS[key];
  }
  return sha256Hex(`mysql-ledger|${ver}|${name}`);
}

export function computeAcceptedMysqlLedgerChecksums(ver, name, migrationsDir = MIGRATIONS_DIR) {
  const accepted = new Set([computeMysqlLedgerChecksum(ver, name, migrationsDir)]);
  const migPath = path.join(migrationsDir, name);
  if (fs.existsSync(migPath) && fs.statSync(migPath).isFile()) {
    const raw = fs.readFileSync(migPath, 'utf8');
    const lf = raw.replace(/\r\n/g, '\n');
    const crlf = lf.replace(/\n/g, '\r\n');
    accepted.add(sha256Hex(lf));
    accepted.add(sha256Hex(crlf));
  }
  const hist = HISTORICAL_MIGRATION_CHECKSUMS[String(ver)];
  if (hist) {
    for (const h of hist) accepted.add(h);
  }
  return accepted;
}

export function getExpectedMysqlSchemaChecksums(migrationsDir = MIGRATIONS_DIR) {
  const map = new Map();
  for (const [ver, name] of SCHEMA_LEDGER) {
    map.set(ver, {
      ver,
      name,
      checksum: computeMysqlLedgerChecksum(ver, name, migrationsDir),
      accepted: computeAcceptedMysqlLedgerChecksums(ver, name, migrationsDir),
    });
  }
  return map;
}

export function verifyAndRecordMysqlLedgerChecksums(db, { nowIso = new Date().toISOString(), migrationsDir = MIGRATIONS_DIR } = {}) {
  const hasMain = mysqlTableExists(db, 'schema_migrations');
  const hasWork = mysqlTableExists(db, 'work_schema_migrations');
  const expected = getExpectedMysqlSchemaChecksums(migrationsDir);
  const queryAll = (sql, ...p) => {
    if (typeof db.all === 'function') return db.all(sql, ...p);
    if (typeof db.query === 'function') return db.query(sql, p);
    if (typeof db.raw?.query === 'function') return db.raw.query(sql, ...p) || [];
    return [];
  };
  const execRun = (sql, ...p) => {
    if (typeof db.run === 'function') return db.run(sql, ...p);
    if (typeof db.query === 'function') return db.query(sql, p);
    if (typeof db.raw?.query === 'function') return db.raw.query(sql, ...p);
    return null;
  };
  const upgradableMain = new Set();
  const upgradableWork = new Set();

  if (hasMain) {
    for (const row of queryAll('SELECT version, name, checksum FROM schema_migrations')) {
      const ver = String(row.version);
      const exp = expected.get(ver);
      if (!exp) continue;
      const cur = String(row.checksum || '');
      if (!cur || cur === LEGACY_UNIFIED_CHECKSUM || exp.accepted.has(cur)) {
        if (cur !== exp.checksum) upgradableMain.add(ver);
        continue;
      }
      const err = new Error(`Migration checksum mismatch for schema_migrations v${row.version} (${row.name}): expected ${exp.checksum}, got ${cur}`);
      err.code = 'MIGRATION_CHECKSUM_MISMATCH';
      throw err;
    }
  }
  if (hasWork) {
    for (const row of queryAll('SELECT version, name, checksum FROM work_schema_migrations')) {
      const ver = String(row.version);
      const exp = expected.get(ver);
      if (!exp) continue;
      const cur = String(row.checksum || '');
      const isDualBaseline = String(row.name || '').endsWith('_workspace_baseline.sql');
      if (!cur || cur === LEGACY_UNIFIED_CHECKSUM || isDualBaseline || exp.accepted.has(cur)) {
        if (cur !== exp.checksum || String(row.name || '') !== exp.name) upgradableWork.add(ver);
        continue;
      }
      const err = new Error(`Migration checksum mismatch for work_schema_migrations v${row.version} (${row.name}): expected ${exp.checksum}, got ${cur}`);
      err.code = 'MIGRATION_CHECKSUM_MISMATCH';
      throw err;
    }
  }

  for (const [ver, name] of SCHEMA_LEDGER) {
    const checksum = expected.get(ver).checksum;
    if (hasMain) {
      execRun('INSERT IGNORE INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)', ver, name, checksum, nowIso);
      if (upgradableMain.has(ver)) {
        execRun('UPDATE schema_migrations SET checksum = ? WHERE version = ?', checksum, ver);
      } else {
        execRun(
          'UPDATE schema_migrations SET checksum = ? WHERE version = ? AND (checksum IS NULL OR checksum = ? OR checksum = ?)',
          checksum, ver, '', LEGACY_UNIFIED_CHECKSUM
        );
      }
    }
    if (hasWork && Number(ver) >= 6) {
      execRun('INSERT IGNORE INTO work_schema_migrations (version, name, checksum) VALUES (?, ?, ?)', ver, name, checksum);
      if (upgradableWork.has(ver)) {
        execRun('UPDATE work_schema_migrations SET name = ?, checksum = ? WHERE version = ?', name, checksum, ver);
      } else {
        execRun(
          'UPDATE work_schema_migrations SET checksum = ? WHERE version = ? AND (checksum IS NULL OR checksum = ? OR checksum = ?)',
          checksum, ver, '', LEGACY_UNIFIED_CHECKSUM
        );
      }
    }
  }
}

/**
 * Safely upgrades any pre-existing MySQL/MariaDB database (v006..v012) to unified schema v013.
 * Additive only: never drops tables, never deletes or overwrites rows, never blocks on legacy triggers.
 */
export function upgradeMysqlSchema(db) {
  const hasUsers = mysqlTableExists(db, 'users');
  if (!hasUsers) return null;

  const currentLedger = mysqlTableExists(db, 'work_schema_migrations')
    ? db.get('SELECT version FROM work_schema_migrations WHERE version = ?', MYSQL_SCHEMA_VERSION)
    : null;
  const currentMain = mysqlTableExists(db, 'schema_migrations')
    ? db.get('SELECT version FROM schema_migrations WHERE version = ?', MYSQL_SCHEMA_VERSION)
    : null;

  let changed = false;

  // Create any missing tables (e.g., auth/control/integration tables on an existing Dual-DB workspace)
  for (const ddl of UNIFIED_TABLES_DDL) {
    execUnifiedDdl(db, ddl);
  }
  db.raw.query('INSERT IGNORE INTO storage_settings (id) VALUES (1)');
  db.raw.query("INSERT IGNORE INTO reminder_settings (id, escalation_user_ids_json) VALUES (1, '[]')");
  db.raw.query('INSERT IGNORE INTO integration_monitoring_settings (id) VALUES (1)');
  db.raw.query(`INSERT IGNORE INTO mcp_settings (id, enabled, allowed_roles_json, allowed_scopes_json, personal_tokens_enabled, rate_limit_per_min) VALUES (1, 1, '["super_admin","admin","manager","employee"]', '["pm.read","pm.write","chat.read"]', 0, 120)`);

  // Upgrade pre-existing tables non-destructively with any missing columns
  const userAdditions = [
    ['failed_login_attempts', 'INT NOT NULL DEFAULT 0'],
    ['locked_until', 'BIGINT NULL DEFAULT NULL'],
    ['must_change_password', 'TINYINT NOT NULL DEFAULT 0'],
    ['password_changed_at', 'DATETIME NULL DEFAULT NULL'],
    ['mfa_enabled', 'TINYINT NOT NULL DEFAULT 0'],
    ['mfa_secret_enc', 'TEXT NULL'],
    ['mfa_pending_secret_enc', 'TEXT NULL'],
    ['mfa_pending_expires_at', 'BIGINT NULL DEFAULT NULL'],
    ['mfa_last_used_step', 'BIGINT NULL DEFAULT NULL'],
    ['permissions_json', 'MEDIUMTEXT NULL'],
    ['gender', "VARCHAR(16) NOT NULL DEFAULT 'unspecified'"],
    ['nationality', "VARCHAR(8) NOT NULL DEFAULT ''"],
    ['preferred_language', "VARCHAR(8) NOT NULL DEFAULT ''"],
    ['invite_status', "VARCHAR(24) NOT NULL DEFAULT ''"],
    ['invite_lang', "VARCHAR(8) NOT NULL DEFAULT ''"],
    ['invite_sent_at', 'DATETIME NULL DEFAULT NULL'],
    ['invite_error', "VARCHAR(255) NOT NULL DEFAULT ''"],
    ['account_status', "VARCHAR(24) NOT NULL DEFAULT 'active'"],
    ['activated_at', 'DATETIME NULL DEFAULT NULL'],
    ['deleted_at', 'DATETIME NULL DEFAULT NULL'],
    ['deleted_by', 'BIGINT NULL DEFAULT NULL'],
    ['original_email', 'VARCHAR(191) NULL DEFAULT NULL'],
    ['position_id', 'BIGINT NULL DEFAULT NULL'],
    ['department_id', 'BIGINT NULL DEFAULT NULL'],
    ['department', "VARCHAR(120) NOT NULL DEFAULT ''"],
    ['manager_id', 'BIGINT NULL DEFAULT NULL'],
    ['director_id', 'BIGINT NULL DEFAULT NULL'],
  ];
  for (const [col, def] of userAdditions) {
    if (ensureColumn(db, 'users', col, def)) changed = true;
  }
  ensureIndex(db, 'users', 'idx_users_deleted_at', 'deleted_at');
  ensureIndex(db, 'users', 'idx_users_account_status', 'account_status');
  ensureIndex(db, 'users', 'idx_users_position', 'position_id');
  ensureIndex(db, 'users', 'idx_users_department_id', 'department_id');
  ensureIndex(db, 'users', 'idx_users_manager', 'manager_id');
  ensureIndex(db, 'users', 'idx_users_director', 'director_id');
  if (ensureColumn(db, 'comments', 'mentions_json', 'MEDIUMTEXT NULL')) changed = true;
  if (ensureColumn(db, 'comments', 'created_source', "VARCHAR(32) NOT NULL DEFAULT 'web'")) changed = true;

  const userIntAdditions = [
    ['files_status', "VARCHAR(32) NOT NULL DEFAULT 'unknown'"],
    ['talk_status', "VARCHAR(32) NOT NULL DEFAULT 'unknown'"],
    ['last_attempt_at', 'DATETIME NULL DEFAULT NULL'],
    ['last_sync_at', 'DATETIME NULL DEFAULT NULL'],
    ['error_count', 'INT NOT NULL DEFAULT 0'],
    ['consecutive_failures', 'INT NOT NULL DEFAULT 0'],
    ['next_retry_after', 'DATETIME NULL DEFAULT NULL'],
  ];
  for (const [col, def] of userIntAdditions) {
    if (ensureColumn(db, 'user_integrations', col, def)) changed = true;
  }

  const taskAdditions = [
    ['workflow_type', "VARCHAR(16) NOT NULL DEFAULT 'task'"],
    ['approval_stage', "VARCHAR(32) NOT NULL DEFAULT 'none'"],
    ['manager_id', 'BIGINT NULL DEFAULT NULL'],
    ['director_id', 'BIGINT NULL DEFAULT NULL'],
    ['manager_approved_by', 'BIGINT NULL DEFAULT NULL'],
    ['manager_approved_at', 'DATETIME NULL DEFAULT NULL'],
    ['director_approved_by', 'BIGINT NULL DEFAULT NULL'],
    ['director_approved_at', 'DATETIME NULL DEFAULT NULL'],
    ['approval_note', 'TEXT NULL'],
    ['checklist_total', 'INT NOT NULL DEFAULT 0'],
    ['checklist_done', 'INT NOT NULL DEFAULT 0'],
    ['reminder_version', 'INT NOT NULL DEFAULT 1'],
    ['created_source', "VARCHAR(32) NOT NULL DEFAULT 'web'"],
    ['completed_at', 'DATETIME NULL DEFAULT NULL'],
    ['completed_by', 'BIGINT NULL DEFAULT NULL'],
    ['instructions', 'MEDIUMTEXT NULL'],
    ['workflow_status', "VARCHAR(32) NOT NULL DEFAULT 'assigned'"],
    ['reviewer_id', 'BIGINT NULL DEFAULT NULL'],
    ['started_at', 'DATETIME NULL DEFAULT NULL'],
    ['submitted_at', 'DATETIME NULL DEFAULT NULL'],
    ['archived_at', 'DATETIME NULL DEFAULT NULL'],
  ];
  for (const [col, def] of taskAdditions) {
    if (ensureColumn(db, 'tasks', col, def)) changed = true;
  }
  ensureIndex(db, 'tasks', 'idx_tasks_approval_stage', 'approval_stage, manager_id, director_id');
  ensureIndex(db, 'tasks', 'idx_tasks_workflow_status', 'workflow_status');
  ensureIndex(db, 'tasks', 'idx_tasks_reviewer', 'reviewer_id');
  const has029 = Boolean(currentMain) || (
    mysqlTableExists(db, 'schema_migrations')
    && Boolean(db.get('SELECT version FROM schema_migrations WHERE version = ?', '029'))
  );
  if (!has029 && mysqlTableExists(db, 'tasks')) {
    try {
      db.run(`UPDATE tasks SET workflow_status = CASE
        WHEN status = 'cancelled' THEN 'archived'
        WHEN status = 'done' OR approval_stage = 'approved' THEN 'completed'
        WHEN approval_stage = 'rejected' THEN 'revision_required'
        WHEN status = 'review' OR approval_stage IN ('manager_review', 'director_review') THEN 'under_review'
        WHEN status = 'progress' THEN 'in_progress'
        ELSE 'assigned'
      END`);
      db.run("UPDATE tasks SET archived_at = COALESCE(updated_at, CURRENT_TIMESTAMP) WHERE status = 'cancelled' AND archived_at IS NULL");
    } catch { /* non-fatal on partial legacy schemas */ }
    try {
      db.run(`INSERT IGNORE INTO task_participant_progress (task_id, user_id, role, status, started_at, updated_at)
        SELECT t.id, t.assignee_id, 'assignee',
               CASE
                 WHEN t.status = 'done' OR t.approval_stage = 'approved' THEN 'accepted'
                 WHEN t.approval_stage = 'rejected' THEN 'revision_required'
                 WHEN t.status = 'review' THEN 'submitted'
                 WHEN t.status = 'progress' THEN 'in_progress'
                 ELSE 'not_started'
               END,
               CASE WHEN t.status IN ('progress', 'review', 'done') THEN t.updated_at ELSE NULL END,
               COALESCE(t.updated_at, CURRENT_TIMESTAMP)
        FROM tasks t WHERE t.assignee_id IS NOT NULL`);
      db.run(`INSERT IGNORE INTO task_participant_progress (task_id, user_id, role, status, started_at, updated_at)
        SELECT tm.task_id, tm.user_id, 'coassignee',
               CASE
                 WHEN t.status = 'done' OR t.approval_stage = 'approved' THEN 'accepted'
                 WHEN t.approval_stage = 'rejected' THEN 'revision_required'
                 WHEN t.status = 'review' THEN 'submitted'
                 WHEN t.status = 'progress' THEN 'in_progress'
                 ELSE 'not_started'
               END,
               CASE WHEN t.status IN ('progress', 'review', 'done') THEN t.updated_at ELSE NULL END,
               COALESCE(t.updated_at, CURRENT_TIMESTAMP)
        FROM task_members tm
        JOIN tasks t ON t.id = tm.task_id
        WHERE tm.role = 'coassignee' AND tm.user_id <> COALESCE(t.assignee_id, -1)`);
    } catch { /* non-fatal on partial legacy schemas */ }
    changed = true;
  }
  const has026 = Boolean(currentMain) || (
    mysqlTableExists(db, 'schema_migrations')
    && Boolean(db.get('SELECT version FROM schema_migrations WHERE version = ?', '026'))
  );
  if (ensureColumn(db, 'notification_preferences', 'notify_email', 'TINYINT NOT NULL DEFAULT 0')) changed = true;
  if (ensureColumn(db, 'notification_preferences', 'task_reminder_email_allowed', 'TINYINT NOT NULL DEFAULT 1')) changed = true;
  if (!has026 && mysqlTableExists(db, 'notification_preferences')) {
    try {
      db.raw.query('ALTER TABLE `notification_preferences` MODIFY COLUMN `notify_email` TINYINT NOT NULL DEFAULT 0');
    } catch { /* non-fatal if column definition already matches */ }
    try {
      db.run('UPDATE notification_preferences SET notify_email = 0');
    } catch { /* non-fatal on pre-017 tables */ }
    changed = true;
  }

  ensureColumn(db, 'backup_history', 'format', "VARCHAR(32) NOT NULL DEFAULT 'sqlite_enc_v1'");
  ensureColumn(db, 'backup_history', 'notes', "VARCHAR(500) NOT NULL DEFAULT ''");
  if (reconcileMysqlColumns(db, 'system_settings', SYSTEM_SETTINGS_COLUMN_SPECS)) {
    changed = true;
  }
  ensureColumn(db, 'notifications', 'discussion_id', 'BIGINT NULL DEFAULT NULL');
  ensureColumn(db, 'notifications', 'target_url', "VARCHAR(255) NOT NULL DEFAULT ''");
  ensureColumn(db, 'schema_migrations', 'checksum', "VARCHAR(64) NOT NULL DEFAULT ''");
  if (mysqlTableExists(db, 'work_schema_migrations')) {
    ensureColumn(db, 'work_schema_migrations', 'checksum', "VARCHAR(64) NOT NULL DEFAULT ''");
  }
  ensureColumn(db, 'external_file_links', 'internal_file_id', 'BIGINT NULL DEFAULT NULL');
  ensureIndex(db, 'external_file_links', 'idx_efl_internal_file', 'internal_file_id');
  try {
    db.run(
      `INSERT IGNORE INTO mcp_settings (id, enabled, allowed_roles_json, allowed_scopes_json, personal_tokens_enabled, rate_limit_per_min)
       VALUES (1, 1, '["super_admin","admin","manager","employee"]', '["pm.read","pm.write","chat.read"]', 0, 120)`
    );
  } catch { /* non-fatal if table newly initialized */ }
  try {
    db.run('INSERT IGNORE INTO workspace_admin_defaults (id) VALUES (1)');
  } catch { /* non-fatal if table newly initialized */ }
  try {
    db.run('INSERT IGNORE INTO mail_system_settings (id) VALUES (1)');
  } catch { /* non-fatal if table newly initialized */ }
  try {
    db.run('INSERT IGNORE INTO company_shared_mailbox (id) VALUES (1)');
  } catch { /* non-fatal if table newly initialized */ }
  if (ensureColumn(db, 'user_workspace_backgrounds', 'storage_key', 'VARCHAR(128) NULL DEFAULT NULL')) changed = true;
  const has030 = Boolean(currentMain) || (
    mysqlTableExists(db, 'schema_migrations')
    && Boolean(db.get('SELECT version FROM schema_migrations WHERE version = ?', '030'))
  );
  if (!has030 && mysqlTableExists(db, 'user_onboarding_state') && mysqlTableExists(db, 'users')) {
    try {
      db.run(`INSERT IGNORE INTO user_onboarding_state (user_id, status, current_step, recommended_template)
        SELECT id, 'skipped', 1,
          CASE access
            WHEN 'super_admin' THEN 'management'
            WHEN 'admin' THEN 'management'
            WHEN 'manager' THEN 'project_management'
            WHEN 'hr' THEN 'standard'
            ELSE 'employee'
          END
        FROM users`);
    } catch { /* non-fatal on fresh schemas */ }
    changed = true;
  }
  try {
    db.run('INSERT IGNORE INTO nextcloud_control_settings (id) VALUES (1)');
  } catch { /* non-fatal if table newly initialized */ }
  try {
    db.run('INSERT IGNORE INTO diagnostic_settings (id) VALUES (1)');
  } catch { /* non-fatal if table newly initialized */ }
  try {
    db.run('INSERT IGNORE INTO presence_settings (id) VALUES (1)');
  } catch { /* non-fatal if table newly initialized */ }

  // Guard InnoDB row-size limits on upgrades from pre-v1.5.5 schemas where approval_note might be VARCHAR(1000)
  if (mysqlColumnExists(db, 'tasks', 'approval_note')) {
    const colInfo = db.get(
      "SELECT DATA_TYPE AS dt FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'tasks' AND column_name = 'approval_note'"
    );
    if (colInfo && String(colInfo.dt).toLowerCase() === 'varchar') {
      db.raw.query('ALTER TABLE `tasks` MODIFY COLUMN `approval_note` TEXT NULL');
      changed = true;
    }
  }

  const has033 = Boolean(currentMain) || (
    mysqlTableExists(db, 'schema_migrations')
    && Boolean(db.get('SELECT version FROM schema_migrations WHERE version = ?', '033'))
  );
  if (!has033 && mysqlTableExists(db, 'mail_system_settings')) {
    try {
      db.run("UPDATE mail_system_settings SET auto_mode = 'auto_only' WHERE id = 1 AND auto_mode = 'auto_and_manual'");
    } catch { /* non-fatal on newly initialized schemas */ }
    changed = true;
  }
  if (mysqlTableExists(db, 'notification_preferences')) {
    if (ensureColumn(db, 'notification_preferences', 'notify_mail', 'TINYINT NOT NULL DEFAULT 1')) changed = true;
  }
  if (mysqlTableExists(db, 'mail_system_settings')) {
    if (ensureColumn(db, 'mail_system_settings', 'signature_enabled', 'TINYINT NOT NULL DEFAULT 1')) changed = true;
    if (ensureColumn(db, 'mail_system_settings', 'signature_default_lang', "VARCHAR(12) NOT NULL DEFAULT 'auto'")) changed = true;
    if (ensureColumn(db, 'mail_system_settings', 'signatures_json', 'MEDIUMTEXT NULL DEFAULT NULL')) changed = true;
    if (ensureColumn(db, 'mail_system_settings', 'signature_logo_mime', "VARCHAR(40) NOT NULL DEFAULT ''")) changed = true;
    if (ensureColumn(db, 'mail_system_settings', 'signature_logo_b64', 'MEDIUMTEXT NULL DEFAULT NULL')) changed = true;
    if (ensureColumn(db, 'mail_system_settings', 'mail_notify_enabled', 'TINYINT NOT NULL DEFAULT 1')) changed = true;
    if (ensureColumn(db, 'mail_system_settings', 'force_notifications', 'TINYINT NOT NULL DEFAULT 1')) changed = true;
  }
  if (mysqlTableExists(db, 'user_mail_accounts')) {
    if (ensureColumn(db, 'user_mail_accounts', 'signature_lang', "VARCHAR(12) NOT NULL DEFAULT 'auto'")) changed = true;
    if (ensureColumn(db, 'user_mail_accounts', 'signature_phone', "VARCHAR(64) NOT NULL DEFAULT ''")) changed = true;
    if (ensureColumn(db, 'user_mail_accounts', 'signature_title', "VARCHAR(120) NOT NULL DEFAULT ''")) changed = true;
    if (ensureColumn(db, 'user_mail_accounts', 'last_notified_uid', 'BIGINT NOT NULL DEFAULT 0')) changed = true;
    if (ensureColumn(db, 'user_mail_accounts', 'last_inbox_uidnext', 'BIGINT NOT NULL DEFAULT 0')) changed = true;
    if (ensureColumn(db, 'user_mail_accounts', 'last_inbox_sync_at', 'DATETIME NULL DEFAULT NULL')) changed = true;
  }
  if (mysqlTableExists(db, 'projects')) {
    if (ensureColumn(db, 'projects', 'cloud_folder', "VARCHAR(512) NOT NULL DEFAULT ''")) changed = true;
  }
  if (mysqlTableExists(db, 'user_mail_extras')) {
    if (ensureColumn(db, 'user_mail_extras', 'last_notified_uid', 'BIGINT NOT NULL DEFAULT 0')) changed = true;
    if (ensureColumn(db, 'user_mail_extras', 'last_inbox_uidnext', 'BIGINT NOT NULL DEFAULT 0')) changed = true;
    if (ensureColumn(db, 'user_mail_extras', 'last_inbox_sync_at', 'DATETIME NULL DEFAULT NULL')) changed = true;
  }

  verifyAndRecordMysqlLedgerChecksums(db);

  if (!currentLedger || !currentMain || changed) {
    return MYSQL_SCHEMA_VERSION;
  }

  return null;
}

export const upgradeMysqlWorkspace = upgradeMysqlSchema;

/**
 * Initializes or non-destructively upgrades the unified MySQL/MariaDB database under a MySQL advisory lock.
 * Preserves existing tables and records cleanly across upgrades and restarts.
 */
export function initializeMysqlSchema(db, dbName = '') {
  const lockTarget = String(dbName || db.raw?.config?.database || db.get('SELECT DATABASE() AS d')?.d || 'default').toLowerCase();
  const initLockName = `stpm_init_${sha256Hex(lockTarget).slice(0, 24)}`;
  const lockRow = db.get('SELECT GET_LOCK(?, 20) AS acquired', initLockName);
  if (lockRow && Number(lockRow.acquired) !== 1) {
    throw new Error('База данных MySQL/MariaDB сейчас занята другой операцией инициализации. Повторите через несколько секунд.');
  }
  try {
    for (const ddl of UNIFIED_TABLES_DDL) {
      execUnifiedDdl(db, ddl);
    }
    db.raw.query('INSERT IGNORE INTO storage_settings (id) VALUES (1)');
    db.raw.query("INSERT IGNORE INTO reminder_settings (id, escalation_user_ids_json) VALUES (1, '[]')");
    db.raw.query('INSERT IGNORE INTO integration_monitoring_settings (id) VALUES (1)');
    db.raw.query('INSERT IGNORE INTO nextcloud_control_settings (id) VALUES (1)');
    db.raw.query('INSERT IGNORE INTO diagnostic_settings (id) VALUES (1)');
    db.raw.query('INSERT IGNORE INTO presence_settings (id) VALUES (1)');
    db.raw.query("INSERT IGNORE INTO workspace_admin_defaults (id, onboarding_enabled, role_templates_json, default_visible_sections_json, enabled_backgrounds_json, onboarding_steps_json, mandatory_steps_json, feature_hints_version) VALUES (1, 1, '{}', '[]', '[]', '[]', '[]', 1)");

    upgradeMysqlSchema(db);

    try {
      db.run(
        "UPDATE system_settings SET mysql_schema_version = ? WHERE id = 1 AND (mysql_schema_version IS NULL OR mysql_schema_version = '' OR mysql_schema_version < ?)",
        MYSQL_SCHEMA_VERSION,
        MYSQL_SCHEMA_VERSION
      );
    } catch { /* system_settings predates setup: nothing to update */ }

    return {
      ok: true,
      database: dbName || db.raw.config?.database || '',
      serverVersion: db.raw.serverVersion || '',
      schemaVersion: MYSQL_SCHEMA_VERSION,
      tables: UNIFIED_TABLES_DDL.length,
    };
  } finally {
    try { db.get('SELECT RELEASE_LOCK(?) AS r', initLockName); } catch { /* ignore */ }
  }
}

/**
 * Automatically recognizes an already-initialized MySQL/MariaDB database on startup and ensures
 * `system_settings` row id=1 reflects permanent MySQL-only locked state without ever overwriting
 * existing timestamps, encrypted credentials, integration configs, or user records.
 */
/**
 * Ensures the singleton `system_settings` row (id=1) exists using complete canonical defaults
 * without ever overwriting an existing configuration or `mysql_password_enc`.
 */
export function ensureSystemSettingsRow(db, nowSql = null) {
  const existing = db.get('SELECT id FROM system_settings WHERE id = 1');
  if (existing) return false;
  const ts = nowSql || new Date().toISOString().slice(0, 19).replace('T', ' ');
  const insertOp = db.engine === 'mysql' ? 'INSERT IGNORE' : 'INSERT OR IGNORE';
  db.run(
    `${insertOp} INTO system_settings (
       id, db_mode, mysql_host, mysql_port, mysql_database, mysql_user,
       mysql_password_enc, mysql_ssl_ca, mysql_server_version, mysql_initialized_at,
       mysql_schema_version, last_migrated_at, last_migration_summary,
       setup_completed_at, setup_locked, google_client_id, google_client_secret_enc,
       google_api_key, google_app_id, google_redirect_uri,
       vapid_public_key, vapid_private_key_enc, vapid_subject, updated_at
     ) VALUES (1, 'mysql_only', 'localhost', 3306, '', '', NULL, NULL, '', NULL, '', NULL, NULL, NULL, 0, '', NULL, '', '', '', '', NULL, '', ?)`,
    ts
  );
  return true;
}

function isIgnorableSettingsError(err) {
  return Boolean(
    err?.errno === 1146
    || err?.errno === 1054
    || err?.code === 'MYSQL_1146'
    || err?.code === 'MYSQL_1054'
    || err?.code === 'ER_NO_SUCH_TABLE'
    || err?.code === 'ER_BAD_FIELD_ERROR'
    || err?.code === 'DATABASE_UNAVAILABLE'
  );
}

/**
 * Synchronizes non-secret live MySQL metadata on `system_settings` row id=1 without
 * unnecessarily rewriting an unchanged configuration or touching `mysql_password_enc`.
 */
export function syncSystemSettingsFromLiveConfig(db, cfg, initRes = null) {
  if (!db || db.isSetupMemory || (typeof db.isConnected === 'function' && !db.isConnected()) || cfg.setupMode) return false;
  const mc = cfg.mysqlConfig || {};
  if (!mc.database || !mc.user) return false;
  const desiredHost = mc.host || '127.0.0.1';
  const desiredPort = Number(mc.port || 3306);
  const desiredSsl = mc.caFile || '';
  const serverVersion = initRes?.serverVersion || db.serverVersion || db.raw?.serverVersion || '';
  const schemaVersion = initRes?.schemaVersion || MYSQL_SCHEMA_VERSION;
  const nowSql = new Date().toISOString().slice(0, 19).replace('T', ' ');
  try {
    const existing = db.get(
      `SELECT id, db_mode, mysql_host, mysql_port, mysql_database, mysql_user,
              mysql_ssl_ca, mysql_server_version, mysql_initialized_at,
              mysql_schema_version, setup_completed_at, setup_locked
       FROM system_settings WHERE id = 1`
    );
    if (existing) {
      const schemaNeedsBump = !existing.mysql_schema_version || String(existing.mysql_schema_version) < schemaVersion;
      const versionChanged = Boolean(serverVersion) && String(existing.mysql_server_version || '') !== serverVersion;
      const sslChanged = Boolean(desiredSsl) && String(existing.mysql_ssl_ca || '') !== desiredSsl;
      const unchanged = existing.db_mode === 'mysql_only'
        && String(existing.mysql_host || '') === desiredHost
        && Number(existing.mysql_port || 0) === desiredPort
        && String(existing.mysql_database || '') === mc.database
        && String(existing.mysql_user || '') === mc.user
        && !sslChanged
        && !versionChanged
        && Boolean(existing.mysql_initialized_at)
        && !schemaNeedsBump
        && Boolean(existing.setup_completed_at)
        && Number(existing.setup_locked) === 1;
      if (unchanged) return true;
    } else {
      ensureSystemSettingsRow(db, nowSql);
    }

    // Use targeted UPDATE (never partial INSERT) so strict-mode defaults or mysql_password_enc are never affected
    db.run(
      `UPDATE system_settings
       SET db_mode = 'mysql_only',
           mysql_host = ?,
           mysql_port = ?,
           mysql_database = ?,
           mysql_user = ?,
           mysql_ssl_ca = CASE WHEN ? <> '' THEN ? ELSE mysql_ssl_ca END,
           mysql_server_version = CASE WHEN ? <> '' THEN ? ELSE mysql_server_version END,
           mysql_initialized_at = COALESCE(mysql_initialized_at, ?),
           mysql_schema_version = CASE WHEN mysql_schema_version IS NULL OR mysql_schema_version = '' OR mysql_schema_version < ? THEN ? ELSE mysql_schema_version END,
           setup_completed_at = COALESCE(setup_completed_at, ?),
           setup_locked = 1,
           updated_at = ?
       WHERE id = 1`,
      desiredHost,
      desiredPort,
      mc.database,
      mc.user,
      desiredSsl,
      desiredSsl,
      serverVersion,
      serverVersion,
      nowSql,
      schemaVersion,
      schemaVersion,
      nowSql,
      nowSql
    );
    return true;
  } catch (err) {
    if (isIgnorableSettingsError(err)) return false;
    throw err;
  }
}

export const initializeMysqlWorkspace = initializeMysqlSchema;
