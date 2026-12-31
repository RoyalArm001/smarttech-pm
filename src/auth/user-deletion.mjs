// Secure soft deletion of employees with atomic task/project reassignment,
// complete credential/session/integration revocation, and mandatory audit logging.
import { insertHashedAuditLog } from './audit-integrity.mjs';
import { randomToken, sha256Hex } from './crypto.mjs';
import { isMissingSchemaError, hasPermission, resolveUserPermissions } from './rbac.mjs';
import { HttpError } from '../core/validation.mjs';
import { clearLoginProtection } from './auth.mjs';

const ACTIVE_TASK_WHERE = "status <> 'done' AND COALESCE(approval_stage, 'none') <> 'approved'";
const COMPLETED_TASK_WHERE = "(status = 'done' OR COALESCE(approval_stage, 'none') = 'approved')";
const ACTIVE_PROJECT_WHERE = "status <> 'done'";
const COMPLETED_PROJECT_WHERE = "status = 'done'";

function utcNowSql() {
  return new Date().toISOString().slice(0, 19).replace('T', ' ');
}

function todayDateKey() {
  return new Date().toISOString().slice(0, 10);
}

export function isDeletedUser(row) {
  if (!row || typeof row !== 'object') return false;
  const status = String(row.account_status ?? row.accountStatus ?? '').trim().toLowerCase();
  return Boolean(row.deleted_at || row.deletedAt || status === 'deleted');
}

export function displayUserEmail(row) {
  if (!row) return '';
  if (isDeletedUser(row)) {
    return String(row.original_email || row.originalEmail || row.email || '');
  }
  return String(row.email || '');
}

/**
 * Determines whether an employee account is protected from deletion.
 * Super Admin accounts, primary bootstrap ID=1, configured ADMIN_EMAIL, and `system` accounts are protected.
 */
export function getDeletionProtection(target, cfg, actorUser = null) {
  if (!target) return { blocked: true, status: 404, code: 'USER_NOT_FOUND', message: 'Сотрудник не найден' };
  const uid = Number(target.id);
  if (actorUser && uid === Number(actorUser.id)) {
    return {
      blocked: true,
      status: 400,
      code: 'SELF_DELETE_FORBIDDEN',
      reason: 'self_delete',
      message: 'Нельзя удалить собственную учётную запись',
    };
  }
  if (isDeletedUser(target)) {
    return {
      blocked: true,
      status: 409,
      code: 'USER_ALREADY_DELETED',
      reason: 'already_deleted',
      message: 'Сотрудник уже удалён',
    };
  }
  if (String(target.access || '') === 'super_admin') {
    return {
      blocked: true,
      status: 403,
      code: 'SUPER_ADMIN_PROTECTED',
      reason: 'super_admin_protected',
      message: 'Учётная запись Super Admin защищена от удаления',
    };
  }
  const targetEmail = String(target.original_email || target.email || '').trim().toLowerCase();
  const cfgAdminEmail = String(cfg?.adminEmail || '').trim().toLowerCase();
  const isBootstrapEmail = Boolean(cfgAdminEmail && targetEmail && targetEmail === cfgAdminEmail);
  const isPrimarySystemId = uid === 1;
  const isSystemStatus = String(target.account_status || '').trim().toLowerCase() === 'system';
  if (isPrimarySystemId || isBootstrapEmail || isSystemStatus) {
    return {
      blocked: true,
      status: 403,
      code: 'SYSTEM_ACCOUNT_PROTECTED',
      reason: 'system_account_protected',
      message: 'Системная учётная запись защищена от удаления',
    };
  }
  return { blocked: false, status: 200, code: '', reason: '', message: '' };
}

function hydrateUserWithPermissions(row) {
  return {
    id: Number(row.id),
    name: row.name,
    title: row.title || '',
    email: row.email || '',
    access: row.access,
    active: Boolean(row.active),
    accountStatus: String(row.account_status || 'active'),
    permissions: resolveUserPermissions(row.access, row.permissions_json || null),
  };
}

