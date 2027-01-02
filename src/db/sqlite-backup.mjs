import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensurePrivateDir, hardenFilePermissions, MIGRATIONS_DIR } from '../core/config.mjs';
import { mysqlIdentifier } from './mysql-db.mjs';
import { getMigrationFiles } from './migrate.mjs';

/**
 * Canonical topological export/migration table specifications covering all 40 live tables.
 * Each spec defines explicit columns, PKs, autoincrement flag, uniqueness keys, and per-table datetime columns
 * so UNIX epoch BIGINT columns (like sessions.created_at) are never confused with DATETIME columns.
 */
export const TABLE_SPECS = [
  {
    table: 'users',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [['email']],
    datetimeCols: new Set(['password_changed_at', 'invite_sent_at', 'activated_at', 'deleted_at', 'created_at', 'updated_at']),
    cols: [
      'id', 'name', 'title', 'email', 'password_hash', 'access', 'active',
      'failed_login_attempts', 'locked_until', 'must_change_password', 'password_changed_at',
      'mfa_enabled', 'mfa_secret_enc', 'mfa_pending_secret_enc', 'mfa_pending_expires_at',
      'mfa_last_used_step', 'permissions_json',
      'gender', 'nationality', 'preferred_language',
      'invite_status', 'invite_lang', 'invite_sent_at', 'invite_error',
      'account_status', 'activated_at', 'deleted_at', 'deleted_by', 'original_email',
      'position_id', 'department_id', 'department', 'manager_id', 'director_id',
      'created_at', 'updated_at',
    ],
    defaults: {
      title: '',
      access: 'employee',
      active: 1,
      failed_login_attempts: 0,
      locked_until: null,
      must_change_password: 0,
      password_changed_at: null,
      mfa_enabled: 0,
      mfa_secret_enc: null,
      mfa_pending_secret_enc: null,
      mfa_pending_expires_at: null,
      mfa_last_used_step: null,
      permissions_json: null,
      gender: 'unspecified',
      nationality: '',
      preferred_language: '',
      invite_status: '',
      invite_lang: '',
      invite_sent_at: null,
      invite_error: '',
      account_status: 'active',
      activated_at: null,
      deleted_at: null,
      deleted_by: null,
      original_email: null,
      position_id: null,
      department_id: null,
      department: '',
      manager_id: null,
      director_id: null,
    },
  },
  {
    table: 'job_positions',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [['name']],
    datetimeCols: new Set(['created_at', 'updated_at']),
    cols: ['id', 'name', 'department', 'active', 'created_by', 'created_at', 'updated_at'],
    defaults: { department: '', active: 1, created_by: null },
  },
  {
    table: 'departments',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [['name']],
    datetimeCols: new Set(['created_at', 'updated_at']),
    cols: ['id', 'name', 'description', 'head_user_id', 'active', 'created_by', 'created_at', 'updated_at'],
    defaults: { description: '', head_user_id: null, active: 1, created_by: null },
  },
  {
    table: 'sessions',
    pk: ['id'],
    autoInc: false,
    uniqueKeys: [['token_hash'], ['refresh_token_hash']],
    datetimeCols: new Set(),
    cols: [
      'id', 'token_hash', 'token_family', 'refresh_token_hash', 'prev_refresh_hash',
      'user_id', 'client_type', 'ip_address', 'user_agent', 'created_at',
      'last_used_at', 'expires_at', 'refresh_expires_at', 'revoked_at', 'revoked_reason', 'mfa_restricted',
    ],
    defaults: {
      token_family: '',
      refresh_token_hash: null,
      prev_refresh_hash: null,
      client_type: 'web',
      ip_address: '',
      user_agent: '',
      refresh_expires_at: null,
      revoked_at: null,
      revoked_reason: null,
      mfa_restricted: 0,
    },
  },
  {
    table: 'mfa_recovery_codes',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [],
    datetimeCols: new Set(),
    cols: ['id', 'user_id', 'code_hash', 'used_at', 'created_at'],
    defaults: { used_at: null },
  },
  {
    table: 'mfa_challenges',
    pk: ['challenge_id'],
    autoInc: false,
    uniqueKeys: [],
    datetimeCols: new Set(),
    cols: ['challenge_id', 'user_id', 'client_type', 'ip_address', 'attempts', 'expires_at', 'consumed_at'],
    defaults: { client_type: 'web', ip_address: '', attempts: 0, consumed_at: null },
  },
  {
    table: 'password_resets',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [['token_hash']],
    datetimeCols: new Set(),
    cols: ['id', 'user_id', 'token_hash', 'requested_by_ip', 'requested_by_user_id', 'expires_at', 'used_at', 'created_at'],
    defaults: { requested_by_ip: '', requested_by_user_id: null, used_at: null },
  },
  {
    table: 'account_activations',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [['token_hash']],
    datetimeCols: new Set(),
    cols: ['id', 'user_id', 'token_hash', 'created_by', 'expires_at', 'used_at', 'revoked_at', 'created_at'],
    defaults: { created_by: null, used_at: null, revoked_at: null },
  },
  {
    table: 'login_rate_limits',
    pk: ['bucket_key'],
    autoInc: false,
    uniqueKeys: [],
    datetimeCols: new Set(),
    cols: ['bucket_key', 'attempts', 'first_attempt_at', 'blocked_until', 'updated_at'],
    defaults: { attempts: 0, blocked_until: null },
  },
  {
    table: 'trusted_devices',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [['token_hash']],
    datetimeCols: new Set(),
    cols: ['id', 'user_id', 'token_hash', 'created_at', 'last_used_at', 'expires_at'],
    defaults: {},
  },
  {
    table: 'security_notifications',
    pk: ['user_id', 'kind'],
    autoInc: false,
    uniqueKeys: [],
    datetimeCols: new Set(),
    cols: ['user_id', 'kind', 'last_sent_at'],
    defaults: {},
  },
  {
    table: 'audit_logs',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [],
    datetimeCols: new Set(),
    cols: [
      'id', 'ts', 'actor_user_id', 'actor_role', 'action', 'target_type', 'target_id',
      'status', 'ip_address', 'user_agent', 'details_json', 'prev_hash', 'entry_hash',
    ],
    defaults: {
      actor_user_id: null,
      actor_role: null,
      target_type: null,
      target_id: null,
      status: 'success',
      ip_address: null,
      user_agent: null,
      details_json: null,
      prev_hash: '',
      entry_hash: '',
    },
  },
  {
    table: 'system_settings',
    pk: ['id'],
    autoInc: false,
    uniqueKeys: [],
    datetimeCols: new Set(['mysql_initialized_at', 'last_migrated_at', 'setup_completed_at', 'updated_at']),
    cols: [
      'id', 'db_mode', 'mysql_host', 'mysql_port', 'mysql_database', 'mysql_user',
      'mysql_password_enc', 'mysql_ssl_ca', 'mysql_server_version', 'mysql_initialized_at',
      'mysql_schema_version', 'last_migrated_at', 'last_migration_summary', 'setup_completed_at',
      'setup_locked', 'google_client_id', 'google_client_secret_enc', 'google_api_key',
      'google_app_id', 'google_redirect_uri', 'vapid_public_key', 'vapid_private_key_enc',
      'vapid_subject', 'updated_at',
    ],
    defaults: {
      db_mode: 'mysql_only',
      mysql_host: 'localhost',
      mysql_port: 3306,
      mysql_database: '',
      mysql_user: '',
      mysql_password_enc: '',
      mysql_ssl_ca: '',
      mysql_server_version: '',
      mysql_initialized_at: null,
      mysql_schema_version: '',
      last_migrated_at: null,
      last_migration_summary: '',
      setup_completed_at: null,
      setup_locked: 0,
      google_client_id: '',
      google_client_secret_enc: null,
      google_api_key: '',
      google_app_id: '',
      google_redirect_uri: '',
      vapid_public_key: '',
      vapid_private_key_enc: null,
      vapid_subject: '',
    },
  },
  {
    table: 'backup_history',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [['backup_id']],
    datetimeCols: new Set(['created_at', 'verified_at']),
    cols: [
      'id', 'backup_id', 'kind', 'file_path', 'sha256', 'size_bytes', 'encrypted',
      'verified', 'schema_version', 'created_by', 'created_at', 'verified_at', 'format', 'notes',
    ],
    defaults: { encrypted: 1, verified: 0, schema_version: '12', created_by: null, verified_at: null, format: 'sqlite_enc_v1', notes: '' },
  },
  {
    table: 'system_updates',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [['update_id']],
    datetimeCols: new Set(['started_at', 'finished_at']),
    cols: [
      'id', 'update_id', 'from_version', 'to_version', 'git_commit', 'release_sha256',
      'backup_id', 'status', 'initiated_by', 'started_at', 'finished_at', 'notes',
    ],
    defaults: {
      from_version: null, to_version: null, git_commit: null, release_sha256: null,
      backup_id: null, initiated_by: null, finished_at: null, notes: null,
    },
  },
  {
    table: 'user_integrations',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [['user_id', 'provider']],
    datetimeCols: new Set(['token_expires_at', 'last_checked_at', 'last_attempt_at', 'last_sync_at', 'next_retry_after', 'connected_at', 'updated_at']),
    cols: [
      'id', 'user_id', 'provider', 'base_url', 'auth_type', 'account_id', 'login_name',
      'account_email', 'account_name', 'access_secret_enc', 'refresh_secret_enc', 'token_expires_at',
      'scopes_json', 'capabilities_json', 'status', 'files_status', 'talk_status', 'last_error',
      'last_checked_at', 'last_attempt_at', 'last_sync_at', 'error_count', 'consecutive_failures',
      'next_retry_after', 'connected_at', 'updated_at',
    ],
    defaults: {
      base_url: '', auth_type: 'oauth2', account_id: '', login_name: '', account_email: '',
      account_name: '', access_secret_enc: null, refresh_secret_enc: null, token_expires_at: null,
      scopes_json: '[]', capabilities_json: '{}', status: 'connected', files_status: 'unknown', talk_status: 'unknown',
      last_error: '', last_checked_at: null, last_attempt_at: null, last_sync_at: null,
      error_count: 0, consecutive_failures: 0, next_retry_after: null,
    },
  },
  {
    table: 'integration_oauth_states',
    pk: ['state_hash'],
    autoInc: false,
    uniqueKeys: [],
    datetimeCols: new Set(['expires_at', 'created_at']),
    cols: ['state_hash', 'user_id', 'provider', 'base_url', 'redirect_uri', 'payload_enc', 'expires_at', 'created_at'],
    defaults: { base_url: '', redirect_uri: '' },
  },
  {
    table: 'employee_profiles',
    pk: ['user_id'],
    autoInc: false,
    uniqueKeys: [],
    datetimeCols: new Set(['updated_at']),
    cols: [
      'user_id', 'department', 'hire_date', 'employment_status',
      'phone_enc', 'address_enc', 'national_id_enc', 'emergency_contact_enc',
      'salary_enc', 'hr_notes_enc', 'updated_by', 'updated_at',
    ],
    defaults: {
      department: '', hire_date: null, employment_status: 'active',
      phone_enc: null, address_enc: null, national_id_enc: null,
      emergency_contact_enc: null, salary_enc: null, hr_notes_enc: null, updated_by: null,
    },
  },
  {
    table: 'projects',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [],
    datetimeCols: new Set(['created_at', 'updated_at']),
    cols: [
      'id', 'name', 'client', 'description', 'status', 'priority',
      'start_date', 'deadline', 'owner_id', 'budget', 'cloud_folder', 'created_at', 'updated_at',
    ],
    defaults: {
      client: '', description: '', status: 'planning', priority: 'medium',
      start_date: null, deadline: null, owner_id: null, budget: null, cloud_folder: '',
    },
  },
  {
    table: 'project_members',
    pk: ['project_id', 'user_id'],
    autoInc: false,
    uniqueKeys: [],
    datetimeCols: new Set(['added_at']),
    cols: ['project_id', 'user_id', 'role', 'added_at'],
    defaults: { role: 'member' },
  },
  {
    table: 'tasks',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [],
    datetimeCols: new Set(['created_at', 'updated_at', 'manager_approved_at', 'director_approved_at', 'completed_at', 'started_at', 'submitted_at', 'archived_at']),
    cols: [
      'id', 'project_id', 'title', 'description', 'status', 'priority',
      'assignee_id', 'due_date', 'estimate', 'created_by', 'created_at', 'updated_at',
      'workflow_type', 'approval_stage', 'manager_id', 'director_id',
      'manager_approved_by', 'manager_approved_at', 'director_approved_by', 'director_approved_at',
      'approval_note', 'checklist_total', 'checklist_done', 'reminder_version', 'created_source',
      'completed_at', 'completed_by',
      'instructions', 'workflow_status', 'reviewer_id', 'started_at', 'submitted_at', 'archived_at',
    ],
    defaults: {
      description: '', status: 'todo', priority: 'medium', assignee_id: null, due_date: null,
      estimate: null, created_by: null, workflow_type: 'task', approval_stage: 'none', created_source: 'web',
      manager_id: null, director_id: null, manager_approved_by: null, manager_approved_at: null,
      director_approved_by: null, director_approved_at: null, approval_note: '', checklist_total: 0, checklist_done: 0, reminder_version: 1,
      completed_at: null, completed_by: null,
      instructions: '', workflow_status: 'assigned', reviewer_id: null, started_at: null, submitted_at: null, archived_at: null,
    },
  },
  {
    table: 'task_checklist_items',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [],
    datetimeCols: new Set(['checked_at', 'created_at']),
    cols: ['id', 'task_id', 'position', 'title', 'done', 'checked_by', 'checked_at', 'created_by', 'created_at'],
    defaults: { position: 0, done: 0, checked_by: null, checked_at: null, created_by: null },
  },
  {
    table: 'task_members',
    pk: ['task_id', 'user_id'],
    autoInc: false,
    uniqueKeys: [],
    datetimeCols: new Set(),
    cols: ['task_id', 'user_id', 'role'],
    defaults: {},
  },
  {
    table: 'comments',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [],
    datetimeCols: new Set(['created_at']),
    cols: ['id', 'task_id', 'user_id', 'body', 'mentions_json', 'created_source', 'created_at'],
    defaults: { user_id: null, mentions_json: null, created_source: 'web' },
  },
  {
    table: 'work_logs',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [],
    datetimeCols: new Set(['created_at', 'updated_at']),
    cols: ['id', 'project_id', 'task_id', 'user_id', 'work_date', 'hours', 'description', 'billable', 'created_at', 'updated_at'],
    defaults: { task_id: null, description: '', billable: 1 },
  },
  {
    table: 'documents',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [['uuid']],
    datetimeCols: new Set(['created_at']),
    cols: [
      'id', 'uuid', 'scope', 'owner_user_id', 'project_id', 'task_id',
      'uploaded_by', 'original_name', 'stored_name', 'mime_type', 'size_bytes', 'sha256', 'encrypted', 'created_at',
    ],
    defaults: { owner_user_id: null, project_id: null, task_id: null, uploaded_by: null, encrypted: 1 },
  },
  {
    table: 'storage_settings',
    pk: ['id'],
    autoInc: false,
    uniqueKeys: [],
    datetimeCols: new Set(['updated_at']),
    cols: [
      'id', 'default_max_storage_bytes', 'default_max_file_bytes',
      'default_daily_upload_bytes', 'default_daily_download_bytes', 'default_allowed_extensions',
      'default_retention_days', 'hosting_quota_bytes', 'warn_pct', 'notify_pct',
      'block_upload_pct', 'critical_pct', 'max_concurrent_transfers', 'temp_ttl_hours',
      'trash_retention_days', 'log_retention_days', 'updated_by', 'updated_at',
    ],
    defaults: { hosting_quota_bytes: null, updated_by: null },
  },
  {
    table: 'user_storage_quotas',
    pk: ['user_id'],
    autoInc: false,
    uniqueKeys: [],
    datetimeCols: new Set(['updated_at']),
    cols: [
      'user_id', 'max_storage_bytes', 'max_file_bytes', 'daily_upload_bytes',
      'daily_download_bytes', 'allowed_extensions', 'can_upload', 'can_download',
      'retention_days', 'updated_by', 'updated_at',
    ],
    defaults: {
      max_storage_bytes: null, max_file_bytes: null, daily_upload_bytes: null, daily_download_bytes: null,
      allowed_extensions: null, can_upload: 1, can_download: 1, retention_days: null, updated_by: null,
    },
  },
  {
    table: 'folders',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [],
    datetimeCols: new Set(['created_at']),
    cols: ['id', 'owner_id', 'parent_id', 'name', 'created_at'],
    sortRows: rows => {
      const byId = new Map(rows.map(r => [r.id, r]));
      const remaining = new Map(rows.map(r => [r.id, r]));
      const ordered = [];
      let moved = true;
      while (remaining.size && moved) {
        moved = false;
        for (const [id, row] of [...remaining.entries()]) {
          const pid = row.parent_id;
          if (!pid || pid === id || !remaining.has(pid)) {
            ordered.push(pid === id || (pid && !byId.has(pid)) ? { ...row, parent_id: null } : row);
            remaining.delete(id);
            moved = true;
          }
        }
      }
      for (const row of remaining.values()) ordered.push({ ...row, parent_id: null });
      return ordered;
    },
    defaults: { parent_id: null },
  },
  {
    table: 'file_blobs',
    pk: ['sha256'],
    autoInc: false,
    uniqueKeys: [],
    datetimeCols: new Set(['created_at']),
    cols: ['sha256', 'stored_name', 'size_bytes', 'encrypted_bytes', 'ref_count', 'created_at'],
    defaults: { ref_count: 1 },
  },
  {
    table: 'files',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [['uuid']],
    datetimeCols: new Set(['trashed_at', 'expires_at', 'created_at', 'updated_at']),
    cols: [
      'id', 'uuid', 'owner_id', 'folder_id', 'task_id', 'project_id', 'blob_sha256',
      'original_name', 'mime_type', 'ext', 'size_bytes', 'status', 'trashed_at', 'expires_at', 'created_at', 'updated_at',
    ],
    defaults: { folder_id: null, task_id: null, project_id: null, status: 'active', trashed_at: null, expires_at: null },
  },
  {
    table: 'file_shares',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [['file_id', 'shared_with']],
    datetimeCols: new Set(['expires_at', 'created_at']),
    cols: ['id', 'file_id', 'shared_by', 'shared_with', 'permission', 'note', 'expires_at', 'created_at'],
    defaults: { permission: 'download', note: '', expires_at: null },
  },
  {
    table: 'file_transfer_logs',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [],
    datetimeCols: new Set(['created_at']),
    cols: ['id', 'user_id', 'file_id', 'direction', 'bytes', 'status', 'error_reason', 'ip_address', 'created_at'],
    defaults: { user_id: null, file_id: null, bytes: 0, error_reason: null, ip_address: '' },
  },
  {
    table: 'upload_reservations',
    pk: ['reservation_id'],
    autoInc: false,
    uniqueKeys: [],
    datetimeCols: new Set(),
    cols: ['reservation_id', 'user_id', 'reserved_bytes', 'temp_path', 'expires_at', 'created_at'],
    defaults: {},
  },
  {
    table: 'storage_alerts',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [],
    datetimeCols: new Set(['created_at']),
    cols: ['id', 'level', 'used_pct', 'message', 'acknowledged', 'created_at'],
    defaults: { acknowledged: 0 },
  },
  {
    table: 'notification_preferences',
    pk: ['user_id'],
    autoInc: false,
    uniqueKeys: [],
    datetimeCols: new Set(['updated_at']),
    cols: ['user_id', 'enabled', 'notify_assigned', 'notify_updated', 'notify_mail', 'notify_email', 'task_reminder_email_allowed', 'mobile_push_token', 'mobile_platform', 'updated_at'],
    defaults: { enabled: 1, notify_assigned: 1, notify_updated: 1, notify_mail: 1, notify_email: 0, task_reminder_email_allowed: 1, mobile_push_token: null, mobile_platform: null },
  },
  {
    table: 'notifications',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [],
    datetimeCols: new Set(['read_at', 'created_at']),
    cols: ['id', 'user_id', 'type', 'title', 'body', 'task_id', 'project_id', 'discussion_id', 'target_url', 'actor_user_id', 'read_at', 'created_at'],
    defaults: { body: '', task_id: null, project_id: null, discussion_id: null, target_url: '', actor_user_id: null, read_at: null },
  },
  {
    table: 'push_subscriptions',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [['endpoint_hash']],
    datetimeCols: new Set(['last_success_at', 'created_at', 'updated_at']),
    cols: [
      'id', 'user_id', 'endpoint_hash', 'endpoint', 'p256dh', 'auth_enc',
      'user_agent', 'app_version', 'fail_count', 'last_error', 'last_success_at', 'created_at', 'updated_at',
    ],
    defaults: { user_agent: '', app_version: '', fail_count: 0, last_error: '', last_success_at: null },
  },
  {
    table: 'user_preferences',
    pk: ['user_id'],
    autoInc: false,
    uniqueKeys: [],
    datetimeCols: new Set(['updated_at']),
    cols: ['user_id', 'prefs_json', 'updated_at'],
    defaults: {},
  },
  {
    table: 'user_avatars',
    pk: ['user_id'],
    autoInc: false,
    uniqueKeys: [],
    datetimeCols: new Set(['updated_at']),
    cols: ['user_id', 'mime', 'data_b64', 'version', 'updated_at'],
    defaults: { version: 1 },
  },
  {
    table: 'external_file_links',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [],
    datetimeCols: new Set(['created_at']),
    cols: [
      'id', 'provider', 'remote_file_id', 'file_name', 'mime_type', 'size_bytes',
      'web_url', 'preview_url', 'target_type', 'project_id', 'task_id', 'comment_id',
      'owner_user_id', 'doc_scope', 'attached_by', 'internal_file_id', 'created_at',
    ],
    defaults: {
      provider: 'google_drive',
      mime_type: 'application/octet-stream',
      size_bytes: 0,
      preview_url: '',
      project_id: null,
      task_id: null,
      comment_id: null,
      owner_user_id: null,
      doc_scope: '',
      attached_by: null,
      internal_file_id: null,
    },
  },
  // v013: project suggestions & discussions.
  {
    table: 'project_discussions',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [],
    datetimeCols: new Set(['last_activity_at', 'created_at', 'updated_at']),
    cols: [
      'id', 'project_id', 'kind', 'title', 'body', 'status', 'author_id', 'converted_task_id',
      'mentions_json', 'reply_count', 'last_activity_at', 'created_at', 'updated_at',
    ],
    defaults: { kind: 'suggestion', body: '', status: 'pending', author_id: null, converted_task_id: null, mentions_json: '[]', reply_count: 0 },
  },
  {
    table: 'project_discussion_replies',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [],
    datetimeCols: new Set(['created_at']),
    cols: ['id', 'discussion_id', 'author_id', 'body', 'mentions_json', 'created_at'],
    defaults: { author_id: null, mentions_json: '[]' },
  },
  {
    table: 'project_discussion_attachments',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [],
    datetimeCols: new Set(['created_at']),
    cols: ['id', 'discussion_id', 'reply_id', 'file_id', 'added_by', 'created_at'],
    defaults: { reply_id: null, added_by: null },
  },
  {
    table: 'project_discussion_events',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [],
    datetimeCols: new Set(['created_at']),
    cols: ['id', 'discussion_id', 'actor_id', 'event', 'from_status', 'to_status', 'task_id', 'note', 'created_at'],
    defaults: { actor_id: null, from_status: null, to_status: null, task_id: null, note: '' },
  },
  {
    table: 'reminder_settings',
    pk: ['id'],
    autoInc: false,
    uniqueKeys: [],
    datetimeCols: new Set(['updated_at']),
    cols: [
      'id', 'enabled', 'timezone', 'intervals_hours_json', 'notify_due_today', 'notify_overdue_daily',
      'notify_manager_on_due', 'notify_director_on_overdue', 'notify_creator_on_overdue', 'escalation_user_ids_json',
      'channel_in_app', 'channel_push', 'channel_email', 'updated_by', 'updated_at',
    ],
    defaults: {
      enabled: 1, timezone: 'Asia/Yerevan', intervals_hours_json: '[48,24]',
      notify_due_today: 1, notify_overdue_daily: 1, notify_manager_on_due: 1,
      notify_director_on_overdue: 1, notify_creator_on_overdue: 1, escalation_user_ids_json: '[]',
      channel_in_app: 1, channel_push: 1, channel_email: 1, updated_by: null,
    },
  },
  {
    table: 'task_reminder_logs',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [['task_id', 'stage_key', 'due_date', 'reminder_version', 'recipient_user_id', 'assignee_scope']],
    datetimeCols: new Set(['sent_at']),
    cols: ['id', 'task_id', 'stage_key', 'due_date', 'reminder_version', 'assignee_scope', 'recipient_user_id', 'recipient_role', 'channels_json', 'status', 'sent_at'],
    defaults: { reminder_version: 1, assignee_scope: '', channels_json: '[]', status: 'sent' },
  },
  {
    table: 'integration_monitoring_settings',
    pk: ['id'],
    autoInc: false,
    uniqueKeys: [],
    datetimeCols: new Set(['updated_at']),
    cols: [
      'id', 'enabled', 'check_interval_seconds', 'request_timeout_ms', 'retry_backoff_seconds',
      'max_retries', 'notify_super_admin_on_failure', 'incident_retention_days', 'updated_by', 'updated_at',
    ],
    defaults: {
      enabled: 1, check_interval_seconds: 300, request_timeout_ms: 5000, retry_backoff_seconds: 120,
      max_retries: 2, notify_super_admin_on_failure: 1, incident_retention_days: 90, updated_by: null,
    },
  },
  {
    table: 'integration_connection_history',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [],
    datetimeCols: new Set(['checked_at', 'succeeded_at']),
    cols: [
      'id', 'user_id', 'provider', 'status', 'files_ok', 'talk_ok', 'drive_ok',
      'sanitized_error', 'error_code', 'checked_at', 'succeeded_at', 'duration_ms', 'trigger_source',
    ],
    defaults: {
      files_ok: null, talk_ok: null, drive_ok: null, sanitized_error: '', error_code: '',
      succeeded_at: null, duration_ms: 0, trigger_source: 'manual',
    },
  },
  {
    table: 'support_requests',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [['request_code']],
    datetimeCols: new Set(['read_by_admin_at', 'read_by_employee_at', 'resolved_at', 'archived_at', 'last_activity_at', 'created_at', 'updated_at']),
    cols: [
      'id', 'request_code', 'employee_id', 'subject', 'description', 'category', 'priority', 'status', 'progress',
      'unread_by_admin', 'unread_by_employee', 'read_by_admin_at', 'read_by_employee_at',
      'resolution_description', 'resolved_by', 'resolved_at', 'archived_at', 'converted_task_id',
      'linked_incident_id', 'last_activity_at', 'created_at', 'updated_at',
    ],
    defaults: {
      priority: 'medium', status: 'new', progress: 0, unread_by_admin: 1, unread_by_employee: 0,
      read_by_admin_at: null, read_by_employee_at: null, resolution_description: '', resolved_by: null,
      resolved_at: null, archived_at: null, converted_task_id: null, linked_incident_id: null,
    },
  },
  {
    table: 'support_request_messages',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [],
    datetimeCols: new Set(['created_at']),
    cols: ['id', 'request_id', 'author_user_id', 'message_type', 'body', 'progress_value', 'status_value', 'created_at'],
    defaults: { author_user_id: null, message_type: 'reply', body: '', progress_value: null, status_value: null },
  },
  {
    table: 'support_request_attachments',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [],
    datetimeCols: new Set(['created_at']),
    cols: ['id', 'request_id', 'message_id', 'file_id', 'uploaded_by', 'created_at'],
    defaults: { message_id: null, uploaded_by: null },
  },
  {
    table: 'employee_incidents',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [['incident_code']],
    datetimeCols: new Set(['first_seen_at', 'last_seen_at', 'resolved_at', 'created_at', 'updated_at']),
    cols: [
      'id', 'incident_code', 'employee_id', 'component', 'category', 'severity', 'sanitized_message',
      'error_code', 'correlation_id', 'occurrences', 'first_seen_at', 'last_seen_at', 'status', 'dedupe_key',
      'investigation_notes', 'resolution_notes', 'resolved_by', 'resolved_at', 'converted_task_id',
      'linked_request_id', 'created_at', 'updated_at',
    ],
    defaults: {
      employee_id: null, severity: 'medium', sanitized_message: '', error_code: '', correlation_id: '',
      occurrences: 1, status: 'new', dedupe_key: '', investigation_notes: '', resolution_notes: '',
      resolved_by: null, resolved_at: null, converted_task_id: null, linked_request_id: null,
    },
  },
  {
    table: 'mcp_settings',
    pk: ['id'],
    autoInc: false,
    uniqueKeys: [],
    datetimeCols: new Set(['updated_at']),
    cols: ['id', 'enabled', 'allowed_roles_json', 'allowed_scopes_json', 'personal_tokens_enabled', 'rate_limit_per_min', 'updated_by', 'updated_at'],
    defaults: {
      enabled: 1,
      allowed_roles_json: '["super_admin","admin","manager","employee"]',
      allowed_scopes_json: '["pm.read","pm.write","chat.read"]',
      personal_tokens_enabled: 0,
      rate_limit_per_min: 120,
      updated_by: null,
    },
  },
  {
    table: 'mcp_oauth_clients',
    pk: ['client_id'],
    autoInc: false,
    uniqueKeys: [],
    datetimeCols: new Set(['created_at', 'updated_at']),
    cols: [
      'client_id', 'client_name', 'client_uri', 'redirect_uris_json', 'grant_types_json',
      'scope', 'token_endpoint_auth_method', 'client_secret_hash', 'is_dynamic', 'is_verified_claude',
      'created_at', 'updated_at',
    ],
    defaults: {
      client_name: '', client_uri: '', redirect_uris_json: '[]',
      grant_types_json: '["authorization_code","refresh_token"]', scope: 'pm.read',
      token_endpoint_auth_method: 'none', client_secret_hash: '', is_dynamic: 1, is_verified_claude: 0,
    },
  },
  {
    table: 'mcp_oauth_codes',
    pk: ['code_hash'],
    autoInc: false,
    uniqueKeys: [],
    datetimeCols: new Set(['expires_at', 'consumed_at', 'created_at']),
    cols: [
      'code_hash', 'client_id', 'user_id', 'redirect_uri', 'scope', 'resource',
      'code_challenge', 'code_challenge_method', 'mfa_verified', 'expires_at', 'consumed_at', 'created_at',
    ],
    defaults: { scope: 'pm.read', resource: '', code_challenge_method: 'S256', mfa_verified: 1, consumed_at: null },
  },
  {
    table: 'mcp_connections',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [],
    datetimeCols: new Set(['last_request_at', 'expires_at', 'revoked_at', 'created_at', 'updated_at']),
    cols: [
      'id', 'user_id', 'client_id', 'client_name', 'connection_type', 'label', 'scopes', 'resource',
      'is_verified_claude', 'token_family_id', 'total_requests', 'last_request_at', 'last_error',
      'expires_at', 'revoked_at', 'revoked_by', 'revoked_reason', 'created_at', 'updated_at',
    ],
    defaults: {
      client_name: '', connection_type: 'oauth', label: '', scopes: 'pm.read', resource: '',
      is_verified_claude: 0, token_family_id: '', total_requests: 0, last_request_at: null, last_error: '',
      expires_at: null, revoked_at: null, revoked_by: null, revoked_reason: '',
    },
  },
  {
    table: 'mcp_tokens',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [['token_hash']],
    datetimeCols: new Set(['expires_at', 'rotated_at', 'revoked_at', 'last_used_at', 'created_at']),
    cols: [
      'id', 'connection_id', 'user_id', 'token_type', 'token_hash', 'token_prefix', 'token_family_id',
      'scopes', 'resource', 'expires_at', 'rotated_at', 'revoked_at', 'last_used_at', 'created_at',
    ],
    defaults: {
      token_prefix: '', token_family_id: '', scopes: 'pm.read', resource: '',
      rotated_at: null, revoked_at: null, last_used_at: null,
    },
  },
  {
    table: 'mcp_idempotency_keys',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [['user_id', 'tool_name', 'idempotency_key']],
    datetimeCols: new Set(['created_at', 'expires_at']),
    cols: ['id', 'user_id', 'tool_name', 'idempotency_key', 'request_hash', 'response_json', 'created_at', 'expires_at'],
    defaults: { response_json: '{}' },
  },
  {
    table: 'mcp_rate_limits',
    pk: ['bucket_key'],
    autoInc: false,
    uniqueKeys: [],
    datetimeCols: new Set(['updated_at']),
    cols: ['bucket_key', 'window_start', 'request_count', 'updated_at'],
    defaults: { request_count: 1 },
  },
  {
    table: 'nextcloud_control_settings',
    pk: ['id'],
    autoInc: false,
    uniqueKeys: [],
    datetimeCols: new Set(['emergency_updated_at', 'updated_at']),
    cols: [
      'id', 'operating_mode', 'pause_background', 'suspend_all', 'emergency_reason',
      'emergency_updated_by', 'emergency_updated_at',
      'auto_connect_enabled', 'auto_auth_verify_enabled', 'background_monitoring_enabled',
      'auto_reconnect_enabled', 'files_background_sync_enabled', 'talk_background_polling_enabled',
      'unread_polling_enabled', 'auto_incident_recovery_enabled', 'scheduled_verification_enabled',
      'global_rpm_limit', 'per_user_rpm_limit', 'max_concurrent_requests',
      'monitoring_interval_seconds', 'talk_poll_interval_seconds', 'files_refresh_interval_seconds',
      'request_timeout_ms', 'retry_interval_seconds', 'max_retry_attempts',
      'rate_limit_cooldown_seconds', 'circuit_breaker_recovery_seconds', 'high_latency_threshold_ms',
      'updated_by', 'updated_at',
    ],
    defaults: {
      operating_mode: 'balanced',
      pause_background: 0,
      suspend_all: 0,
      emergency_reason: '',
      emergency_updated_by: null,
      emergency_updated_at: null,
      auto_connect_enabled: 1,
      auto_auth_verify_enabled: 0,
      background_monitoring_enabled: 1,
      auto_reconnect_enabled: 0,
      files_background_sync_enabled: 0,
      talk_background_polling_enabled: 0,
      unread_polling_enabled: 0,
      auto_incident_recovery_enabled: 1,
      scheduled_verification_enabled: 1,
      global_rpm_limit: 120,
      per_user_rpm_limit: 30,
      max_concurrent_requests: 3,
      monitoring_interval_seconds: 3600,
      talk_poll_interval_seconds: 20,
      files_refresh_interval_seconds: 60,
      request_timeout_ms: 10000,
      retry_interval_seconds: 120,
      max_retry_attempts: 1,
      rate_limit_cooldown_seconds: 60,
      circuit_breaker_recovery_seconds: 60,
      high_latency_threshold_ms: 4000,
      updated_by: null,
    },
  },
  {
    table: 'nextcloud_runtime_state',
    pk: ['installation_key'],
    autoInc: false,
    uniqueKeys: [],
    datetimeCols: new Set(['last_success_at', 'last_failure_at', 'updated_at']),
    cols: [
      'installation_key', 'cooldown_until_ms', 'cooldown_reason', 'rate_limit_hits',
      'circuit_state', 'circuit_open_until_ms', 'circuit_failures',
      'half_open_probe_in_flight', 'half_open_probe_started_ms',
      'adaptive_bg_suspended_until_ms', 'adaptive_reason', 'high_latency_streak',
      'last_success_at', 'last_failure_at', 'last_failure_code', 'last_latency_ms', 'updated_at',
    ],
    defaults: {
      cooldown_until_ms: 0,
      cooldown_reason: '',
      rate_limit_hits: 0,
      circuit_state: 'closed',
      circuit_open_until_ms: 0,
      circuit_failures: 0,
      half_open_probe_in_flight: 0,
      half_open_probe_started_ms: 0,
      adaptive_bg_suspended_until_ms: 0,
      adaptive_reason: '',
      high_latency_streak: 0,
      last_success_at: null,
      last_failure_at: null,
      last_failure_code: '',
      last_latency_ms: 0,
    },
  },
  {
    table: 'nextcloud_rate_buckets',
    pk: ['bucket_key'],
    autoInc: false,
    uniqueKeys: [],
    datetimeCols: new Set(['updated_at']),
    cols: ['bucket_key', 'window_start', 'request_count', 'updated_at'],
    defaults: { request_count: 0 },
  },
  {
    table: 'nextcloud_request_metrics',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [['bucket_granularity', 'bucket_start', 'installation_key', 'component', 'trigger_mode', 'employee_id']],
    datetimeCols: new Set(['bucket_start']),
    cols: [
      'id', 'bucket_granularity', 'bucket_start', 'installation_key', 'component', 'trigger_mode', 'employee_id',
      'total_requests', 'success_count', 'failure_count',
      'status_2xx', 'status_3xx', 'status_401', 'status_403', 'status_404', 'status_429', 'status_5xx',
      'timeout_count', 'deduped_count', 'rate_limited_count', 'retry_count', 'blocked_count',
      'total_latency_ms', 'latency_samples',
    ],
    defaults: {
      bucket_granularity: 'minute',
      installation_key: '',
      component: 'nextcloud',
      trigger_mode: 'interactive',
      employee_id: 0,
      total_requests: 0,
      success_count: 0,
      failure_count: 0,
      status_2xx: 0,
      status_3xx: 0,
      status_401: 0,
      status_403: 0,
      status_404: 0,
      status_429: 0,
      status_5xx: 0,
      timeout_count: 0,
      deduped_count: 0,
      rate_limited_count: 0,
      retry_count: 0,
      blocked_count: 0,
      total_latency_ms: 0,
      latency_samples: 0,
    },
  },
  {
    table: 'diagnostic_settings',
    pk: ['id'],
    autoInc: false,
    uniqueKeys: [],
    datetimeCols: new Set(['updated_at']),
    cols: [
      'id', 'pre_update_enabled', 'post_update_enabled', 'scheduled_local_enabled',
      'employee_integrity_enabled', 'external_verification_enabled', 'auto_recovery_enabled',
      'background_monitoring_enabled', 'critical_notifications_enabled',
      'pause_background_diagnostics', 'emergency_integration_suspension',
      'diagnostic_interval_seconds', 'max_concurrent_jobs', 'max_retry_attempts',
      'external_request_budget', 'history_retention_days',
      'cpu_pressure_threshold_pct', 'memory_pressure_threshold_pct',
      'db_latency_threshold_ms', 'app_latency_threshold_ms',
      'min_free_disk_mb', 'max_queue_size', 'updated_by', 'updated_at',
    ],
    defaults: {
      pre_update_enabled: 1,
      post_update_enabled: 1,
      scheduled_local_enabled: 1,
      employee_integrity_enabled: 1,
      external_verification_enabled: 0,
      auto_recovery_enabled: 1,
      background_monitoring_enabled: 1,
      critical_notifications_enabled: 1,
      pause_background_diagnostics: 0,
      emergency_integration_suspension: 0,
      diagnostic_interval_seconds: 3600,
      max_concurrent_jobs: 2,
      max_retry_attempts: 2,
      external_request_budget: 10,
      history_retention_days: 90,
      cpu_pressure_threshold_pct: 85,
      memory_pressure_threshold_pct: 85,
      db_latency_threshold_ms: 500,
      app_latency_threshold_ms: 1500,
      min_free_disk_mb: 256,
      max_queue_size: 20,
    },
  },
  {
    table: 'diagnostic_runs',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [['run_uuid']],
    datetimeCols: new Set(['started_at', 'finished_at']),
    cols: [
      'id', 'run_uuid', 'run_kind', 'trigger_source', 'app_version', 'schema_version',
      'overall_status', 'target_employee_id', 'target_component', 'checked_components_json',
      'passed_count', 'warning_count', 'failed_count', 'recovery_count',
      'outbound_requests_count', 'duration_ms', 'summary_json',
      'started_at', 'finished_at', 'created_by',
    ],
    defaults: {
      run_kind: 'local',
      trigger_source: 'manual',
      app_version: '',
      schema_version: '',
      overall_status: 'not_verified',
      target_component: '',
      checked_components_json: '[]',
      passed_count: 0,
      warning_count: 0,
      failed_count: 0,
      recovery_count: 0,
      outbound_requests_count: 0,
      duration_ms: 0,
      summary_json: '{}',
    },
  },
  {
    table: 'update_diagnostic_baselines',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [['baseline_uuid']],
    datetimeCols: new Set(['started_at', 'finished_at', 'created_at']),
    cols: [
      'id', 'baseline_uuid', 'job_id', 'from_version', 'to_version',
      'schema_before', 'schema_after', 'status',
      'key_fingerprint_before', 'key_fingerprint_after',
      'backup_id', 'backup_verified', 'pre_run_uuid', 'post_run_uuid',
      'pre_snapshot_json', 'post_snapshot_json', 'comparison_json',
      'rollback_available', 'started_at', 'finished_at', 'created_at',
    ],
    defaults: {
      from_version: '',
      to_version: '',
      schema_before: '',
      schema_after: '',
      status: 'pre_only',
      key_fingerprint_before: '',
      key_fingerprint_after: '',
      backup_id: '',
      backup_verified: 0,
      pre_run_uuid: '',
      post_run_uuid: '',
      pre_snapshot_json: '{}',
      post_snapshot_json: '{}',
      comparison_json: '{}',
      rollback_available: 0,
    },
  },
  {
    table: 'diagnostic_recovery_actions',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [['action_uuid']],
    datetimeCols: new Set(['created_at', 'finished_at']),
    cols: [
      'id', 'action_uuid', 'run_uuid', 'action_type', 'target_component', 'target_id',
      'status', 'attempt_count', 'max_attempts', 'idempotency_key', 'details_json',
      'created_at', 'finished_at',
    ],
    defaults: {
      run_uuid: '',
      action_type: '',
      target_component: '',
      target_id: '',
      status: 'pending',
      attempt_count: 0,
      max_attempts: 2,
      idempotency_key: '',
      details_json: '{}',
    },
  },
  {
    table: 'mcp_employee_permissions',
    pk: ['user_id'],
    autoInc: false,
    uniqueKeys: [],
    datetimeCols: new Set(['updated_at']),
    cols: ['user_id', 'enabled', 'policy_mode', 'allowed_scopes_json', 'updated_by', 'updated_at'],
    defaults: { enabled: 0, policy_mode: 'inherit' },
  },
  {
    table: 'mcp_department_permissions',
    pk: ['department_id'],
    autoInc: false,
    uniqueKeys: [],
    datetimeCols: new Set(['updated_at']),
    cols: ['department_id', 'enabled', 'policy_mode', 'allowed_scopes_json', 'updated_by', 'updated_at'],
    defaults: { enabled: 0, policy_mode: 'inherit' },
  },
  {
    table: 'employee_work_time_daily',
    pk: ['user_id', 'work_date'],
    autoInc: false,
    uniqueKeys: [],
    datetimeCols: new Set(['updated_at']),
    cols: [
      'user_id', 'work_date', 'active_seconds', 'idle_seconds', 'total_seconds',
      'sessions_count', 'first_seen_at', 'last_seen_at', 'updated_at',
    ],
    defaults: { active_seconds: 0, idle_seconds: 0, total_seconds: 0, sessions_count: 0 },
  },
  {
    table: 'presence_settings',
    pk: ['id'],
    autoInc: false,
    uniqueKeys: [],
    datetimeCols: new Set(['updated_at']),
    cols: [
      'id', 'enabled', 'heartbeat_interval_seconds', 'away_timeout_seconds',
      'offline_timeout_seconds', 'dashboard_refresh_seconds', 'history_retention_days',
      'visibility_mode', 'updated_by', 'updated_at',
    ],
    defaults: {
      enabled: 1,
      heartbeat_interval_seconds: 60,
      away_timeout_seconds: 300,
      offline_timeout_seconds: 180,
      dashboard_refresh_seconds: 30,
      history_retention_days: 30,
      visibility_mode: 'all_authenticated',
    },
  },
  {
    table: 'employee_presence',
    pk: ['user_id'],
    autoInc: false,
    uniqueKeys: [],
    datetimeCols: new Set(['updated_at']),
    cols: [
      'user_id', 'last_login_at', 'last_heartbeat_at', 'last_activity_at',
      'last_online_at', 'disconnected_at', 'updated_at',
    ],
    defaults: {},
  },
  {
    table: 'employee_presence_sessions',
    pk: ['session_id'],
    autoInc: false,
    uniqueKeys: [],
    datetimeCols: new Set([]),
    cols: [
      'session_id', 'user_id', 'client_type', 'device_label',
      'started_at', 'last_heartbeat_at', 'last_activity_at',
      'is_away', 'ended_at', 'end_reason',
    ],
    defaults: {
      client_type: 'web',
      device_label: '',
      is_away: 0,
      end_reason: '',
    },
  },
  {
    table: 'recurring_tasks',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [],
    datetimeCols: new Set(['created_at', 'updated_at']),
    cols: [
      'id', 'project_id', 'title', 'description', 'priority', 'workflow_type',
      'assignee_id', 'manager_id', 'director_id', 'coassignees_json', 'watchers_json',
      'checklist_json', 'estimate', 'frequency', 'interval_value', 'day_of_month',
      'day_of_week', 'month_of_year', 'timezone', 'due_offset_days', 'start_date',
      'end_date', 'next_run_date', 'last_run_date', 'last_task_id', 'occurrences_created',
      'active', 'created_by', 'created_source', 'created_at', 'updated_at',
    ],
    defaults: {
      description: '',
      priority: 'medium',
      workflow_type: 'task',
      coassignees_json: '[]',
      watchers_json: '[]',
      checklist_json: '[]',
      frequency: 'monthly',
      interval_value: 1,
      timezone: 'Asia/Yerevan',
      due_offset_days: 0,
      occurrences_created: 0,
      active: 1,
      created_source: 'web',
    },
  },
  {
    table: 'recurring_task_runs',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [['recurring_task_id', 'occurrence_date']],
    datetimeCols: new Set(['created_at']),
    cols: ['id', 'recurring_task_id', 'occurrence_date', 'task_id', 'created_at'],
    defaults: {},
  },
  {
    table: 'task_participant_progress',
    pk: ['task_id', 'user_id'],
    autoInc: false,
    uniqueKeys: [],
    datetimeCols: new Set(['started_at', 'submitted_at', 'reviewed_at', 'updated_at']),
    cols: [
      'task_id', 'user_id', 'role', 'status', 'started_at', 'submitted_at',
      'reviewed_at', 'reviewed_by', 'draft_note', 'submission_note', 'revision_note',
      'revision_count', 'updated_at',
    ],
    defaults: {
      role: 'assignee', status: 'not_started', started_at: null, submitted_at: null,
      reviewed_at: null, reviewed_by: null, draft_note: '', submission_note: '',
      revision_note: '', revision_count: 0,
    },
  },
  {
    table: 'task_submissions',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [],
    datetimeCols: new Set(['submitted_at', 'reviewed_at']),
    cols: [
      'id', 'task_id', 'user_id', 'submission_number', 'status', 'note',
      'file_ids_json', 'link_ids_json', 'reviewer_id', 'review_note',
      'idempotency_key', 'submitted_at', 'reviewed_at',
    ],
    defaults: {
      user_id: null, submission_number: 1, status: 'submitted', note: '',
      file_ids_json: '[]', link_ids_json: '[]', reviewer_id: null, review_note: '',
      idempotency_key: null, reviewed_at: null,
    },
  },
  {
    table: 'task_attachment_meta',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [],
    datetimeCols: new Set(['created_at', 'updated_at']),
    cols: [
      'id', 'task_id', 'source_type', 'file_id', 'link_id', 'uploader_user_id',
      'submission_id', 'category', 'title', 'description', 'tags_json', 'comment',
      'created_at', 'updated_at',
    ],
    defaults: {
      file_id: null, link_id: null, uploader_user_id: null, submission_id: null,
      category: 'reference', title: '', description: '', tags_json: '[]', comment: '',
    },
  },
  {
    table: 'task_workflow_events',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [],
    datetimeCols: new Set(['created_at']),
    cols: [
      'id', 'task_id', 'actor_user_id', 'target_user_id', 'submission_id',
      'event_type', 'from_status', 'to_status', 'note', 'details_json', 'created_at',
    ],
    defaults: {
      actor_user_id: null, target_user_id: null, submission_id: null,
      from_status: '', to_status: '', note: '', details_json: '{}',
    },
  },
  {
    table: 'user_workspace_backgrounds',
    pk: ['user_id'],
    autoInc: false,
    uniqueKeys: [],
    datetimeCols: new Set(['updated_at']),
    cols: ['user_id', 'mime', 'data_b64', 'storage_key', 'width', 'height', 'size_bytes', 'version', 'updated_at'],
    defaults: { data_b64: '', storage_key: null, width: 0, height: 0, size_bytes: 0, version: 1 },
  },
  {
    table: 'user_onboarding_state',
    pk: ['user_id'],
    autoInc: false,
    uniqueKeys: [],
    datetimeCols: new Set(['started_at', 'completed_at', 'updated_at']),
    cols: [
      'user_id', 'status', 'current_step', 'completed_steps_json', 'skipped_steps_json',
      'seen_tours_json', 'seen_features_json', 'recommended_template',
      'started_at', 'completed_at', 'updated_at',
    ],
    defaults: {
      status: 'not_started', current_step: 1,
      completed_steps_json: '[]', skipped_steps_json: '[]',
      seen_tours_json: '[]', seen_features_json: '[]',
      recommended_template: 'standard', started_at: null, completed_at: null,
    },
  },
  {
    table: 'workspace_admin_defaults',
    pk: ['id'],
    autoInc: false,
    uniqueKeys: [],
    datetimeCols: new Set(['updated_at']),
    cols: [
      'id', 'onboarding_enabled', 'role_templates_json', 'default_visible_sections_json',
      'enabled_backgrounds_json', 'onboarding_steps_json', 'mandatory_steps_json',
      'feature_hints_version', 'updated_by', 'updated_at',
    ],
    defaults: {
      onboarding_enabled: 1, role_templates_json: '{}',
      default_visible_sections_json: '[]', enabled_backgrounds_json: '[]',
      onboarding_steps_json: '[]', mandatory_steps_json: '[]',
      feature_hints_version: 1, updated_by: null,
    },
  },
  {
    table: 'mail_system_settings',
    pk: ['id'],
    autoInc: false,
    uniqueKeys: [],
    datetimeCols: new Set(['updated_at']),
    cols: [
      'id', 'enabled', 'imap_host', 'imap_port', 'imap_security',
      'smtp_host', 'smtp_port', 'smtp_security', 'allowed_hosts',
      'allow_custom_host', 'allow_custom_email', 'auto_mode',
      'cpanel_url', 'cpanel_user', 'cpanel_token_enc',
      'signature_enabled', 'signature_default_lang', 'signatures_json', 'signature_logo_mime', 'signature_logo_b64',
      'mail_notify_enabled', 'force_notifications',
      'updated_by', 'updated_at',
    ],
    defaults: {
      enabled: 1, imap_host: 'mail.smarttechllc.am', imap_port: 993, imap_security: 'tls',
      smtp_host: 'mail.smarttechllc.am', smtp_port: 465, smtp_security: 'tls',
      allowed_hosts: 'mail.smarttechllc.am', allow_custom_host: 0, allow_custom_email: 0,
      auto_mode: 'auto_only', cpanel_url: '', cpanel_user: '',
      cpanel_token_enc: null,
      signature_enabled: 1, signature_default_lang: 'auto', signatures_json: null,
      signature_logo_mime: '', signature_logo_b64: null,
      mail_notify_enabled: 1, force_notifications: 1,
      updated_by: null,
    },
  },
  {
    table: 'user_mail_accounts',
    pk: ['user_id'],
    autoInc: false,
    uniqueKeys: [],
    datetimeCols: new Set(['last_checked_at', 'connected_at', 'last_inbox_sync_at', 'updated_at']),
    cols: [
      'user_id', 'email', 'display_name', 'imap_host', 'imap_port', 'imap_security',
      'smtp_host', 'smtp_port', 'smtp_security', 'password_enc', 'auth_mode',
      'status', 'last_error', 'last_checked_at', 'connected_at',
      'signature_lang', 'signature_phone', 'signature_title',
      'last_notified_uid', 'last_inbox_uidnext', 'last_inbox_sync_at',
      'updated_by', 'updated_at',
    ],
    defaults: {
      display_name: '', imap_host: '', imap_port: 993, imap_security: 'tls',
      smtp_host: '', smtp_port: 465, smtp_security: 'tls',
      password_enc: null, auth_mode: 'manual', status: 'connected',
      last_error: '', last_checked_at: null, connected_at: null,
      signature_lang: 'auto', signature_phone: '', signature_title: '',
      last_notified_uid: 0, last_inbox_uidnext: 0, last_inbox_sync_at: null,
      updated_by: null,
    },
  },
  {
    table: 'company_shared_mailbox',
    pk: ['id'],
    autoInc: false,
    uniqueKeys: [],
    datetimeCols: new Set(['last_checked_at', 'connected_at', 'updated_at']),
    cols: [
      'id', 'enabled', 'email', 'display_name',
      'imap_host', 'imap_port', 'imap_security',
      'smtp_host', 'smtp_port', 'smtp_security',
      'username', 'password_enc', 'mcp_send_enabled', 'mcp_allow_personal_mailboxes',
      'status', 'last_error', 'last_checked_at', 'connected_at',
      'updated_by', 'updated_at',
    ],
    defaults: {
      enabled: 0, email: '', display_name: '',
      imap_host: '', imap_port: 993, imap_security: 'tls',
      smtp_host: '', smtp_port: 465, smtp_security: 'tls',
      username: '', password_enc: null, mcp_send_enabled: 0, mcp_allow_personal_mailboxes: 0,
      status: 'disconnected', last_error: '', last_checked_at: null, connected_at: null,
      updated_by: null,
    },
  },
  {
    table: 'mail_email_links',
    pk: ['id'],
    autoInc: true,
    uniqueKeys: [],
    datetimeCols: new Set(['email_date', 'created_at']),
    cols: [
      'id', 'mailbox_email', 'mailbox_folder', 'uid', 'message_id', 'thread_key',
      'subject', 'from_address', 'from_name', 'email_date',
      'project_id', 'task_id', 'note', 'created_by', 'created_at',
    ],
    defaults: {
      mailbox_email: '', mailbox_folder: 'INBOX', uid: 0, message_id: '', thread_key: '',
      subject: '', from_address: '', from_name: '', email_date: null,
      task_id: null, note: '', created_by: null,
    },
  },
];