function checkReplacementEligibility(repUser, requiredCapabilities) {
  if (!repUser || !repUser.active || repUser.accountStatus !== 'active') {
    return { ok: false, code: 'INVALID_REPLACEMENT', message: 'Заменяющий сотрудник должен быть активным' };
  }
  if (requiredCapabilities.needsDirectorApproval && !['super_admin', 'admin'].includes(repUser.access)) {
    return {
      ok: false,
      code: 'REPLACEMENT_UNAUTHORIZED',
      message: 'Для передачи задач на утверждении директора выберите активного Admin или Super Admin',
    };
  }
  if (requiredCapabilities.needsManagerApproval && !['super_admin', 'admin', 'manager'].includes(repUser.access)) {
    return {
      ok: false,
      code: 'REPLACEMENT_UNAUTHORIZED',
      message: 'Для передачи задач на согласовании менеджера выберите активного Manager, Admin или Super Admin',
    };
  }
  if (
    requiredCapabilities.needsProjectManage
    && !['super_admin', 'admin', 'manager'].includes(repUser.access)
    && !hasPermission(repUser, 'projects_manage')
  ) {
    return {
      ok: false,
      code: 'REPLACEMENT_UNAUTHORIZED',
      message: 'Выбранный сотрудник не имеет прав на управление передаваемыми проектами',
    };
  }
  if (requiredCapabilities.needsBoard && !hasPermission(repUser, 'board')) {
    return {
      ok: false,
      code: 'REPLACEMENT_UNAUTHORIZED',
      message: 'У выбранного сотрудника отключён доступ к доске задач',
    };
  }
  return { ok: true };
}

/**
 * Inspects all active (transferable) and historical (preserved) responsibilities of a target user.
 * Safe to invoke inside or outside a transaction.
 */
export function inspectUserResponsibilities(db, targetId) {
  const uid = Number(targetId);
  const today = todayDateKey();

  const activeAssignedRows = db.all(
    `SELECT id, project_id AS projectId, status, due_date AS dueDate, COALESCE(approval_stage, 'none') AS approvalStage
     FROM tasks
     WHERE assignee_id = ? AND ${ACTIVE_TASK_WHERE}
     ORDER BY id`,
    uid
  );
  const activeCoassignedRows = db.all(
    `SELECT DISTINCT t.id, t.project_id AS projectId
     FROM task_members tm
     JOIN tasks t ON t.id = tm.task_id
     WHERE tm.user_id = ? AND tm.role = 'coassignee' AND ${ACTIVE_TASK_WHERE.replace(/\b(status|approval_stage)\b/g, 't.$1')}
     ORDER BY t.id`,
    uid
  );
  const activeManagerRows = db.all(
    `SELECT id, project_id AS projectId
     FROM tasks
     WHERE manager_id = ? AND ${ACTIVE_TASK_WHERE}
     ORDER BY id`,
    uid
  );
  const activeDirectorRows = db.all(
    `SELECT id, project_id AS projectId
     FROM tasks
     WHERE director_id = ? AND ${ACTIVE_TASK_WHERE}
     ORDER BY id`,
    uid
  );

  const overdueTaskCount = activeAssignedRows.filter(t => t.dueDate && t.dueDate < today).length;
  const pendingTaskCount = activeAssignedRows.filter(
    t => t.status === 'todo' || ['pending_manager', 'pending_director', 'returned'].includes(t.approvalStage)
  ).length;

  const transferableTaskIds = new Set();
  const taskProjectIds = new Set();
  for (const r of [...activeAssignedRows, ...activeCoassignedRows, ...activeManagerRows, ...activeDirectorRows]) {
    transferableTaskIds.add(Number(r.id));
    if (r.projectId) taskProjectIds.add(Number(r.projectId));
  }

  const completedTasksRow = db.get(
    `SELECT COUNT(*) AS n FROM tasks t
     WHERE ${COMPLETED_TASK_WHERE.replace(/\b(status|approval_stage)\b/g, 't.$1')}
       AND (t.assignee_id = ? OR t.created_by = ? OR t.manager_id = ? OR t.director_id = ?
            OR EXISTS (SELECT 1 FROM task_members tm WHERE tm.task_id = t.id AND tm.user_id = ?))`,
    uid, uid, uid, uid, uid
  );

  const ownedProjectRows = db.all(
    `SELECT id, name, status FROM projects WHERE owner_id = ? AND ${ACTIVE_PROJECT_WHERE} ORDER BY id`,
    uid
  );
  const managedProjectRows = db.all(
    `SELECT p.id, p.name, p.status
     FROM project_members pm
     JOIN projects p ON p.id = pm.project_id
     WHERE pm.user_id = ? AND pm.role = 'lead' AND p.${ACTIVE_PROJECT_WHERE}
     ORDER BY p.id`,
    uid
  );
  const memberProjectRows = db.all(
    `SELECT DISTINCT p.id
     FROM project_members pm
     JOIN projects p ON p.id = pm.project_id
     WHERE pm.user_id = ? AND p.${ACTIVE_PROJECT_WHERE}
     ORDER BY p.id`,
    uid
  );
  const completedProjectsRow = db.get(
    `SELECT COUNT(*) AS n FROM projects WHERE owner_id = ? AND ${COMPLETED_PROJECT_WHERE}`,
    uid
  );

  const transferableProjectIds = new Set([
    ...ownedProjectRows.map(p => Number(p.id)),
    ...managedProjectRows.map(p => Number(p.id)),
  ]);
  const associatedProjectIds = new Set([
    ...transferableProjectIds,
    ...memberProjectRows.map(p => Number(p.id)),
  ]);

  const requiredCapabilities = {
    needsBoard: transferableTaskIds.size > 0,
    needsProjectManage: transferableProjectIds.size > 0,
    needsManagerApproval: activeManagerRows.length > 0,
    needsDirectorApproval: activeDirectorRows.length > 0,
  };

  return {
    assignedTasks: activeAssignedRows.length,
    overdueTasks: overdueTaskCount,
    pendingTasks: pendingTaskCount,
    coassignedTasks: activeCoassignedRows.length,
    approvalManagerTasks: activeManagerRows.length,
    approvalDirectorTasks: activeDirectorRows.length,
    transferableTasks: transferableTaskIds.size,
    transferableTaskIds: [...transferableTaskIds],
    taskProjectIds: [...taskProjectIds],
    completedTasks: Number(completedTasksRow?.n || 0),
    ownedProjects: ownedProjectRows.length,
    managedProjects: managedProjectRows.length,
    transferableProjects: transferableProjectIds.size,
    transferableProjectIds: [...transferableProjectIds],
    associatedProjects: associatedProjectIds.size,
    completedProjects: Number(completedProjectsRow?.n || 0),
    requiresReplacement: transferableTaskIds.size > 0 || transferableProjectIds.size > 0,
    requiredCapabilities,
  };
}

/**
 * Returns preflight summary for the Super Admin confirmation modal.
 */