const primaryMailSpec = TABLE_SPECS.find(spec => spec.table === 'user_mail_accounts');
TABLE_SPECS.push({
  ...primaryMailSpec,
  table: 'user_mail_extras',
  pk: ['account_id'],
  uniqueKeys: [['user_id', 'email']],
  cols: ['account_id', ...primaryMailSpec.cols],
});

export function initSqliteBackupSchema(sqliteDb, migrationsDir = MIGRATIONS_DIR) {
  sqliteDb.exec(`
    PRAGMA journal_mode = DELETE;
    PRAGMA synchronous = FULL;
    PRAGMA foreign_keys = OFF;
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      checksum TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  const files = getMigrationFiles(migrationsDir);
  for (const mf of files) {
    sqliteDb.exec(mf.sql);
    sqliteDb.prepare('INSERT OR IGNORE INTO schema_migrations (version, name, checksum) VALUES (?, ?, ?)').run(
      mf.version,
      mf.name,
      mf.checksum
    );
    sqliteDb.exec(`PRAGMA user_version = ${Number(mf.version)}`);
  }

  // Widen backup-format tables in SQLite snapshot so MySQL-only mode (`mysql_only`) and
  // weekly / pre_restore backup kinds export & verify losslessly alongside 001..011 compatibility.
  sqliteDb.exec(`
    DROP TABLE IF EXISTS system_settings;
    CREATE TABLE system_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      db_mode TEXT NOT NULL DEFAULT 'mysql_only' CHECK (db_mode IN ('sqlite_only', 'dual_mysql', 'mysql_only')),
      mysql_host TEXT NOT NULL DEFAULT 'localhost',
      mysql_port INTEGER NOT NULL DEFAULT 3306 CHECK (mysql_port BETWEEN 1 AND 65535),
      mysql_database TEXT NOT NULL DEFAULT '',
      mysql_user TEXT NOT NULL DEFAULT '',
      mysql_password_enc TEXT DEFAULT '',
      mysql_ssl_ca TEXT DEFAULT '',
      mysql_server_version TEXT NOT NULL DEFAULT '',
      mysql_initialized_at TEXT DEFAULT NULL,
      mysql_schema_version TEXT NOT NULL DEFAULT '',
      last_migrated_at TEXT DEFAULT NULL,
      last_migration_summary TEXT DEFAULT '',
      setup_completed_at TEXT DEFAULT NULL,
      setup_locked INTEGER NOT NULL DEFAULT 0 CHECK (setup_locked IN (0, 1)),
      google_client_id TEXT NOT NULL DEFAULT '',
      google_client_secret_enc TEXT DEFAULT NULL,
      google_api_key TEXT NOT NULL DEFAULT '',
      google_app_id TEXT NOT NULL DEFAULT '',
      google_redirect_uri TEXT NOT NULL DEFAULT '',
      vapid_public_key TEXT NOT NULL DEFAULT '',
      vapid_private_key_enc TEXT DEFAULT NULL,
      vapid_subject TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    DROP TABLE IF EXISTS notifications;
    CREATE TABLE notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      task_id INTEGER DEFAULT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      project_id INTEGER DEFAULT NULL REFERENCES projects(id) ON DELETE CASCADE,
      discussion_id INTEGER DEFAULT NULL,
      target_url TEXT NOT NULL DEFAULT '',
      actor_user_id INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
      read_at TEXT DEFAULT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_notifications_user_unread ON notifications(user_id, read_at, id);
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      endpoint_hash TEXT NOT NULL UNIQUE,
      endpoint TEXT NOT NULL,
      p256dh TEXT NOT NULL,
      auth_enc TEXT NOT NULL,
      user_agent TEXT NOT NULL DEFAULT '',
      app_version TEXT NOT NULL DEFAULT '',
      fail_count INTEGER NOT NULL DEFAULT 0,
      last_error TEXT NOT NULL DEFAULT '',
      last_success_at TEXT DEFAULT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS external_file_links (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      provider TEXT NOT NULL DEFAULT 'google_drive',
      remote_file_id TEXT NOT NULL,
      file_name TEXT NOT NULL,
      mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
      size_bytes INTEGER NOT NULL DEFAULT 0,
      web_url TEXT NOT NULL,
      preview_url TEXT NOT NULL DEFAULT '',
      target_type TEXT NOT NULL,
      project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE,
      task_id INTEGER REFERENCES tasks(id) ON DELETE CASCADE,
      comment_id INTEGER REFERENCES comments(id) ON DELETE CASCADE,
      owner_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      doc_scope TEXT NOT NULL DEFAULT '',
      attached_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      internal_file_id INTEGER REFERENCES files(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    DROP TABLE IF EXISTS user_integrations;
    CREATE TABLE user_integrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      provider TEXT NOT NULL CHECK(provider IN ('nextcloud', 'google_drive')),
      base_url TEXT NOT NULL DEFAULT '',
      auth_type TEXT NOT NULL DEFAULT 'oauth2' CHECK(auth_type IN ('login_flow_v2', 'app_password', 'oauth2', 'admin_preconfigured')),
      account_id TEXT NOT NULL DEFAULT '',
      login_name TEXT NOT NULL DEFAULT '',
      account_email TEXT NOT NULL DEFAULT '',
      account_name TEXT NOT NULL DEFAULT '',
      access_secret_enc TEXT DEFAULT NULL,
      refresh_secret_enc TEXT DEFAULT NULL,
      token_expires_at TEXT DEFAULT NULL,
      scopes_json TEXT NOT NULL DEFAULT '[]',
      capabilities_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'connected' CHECK(status IN ('connected', 'disconnected', 'needs_reauth', 'error', 'unknown', 'rate_limited', 'temporarily_unavailable', 'revoked')),
      files_status TEXT NOT NULL DEFAULT 'unknown',
      talk_status TEXT NOT NULL DEFAULT 'unknown',
      last_error TEXT NOT NULL DEFAULT '',
      last_checked_at TEXT DEFAULT NULL,
      last_attempt_at TEXT DEFAULT NULL,
      last_sync_at TEXT DEFAULT NULL,
      error_count INTEGER NOT NULL DEFAULT 0,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      next_retry_after TEXT DEFAULT NULL,
      connected_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(user_id, provider)
    );
    CREATE INDEX IF NOT EXISTS idx_user_integrations_provider_account ON user_integrations(provider, base_url, account_id);
    DROP TABLE IF EXISTS integration_connection_history;
    CREATE TABLE integration_connection_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      provider TEXT NOT NULL CHECK (provider IN ('nextcloud', 'google_drive')),
      status TEXT NOT NULL CHECK (status IN ('connected', 'disconnected', 'needs_reauth', 'error', 'unknown', 'rate_limited', 'temporarily_unavailable', 'revoked')),
      files_ok INTEGER DEFAULT NULL,
      talk_ok INTEGER DEFAULT NULL,
      drive_ok INTEGER DEFAULT NULL,
      sanitized_error TEXT NOT NULL DEFAULT '',
      error_code TEXT NOT NULL DEFAULT '',
      checked_at TEXT NOT NULL DEFAULT (datetime('now')),
      succeeded_at TEXT DEFAULT NULL,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      trigger_source TEXT NOT NULL DEFAULT 'manual'
    );
    CREATE INDEX IF NOT EXISTS idx_ich_user_provider ON integration_connection_history(user_id, provider, checked_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_ich_checked_at ON integration_connection_history(checked_at);
    DROP TABLE IF EXISTS audit_logs;
    CREATE TABLE audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL DEFAULT (datetime('now')),
      actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      actor_role TEXT,
      action TEXT NOT NULL,
      target_type TEXT,
      target_id TEXT,
      status TEXT NOT NULL CHECK (status IN ('success', 'denied', 'failure', 'warning', 'error', 'info')),
      ip_address TEXT,
      user_agent TEXT,
      details_json TEXT,
      prev_hash TEXT,
      entry_hash TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_logs(ts);
    CREATE INDEX IF NOT EXISTS idx_audit_actor ON audit_logs(actor_user_id);
    CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_logs(action);
    CREATE TRIGGER IF NOT EXISTS trg_audit_logs_immutable_upd
    BEFORE UPDATE ON audit_logs
    BEGIN
      SELECT RAISE(ABORT, 'Audit logs are append-only');
    END;
    CREATE TRIGGER IF NOT EXISTS trg_audit_logs_immutable_del
    BEFORE DELETE ON audit_logs
    BEGIN
      SELECT RAISE(ABORT, 'Audit logs cannot be deleted');
    END;
    DROP TABLE IF EXISTS documents;
    CREATE TABLE documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uuid TEXT NOT NULL UNIQUE,
      scope TEXT NOT NULL CHECK (scope IN ('employee_hr', 'employee_self', 'project', 'task')),
      owner_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE,
      task_id INTEGER REFERENCES tasks(id) ON DELETE CASCADE,
      uploaded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      original_name TEXT NOT NULL CHECK (length(trim(original_name)) > 0 AND length(original_name) <= 255),
      stored_name TEXT NOT NULL UNIQUE,
      mime_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
      sha256 TEXT NOT NULL,
      encrypted INTEGER NOT NULL DEFAULT 1 CHECK (encrypted IN (0, 1)),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_documents_owner ON documents(owner_user_id);
    CREATE INDEX IF NOT EXISTS idx_documents_project ON documents(project_id);
    CREATE INDEX IF NOT EXISTS idx_documents_task ON documents(task_id);
    DROP TABLE IF EXISTS backup_history;
    CREATE TABLE backup_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      backup_id TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL CHECK (kind IN ('weekly', 'daily', 'pre_update', 'pre_migrate', 'pre_restore', 'manual')),
      file_path TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
      encrypted INTEGER NOT NULL CHECK (encrypted IN (0, 1)),
      verified INTEGER NOT NULL DEFAULT 0 CHECK (verified IN (0, 1)),
      schema_version TEXT NOT NULL,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      verified_at TEXT,
      format TEXT NOT NULL DEFAULT 'sqlite_enc_v1',
      notes TEXT NOT NULL DEFAULT ''
    );
  `);
  const userCols = new Set(sqliteDb.prepare('PRAGMA table_info(users)').all().map(c => c.name));
  for (const [col, def] of [
    ['gender', "TEXT NOT NULL DEFAULT 'unspecified'"],
    ['nationality', "TEXT NOT NULL DEFAULT ''"],
    ['preferred_language', "TEXT NOT NULL DEFAULT ''"],
    ['invite_status', "TEXT NOT NULL DEFAULT ''"],
    ['invite_lang', "TEXT NOT NULL DEFAULT ''"],
    ['invite_sent_at', 'TEXT DEFAULT NULL'],
    ['invite_error', "TEXT NOT NULL DEFAULT ''"],
    ['account_status', "TEXT NOT NULL DEFAULT 'active'"],
    ['activated_at', 'TEXT DEFAULT NULL'],
  ]) {
    if (!userCols.has(col)) sqliteDb.exec(`ALTER TABLE users ADD COLUMN ${col} ${def}`);
  }
  const commentCols = new Set(sqliteDb.prepare('PRAGMA table_info(comments)').all().map(c => c.name));
  if (!commentCols.has('mentions_json')) sqliteDb.exec('ALTER TABLE comments ADD COLUMN mentions_json TEXT DEFAULT NULL');
}

function sqliteValueForCell(val) {
  if (val === undefined || val === null) return null;
  if (typeof val === 'boolean') return val ? 1 : 0;
  if (val instanceof Date) return val.toISOString().slice(0, 19).replace('T', ' ');
  if (Buffer.isBuffer(val)) return val.toString('utf8');
  return val;
}

/**
 * Exports all 40 live tables from MySQL/MariaDB into a verified standalone SQLite (`smarttech.db`) recovery snapshot.
 * Runs under a consistent snapshot transaction so IDs and foreign keys are guaranteed internally consistent.
 */
export function exportMysqlToSqliteSnapshot(mysqlDb, targetSqlitePath, { migrationsDir = MIGRATIONS_DIR } = {}) {
  const dir = path.dirname(targetSqlitePath);
  ensurePrivateDir(dir);
  const stagePath = `${targetSqlitePath}.stage-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  if (fs.existsSync(stagePath)) fs.rmSync(stagePath, { force: true });

  const tableCounts = Object.create(null);
  const sdb = new DatabaseSync(stagePath);

  try {
    initSqliteBackupSchema(sdb, migrationsDir);

    // Export inside a MySQL transaction so child/parent row sets are point-in-time consistent
    mysqlDb.tx(() => {
      // Remove default seed rows (e.g. storage_settings id=1) so MySQL snapshot rows populate verbatim
      sdb.exec('DELETE FROM storage_settings; DELETE FROM reminder_settings; DELETE FROM integration_monitoring_settings; DELETE FROM mcp_settings; DELETE FROM nextcloud_control_settings; DELETE FROM diagnostic_settings; DELETE FROM presence_settings; DELETE FROM workspace_admin_defaults; DELETE FROM mail_system_settings; DELETE FROM company_shared_mailbox;');

      const snapshotAll = (sql, params = [], timeoutMs = 120000) => {
        if (mysqlDb?.raw?.query) {
          const clean = params.map(v => (v === undefined ? null : typeof v === 'boolean' ? Number(v) : v));
          const rows = mysqlDb.raw.query(sql, clean, 'query', timeoutMs);
          return Array.isArray(rows) ? rows : [...rows];
        }
        return mysqlDb.all(sql, ...params);
      };

      for (const spec of TABLE_SPECS) {
        const hasMysqlTable = Boolean(
          mysqlDb.get(
            'SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?',
            spec.table
          )
        );
        if (!hasMysqlTable) {
          tableCounts[spec.table] = 0;
          continue;
        }
        const availCols = new Set(
          mysqlDb.all(
            'SELECT COLUMN_NAME AS name FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ?',
            spec.table
          ).map(r => r.name)
        );
        const presentCols = spec.cols.filter(c => availCols.has(c));
        const orderBy = spec.pk.map(c => mysqlIdentifier(c)).join(', ');
        const qCols = presentCols.map(c => mysqlIdentifier(c)).join(', ');

        const sqNotNullCols = new Set(
          sdb.prepare(`PRAGMA table_info("${spec.table}")`).all().filter(c => c.notnull === 1).map(c => c.name)
        );
        const sqColsSql = spec.cols.map(c => `"${c}"`).join(', ');
        const phSql = spec.cols.map(() => '?').join(', ');
        const insStmt = sdb.prepare(`INSERT OR REPLACE INTO "${spec.table}" (${sqColsSql}) VALUES (${phSql})`);
        const writeRows = rowsList => {
          for (const r of rowsList) {
            const vals = spec.cols.map(col => {
              if (Object.hasOwn(r, col) && r[col] !== undefined) {
                const v = sqliteValueForCell(r[col]);
                if (v === null && sqNotNullCols.has(col) && spec.defaults && spec.defaults[col] !== undefined && spec.defaults[col] !== null) {
                  return spec.defaults[col];
                }
                return v;
              }
              if (spec.defaults && Object.hasOwn(spec.defaults, col)) return spec.defaults[col];
              return null;
            });
            try {
              insStmt.run(...vals);
            } catch (rowErr) {
              const rawMsg = String(rowErr?.message || rowErr || 'SQLite insert failed');
              const constraintMatch = rawMsg.match(/(CHECK constraint failed:[^;]+|NOT NULL constraint failed:[^;]+|UNIQUE constraint failed:[^;]+|FOREIGN KEY constraint failed)/i);
              const wrapped = new Error(`SQLite backup export failed on table "${spec.table}": ${rawMsg}`);
              wrapped.phase = 'backup';
              wrapped.table = spec.table;
              wrapped.constraint = constraintMatch ? constraintMatch[1].trim() : '';
              throw wrapped;
            }
          }
        };

        let exportedCount = 0;
        const canKeysetBatch = !spec.sortRows
          && spec.pk.length === 1
          && (spec.autoInc || spec.pk[0] === 'id' || spec.pk[0] === 'user_id');

        if (canKeysetBatch) {
          const pkCol = spec.pk[0];
          const qPk = mysqlIdentifier(pkCol);
          const batchSize = ['documents', 'user_avatars', 'audit_logs'].includes(spec.table) ? 25 : 250;
          let lastPk = null;
          while (true) {
            const batch = lastPk === null
              ? snapshotAll(`SELECT ${qCols} FROM ${mysqlIdentifier(spec.table)} ORDER BY ${qPk} ASC LIMIT ${batchSize}`, [], 120000)
              : snapshotAll(`SELECT ${qCols} FROM ${mysqlIdentifier(spec.table)} WHERE ${qPk} > ? ORDER BY ${qPk} ASC LIMIT ${batchSize}`, [lastPk], 120000);
            if (!batch.length) break;
            writeRows(batch);
            exportedCount += batch.length;
            if (batch.length < batchSize) break;
            lastPk = batch[batch.length - 1][pkCol];
          }
        } else {
          const rawRows = snapshotAll(`SELECT ${qCols} FROM ${mysqlIdentifier(spec.table)} ORDER BY ${orderBy}`, [], 120000);
          const rows = spec.sortRows ? spec.sortRows(rawRows) : rawRows;
          writeRows(rows);
          exportedCount = rows.length;
        }

        if (spec.autoInc && exportedCount > 0) {
          const maxRow = sdb.prepare(`SELECT COALESCE(MAX(id), 0) AS m FROM "${spec.table}"`).get();
          const maxId = Number(maxRow?.m || 0);
          if (maxId > 0) {
            const hasSeqTbl = sdb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sqlite_sequence'").get();
            if (hasSeqTbl) {
              sdb.prepare('INSERT OR REPLACE INTO sqlite_sequence (name, seq) VALUES (?, ?)').run(spec.table, maxId);
            }
          }
        }

        const sqCount = Number(sdb.prepare(`SELECT COUNT(*) AS n FROM "${spec.table}"`).get()?.n || 0);
        if (sqCount !== exportedCount) {
          throw new Error(`SQLite backup count mismatch on ${spec.table}: expected ${exportedCount}, got ${sqCount}`);
        }
        tableCounts[spec.table] = exportedCount;
      }

      // Sync schema_migrations from MySQL if present
      const hasMig = Boolean(
        mysqlDb.get("SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'schema_migrations'")
      );
      if (hasMig) {
        const mRows = snapshotAll('SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version', [], 120000);
        const mIns = sdb.prepare('INSERT OR REPLACE INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)');
        for (const m of mRows) {
          mIns.run(String(m.version), String(m.name), String(m.checksum || ''), String(m.applied_at || ''));
        }
      }
    });

    sdb.exec('PRAGMA foreign_keys = ON;');
    const ic = sdb.prepare('PRAGMA integrity_check').get();
    if (ic?.integrity_check !== 'ok') {
      throw new Error(`Exported SQLite snapshot failed integrity_check: ${ic?.integrity_check}`);
    }
    const fkErrs = sdb.prepare('PRAGMA foreign_key_check').all();
    if (fkErrs.length > 0) {
      throw new Error(`Exported SQLite snapshot failed foreign_key_check (${fkErrs[0].table})`);
    }
    sdb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  } catch (err) {
    try { sdb.close(); } catch { /* ignore */ }
    fs.rmSync(stagePath, { force: true });
    throw err;
  }

  sdb.close();
  fs.renameSync(stagePath, targetSqlitePath);
  hardenFilePermissions(targetSqlitePath);

  const rawBuf = fs.readFileSync(targetSqlitePath);
  const plainSha256 = crypto.createHash('sha256').update(rawBuf).digest('hex');

  return {
    filePath: targetSqlitePath,
    sizeBytes: rawBuf.length,
    plainSha256,
    tableCounts,
    sqliteSchemaVersion: Number(getMigrationFiles(migrationsDir).at(-1).version),
  };
}