export function getEmployeeDeletionSummary(db, cfg, targetId, actorUser) {
  const uid = Number(targetId);
  if (!Number.isInteger(uid) || uid <= 0) {
    throw new HttpError(400, 'Некорректный ID сотрудника');
  }
  const target = db.get(
    `SELECT id, name, title, email, original_email, access, active,
            COALESCE(account_status, 'active') AS account_status,
            deleted_at, deleted_by, gender, nationality
     FROM users WHERE id = ?`,
    uid
  );
  if (!target) throw new HttpError(404, 'Сотрудник не найден');

  const protection = getDeletionProtection(target, cfg, actorUser);
  const responsibilities = inspectUserResponsibilities(db, uid);

  const activeCandidates = db.all(
    `SELECT id, name, title, email, access, active, permissions_json,
            COALESCE(account_status, 'active') AS account_status,
            COALESCE(gender, 'unspecified') AS gender,
            COALESCE(nationality, '') AS nationality
     FROM users
     WHERE id <> ? AND active = 1 AND deleted_at IS NULL AND COALESCE(account_status, 'active') = 'active'
     ORDER BY name`,
    uid
  );

  const eligibleReplacements = activeCandidates
    .map(r => {
      const hydrated = hydrateUserWithPermissions(r);
      const check = checkReplacementEligibility(hydrated, responsibilities.requiredCapabilities);
      return check.ok
        ? {
            id: hydrated.id,
            name: hydrated.name,
            title: hydrated.title,
            access: hydrated.access,
            gender: r.gender,
            nationality: r.nationality,
          }
        : null;
    })
    .filter(Boolean);

  return {
    user: {
      id: Number(target.id),
      name: target.name,
      title: target.title || '',
      email: displayUserEmail(target),
      access: target.access,
      active: Boolean(target.active),
      accountStatus: String(target.account_status || 'active'),
      deletedAt: target.deleted_at || null,
      gender: target.gender || 'unspecified',
      nationality: target.nationality || '',
    },
    canDelete: !protection.blocked,
    blockCode: protection.code || null,
    blockReason: protection.message || null,
    responsibilities: {
      assignedTasks: responsibilities.assignedTasks,
      overdueTasks: responsibilities.overdueTasks,
      pendingTasks: responsibilities.pendingTasks,
      coassignedTasks: responsibilities.coassignedTasks,
      approvalManagerTasks: responsibilities.approvalManagerTasks,
      approvalDirectorTasks: responsibilities.approvalDirectorTasks,
      transferableTasks: responsibilities.transferableTasks,
      completedTasks: responsibilities.completedTasks,
      ownedProjects: responsibilities.ownedProjects,
      managedProjects: responsibilities.managedProjects,
      transferableProjects: responsibilities.transferableProjects,
      associatedProjects: responsibilities.associatedProjects,
      completedProjects: responsibilities.completedProjects,
      requiresReplacement: responsibilities.requiresReplacement,
      requiredCapabilities: responsibilities.requiredCapabilities,
    },
    eligibleReplacements,
  };
}

/**
 * Writes a mandatory hash-chained audit record inside the caller's active transaction.
 * Throws on any error so the enclosing database transaction rolls back atomically.
 */
export function writeMandatoryAuditLog(db, {
  actorUserId = null,
  actorRole = null,
  action,
  targetType = null,
  targetId = null,
  status = 'success',
  ipAddress = '',
  userAgent = '',
  details = null,
}) {
  return insertHashedAuditLog(
    db,
    { actorUserId, actorRole, action, targetType, targetId, status, ipAddress, userAgent, details },
    { lockForUpdate: true, ipMax: 128, uaMax: 512 }
  );
}

/**
 * Performs secure, atomic soft deletion of an employee account with full responsibility
 * transfer, session/token/push/integration revocation, and transactional audit logging.
 */
export function softDeleteEmployee(db, cfg, {
  actorUser,
  targetId,
  replacementUserId = null,
  confirm = false,
  ip = '',
  userAgent = '',
  _beforeCommitHook = null,
}) {
  if (!actorUser || actorUser.access !== 'super_admin') {
    db.appendAuditLog({
      actorUserId: actorUser?.id ?? null,
      actorRole: actorUser?.access ?? null,
      action: 'user.delete_denied',
      targetType: 'user',
      targetId: Number(targetId) || null,
      status: 'denied',
      ipAddress: ip,
      userAgent,
      details: { reason: 'super_admin_required', outcome: 'denied' },
    });
    throw new HttpError(403, 'Удаление сотрудников доступно только Super Admin', 'FORBIDDEN');
  }

  const uid = Number(targetId);
  if (!Number.isInteger(uid) || uid <= 0) {
    throw new HttpError(400, 'Некорректный ID сотрудника');
  }

  if (confirm !== true) {
    throw new HttpError(400, 'Требуется явное подтверждение удаления сотрудника', 'CONFIRMATION_REQUIRED');
  }

  const preTarget = db.get(
    `SELECT id, name, title, email, original_email, access, active,
            COALESCE(account_status, 'active') AS account_status,
            deleted_at, deleted_by
     FROM users WHERE id = ?`,
    uid
  );
  if (!preTarget) {
    throw new HttpError(404, 'Сотрудник не найден');
  }

  const preProtection = getDeletionProtection(preTarget, cfg, actorUser);
  if (preProtection.blocked) {
    db.appendAuditLog({
      actorUserId: actorUser.id,
      actorRole: actorUser.access,
      action: preProtection.code === 'USER_ALREADY_DELETED' ? 'user.delete_duplicate' : 'user.delete_denied',
      targetType: 'user',
      targetId: uid,
      status: 'denied',
      ipAddress: ip,
      userAgent,
      details: {
        deletedUserId: uid,
        targetRole: preTarget.access,
        previousAccountStatus: String(preTarget.account_status || 'active'),
        reason: preProtection.reason || preProtection.code,
        outcome: 'denied',
      },
    });
    throw new HttpError(preProtection.status, preProtection.message, preProtection.code);
  }

  const parsedRepId = replacementUserId === undefined || replacementUserId === null || replacementUserId === ''
    ? null
    : Number(replacementUserId);
  if (parsedRepId !== null && (!Number.isInteger(parsedRepId) || parsedRepId <= 0)) {
    throw new HttpError(400, 'Некорректный ID заменяющего сотрудника', 'INVALID_REPLACEMENT');
  }
  if (parsedRepId !== null && parsedRepId === uid) {
    throw new HttpError(400, 'Нельзя передать задачи удаляемому сотруднику', 'INVALID_REPLACEMENT');
  }

  let originalEmailForCleanup = '';

  const result = db.tx(() => {
    const lockSql = db.engine === 'mysql' ? ' FOR UPDATE' : '';
    const target = db.get(
      `SELECT id, name, title, email, original_email, access, active,
              COALESCE(account_status, 'active') AS account_status,
              deleted_at, deleted_by
       FROM users WHERE id = ?${lockSql}`,
      uid
    );
    if (!target) {
      throw new HttpError(404, 'Сотрудник не найден');
    }
    const protection = getDeletionProtection(target, cfg, actorUser);
    if (protection.blocked) {
      throw new HttpError(protection.status, protection.message, protection.code);
    }

    const resp = inspectUserResponsibilities(db, uid);

    if (resp.requiresReplacement && parsedRepId === null) {
      throw new HttpError(
        400,
        'Выберите активного сотрудника для передачи незавершённых задач и проектов перед удалением',
        'REPLACEMENT_REQUIRED'
      );
    }

    let replacement = null;
    if (parsedRepId !== null) {
      const repRow = db.get(
        `SELECT id, name, title, email, access, active, permissions_json,
                COALESCE(account_status, 'active') AS account_status,
                deleted_at
         FROM users WHERE id = ?${lockSql}`,
        parsedRepId
      );
      if (!repRow || isDeletedUser(repRow)) {
        throw new HttpError(400, 'Заменяющий сотрудник не найден или удалён', 'INVALID_REPLACEMENT');
      }
      const hydratedRep = hydrateUserWithPermissions(repRow);
      const elig = checkReplacementEligibility(hydratedRep, resp.requiredCapabilities);
      if (!elig.ok) {
        throw new HttpError(400, elig.message, elig.code);
      }
      replacement = hydratedRep;
    }

    const nowMs = Date.now();
    const nowSql = utcNowSql();
    const nowIso = new Date(nowMs).toISOString();
    const previousAccountStatus = String(target.account_status || 'active');
    const origEmail = String(target.original_email || target.email || '').trim().toLowerCase();
    originalEmailForCleanup = origEmail;
    const tombstoneEmail = `deleted+${uid}.${nowMs}@deleted.invalid`;
    const deletedSentinel = `!deleted:${randomToken(24)}`;

    let transferredAssigned = 0;
    let transferredCoassigned = 0;
    let transferredManagerApprovals = 0;
    let transferredDirectorApprovals = 0;
    let transferredOwnedProjects = 0;
    let transferredManagedProjects = 0;

    if (replacement) {
      const repId = replacement.id;

      // 1. Reassign active, overdue, and pending primary task assignments (preserves completed/archived tasks).
      transferredAssigned = Number(db.run(
        `UPDATE tasks SET assignee_id = ?, updated_at = ?
         WHERE assignee_id = ? AND ${ACTIVE_TASK_WHERE}`,
        repId, nowSql, uid
      ).changes || 0);

      // 2. Reassign pending approval reviewer references on active tasks.
      transferredManagerApprovals = Number(db.run(
        `UPDATE tasks SET manager_id = ?, updated_at = ?
         WHERE manager_id = ? AND ${ACTIVE_TASK_WHERE}`,
        repId, nowSql, uid
      ).changes || 0);

      transferredDirectorApprovals = Number(db.run(
        `UPDATE tasks SET director_id = ?, updated_at = ?
         WHERE director_id = ? AND ${ACTIVE_TASK_WHERE}`,
        repId, nowSql, uid
      ).changes || 0);

      // 3. Reassign active co-assignee memberships cleanly without duplicate primary+coassignee rows.
      const coRows = db.all(
        `SELECT tm.task_id AS taskId, t.assignee_id AS assigneeId
         FROM task_members tm
         JOIN tasks t ON t.id = tm.task_id
         WHERE tm.user_id = ? AND tm.role = 'coassignee'
           AND ${ACTIVE_TASK_WHERE.replace(/\b(status|approval_stage)\b/g, 't.$1')}`,
        uid
      );
      for (const cr of coRows) {
        if (Number(cr.assigneeId) !== repId) {
          db.run(
            "INSERT OR IGNORE INTO task_members (task_id, user_id, role) VALUES (?, ?, 'coassignee')",
            cr.taskId, repId
          );
        }
        transferredCoassigned++;
      }

      // 4. Reassign active project ownership (preserves completed projects' historical owner).
      transferredOwnedProjects = Number(db.run(
        `UPDATE projects SET owner_id = ?, updated_at = ?
         WHERE owner_id = ? AND ${ACTIVE_PROJECT_WHERE}`,
        repId, nowSql, uid
      ).changes || 0);

      // 5. Reassign active project management/lead roles and preserve project access boundaries for transferred tasks.
      for (const pid of resp.transferableProjectIds) {
        const existingPm = db.get('SELECT role FROM project_members WHERE project_id = ? AND user_id = ?', pid, repId);
        if (!existingPm) {
          db.run(
            "INSERT INTO project_members (project_id, user_id, role, added_at) VALUES (?, ?, 'lead', ?)",
            pid, repId, nowSql
          );
        } else if (existingPm.role !== 'lead') {
          db.run(
            "UPDATE project_members SET role = 'lead' WHERE project_id = ? AND user_id = ?",
            pid, repId
          );
        }
        transferredManagedProjects++;
      }

      // Ensure replacement has member access to every active project containing tasks reassigned to them.
      for (const pid of resp.taskProjectIds) {
        if (resp.transferableProjectIds.includes(pid)) continue;
        const proj = db.get('SELECT id, owner_id AS ownerId, status FROM projects WHERE id = ?', pid);
        if (!proj || proj.status === 'done' || Number(proj.ownerId) === repId) continue;
        db.run(
          "INSERT OR IGNORE INTO project_members (project_id, user_id, role, added_at) VALUES (?, ?, 'member', ?)",
          pid, repId, nowSql
        );
      }
    }

    // Remove deleted employee from active task memberships (coassignees & watchers) and active project memberships;
    // historical completed tasks & completed projects keep their attribution untouched.
    db.run(
      `DELETE FROM task_members
       WHERE user_id = ?
         AND task_id IN (SELECT id FROM tasks WHERE ${ACTIVE_TASK_WHERE})`,
      uid
    );
    db.run(
      `DELETE FROM project_members
       WHERE user_id = ?
         AND project_id IN (SELECT id FROM projects WHERE ${ACTIVE_PROJECT_WHERE})`,
      uid
    );
    try {
      const nextHierId = replacement?.id ? Number(replacement.id) : null;
      db.run('UPDATE users SET manager_id = ? WHERE manager_id = ? AND deleted_at IS NULL AND id <> ?', nextHierId, uid, nextHierId || 0);
      db.run('UPDATE users SET director_id = ? WHERE director_id = ? AND deleted_at IS NULL AND id <> ?', nextHierId, uid, nextHierId || 0);
      db.run('UPDATE departments SET head_user_id = ? WHERE head_user_id = ?', nextHierId, uid);
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
    }

    // Atomic soft-delete update guarded against duplicate/concurrent execution.
    const upd = db.run(
      `UPDATE users
       SET active = 0,
           account_status = 'deleted',
           deleted_at = ?,
           deleted_by = ?,
           original_email = COALESCE(original_email, email),
           email = ?,
           password_hash = ?,
           must_change_password = 0,
           failed_login_attempts = 0,
           locked_until = NULL,
           mfa_enabled = 0,
           mfa_secret_enc = NULL,
           mfa_pending_secret_enc = NULL,
           mfa_pending_expires_at = NULL,
           mfa_last_used_step = NULL,
           updated_at = ?
       WHERE id = ? AND deleted_at IS NULL AND COALESCE(account_status, 'active') <> 'deleted'`,
      nowSql,
      actorUser.id,
      tombstoneEmail,
      deletedSentinel,
      nowSql,
      uid
    );
    if (Number(upd.changes || 0) !== 1) {
      throw new HttpError(409, 'Сотрудник уже удалён', 'USER_ALREADY_DELETED');
    }

    // Preserve HR profile & encrypted PII while marking employment terminated.
    db.run(
      "UPDATE employee_profiles SET employment_status = 'terminated', updated_by = ?, updated_at = ? WHERE user_id = ?",
      actorUser.id, nowSql, uid
    );

    // Immediately revoke all sessions, refresh tokens, trusted devices, MCP tokens, activation links, reset tokens & MFA challenges.
    const revokedSessions = Number(db.run(
      `UPDATE sessions
       SET revoked_at = ?, revoked_reason = 'user_deleted', refresh_token_hash = NULL
       WHERE user_id = ? AND (revoked_at IS NULL OR refresh_token_hash IS NOT NULL)`,
      nowMs, uid
    ).changes || 0);
    db.run('DELETE FROM trusted_devices WHERE user_id = ?', uid);
    try {
      db.run(
        "UPDATE mcp_connections SET revoked_at = ?, revoked_reason = 'user_deleted', updated_at = ? WHERE user_id = ? AND revoked_at IS NULL",
        nowSql, nowSql, uid
      );
      db.run('UPDATE mcp_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL', nowSql, uid);
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
    }
    try {
      const nextFallbackId = replacement?.id ? Number(replacement.id) : null;
      if (nextFallbackId) {
        db.run(
          'UPDATE tasks SET reviewer_id = ? WHERE reviewer_id = ? AND status NOT IN (\'done\', \'cancelled\')',
          nextFallbackId, uid
        );
        db.run(
          'UPDATE recurring_tasks SET assignee_id = ? WHERE assignee_id = ?',
          nextFallbackId, uid
        );
        db.run(
          'UPDATE recurring_tasks SET manager_id = ? WHERE manager_id = ?',
          nextFallbackId, uid
        );
      } else {
        db.run('UPDATE tasks SET reviewer_id = NULL WHERE reviewer_id = ? AND status NOT IN (\'done\', \'cancelled\')', uid);
        db.run('UPDATE recurring_tasks SET active = 0 WHERE assignee_id = ? OR created_by = ?', uid, uid);
      }
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
    }
    db.run(
      'UPDATE account_activations SET revoked_at = ? WHERE user_id = ? AND used_at IS NULL AND revoked_at IS NULL',
      nowMs, uid
    );
    db.run('UPDATE password_resets SET used_at = ? WHERE user_id = ? AND used_at IS NULL', nowMs, uid);
    db.run('UPDATE mfa_challenges SET consumed_at = ? WHERE user_id = ? AND consumed_at IS NULL', nowMs, uid);
    db.run('DELETE FROM mfa_recovery_codes WHERE user_id = ?', uid);

    // Disable push notifications and revoke active external integrations (Nextcloud / Google Drive).
    db.run('DELETE FROM push_subscriptions WHERE user_id = ?', uid);
    db.run(
      `UPDATE notification_preferences
       SET enabled = 0, notify_assigned = 0, notify_updated = 0, mobile_push_token = NULL, updated_at = ?
       WHERE user_id = ?`,
      nowSql, uid
    );
    db.run(
      `UPDATE user_integrations
       SET status = 'revoked', access_secret_enc = NULL, refresh_secret_enc = NULL,
           token_expires_at = NULL, last_error = 'user_deleted', updated_at = ?
       WHERE user_id = ?`,
      nowSql, uid
    );
    db.run('DELETE FROM integration_oauth_states WHERE user_id = ?', uid);
    try {
      db.run(
        `UPDATE user_mail_accounts
         SET status = 'revoked', password_enc = NULL, last_error = 'user_deleted', updated_at = ?
         WHERE user_id = ?`,
        nowSql, uid
      );
      db.run('DELETE FROM user_mail_extras WHERE user_id = ?', uid);
    } catch (mailErr) {
      if (!isMissingSchemaError(mailErr)) throw mailErr;
    }
    db.run('DELETE FROM file_shares WHERE shared_with = ?', uid);

    if (typeof _beforeCommitHook === 'function') {
      _beforeCommitHook({ uid, replacementId: replacement?.id || null });
    }

    // Mandatory audit record inside the same transaction so deletion & audit commit or roll back atomically.
    writeMandatoryAuditLog(db, {
      actorUserId: actorUser.id,
      actorRole: actorUser.access,
      action: 'user.delete',
      targetType: 'user',
      targetId: uid,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: {
        deletedUserId: uid,
        replacementUserId: replacement ? replacement.id : null,
        transferredTasks: resp.transferableTasks,
        transferredAssignedTasks: transferredAssigned,
        transferredCoassignedTasks: transferredCoassigned,
        transferredApprovalTasks: transferredManagerApprovals + transferredDirectorApprovals,
        transferredProjects: resp.transferableProjects,
        transferredOwnedProjects: transferredOwnedProjects,
        transferredManagedProjects: transferredManagedProjects,
        revokedSessions,
        previousAccountStatus,
        newAccountStatus: 'deleted',
        targetRole: target.access,
        deletedAt: nowIso,
        outcome: 'deleted',
      },
    });

    return {
      ok: true,
      deleted: true,
      deletedUserId: uid,
      deletedUserName: target.name,
      replacementUserId: replacement ? replacement.id : null,
      replacementUserName: replacement ? replacement.name : null,
      transferredTasks: resp.transferableTasks,
      transferredProjects: resp.transferableProjects,
      revokedSessions,
      previousAccountStatus,
      newAccountStatus: 'deleted',
      deletedAt: nowIso,
      firstTransferredTaskId: resp.transferableTaskIds[0] || null,
      firstTransferredProjectId: resp.transferableProjectIds[0] || null,
    };
  });

  if (originalEmailForCleanup) {
    try { clearLoginProtection(db, originalEmailForCleanup); } catch { /* non-fatal */ }
  }

  return result;
}
