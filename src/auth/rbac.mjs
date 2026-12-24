// 5-role Role-Based Access Control (RBAC) & Resource Authorization

export const ROLES = Object.freeze(['super_admin', 'admin', 'hr', 'manager', 'employee']);

export const PERMISSION_KEYS = Object.freeze([
  'dashboard',
  'projects',
  'board',
  'worklogs',
  'files',
  'team',
  'projects_manage',
  'tasks_manage',
  'storage_view',
  'security_view',
]);

const ROLE_DEFAULT_PERMISSIONS = Object.freeze({
  super_admin: Object.freeze({
    dashboard: true, projects: true, board: true, worklogs: true, files: true,
    team: true, projects_manage: true, tasks_manage: true, storage_view: true, security_view: true,
  }),
  admin: Object.freeze({
    dashboard: true, projects: true, board: true, worklogs: true, files: true,
    team: true, projects_manage: true, tasks_manage: true, storage_view: true, security_view: true,
  }),
  hr: Object.freeze({
    dashboard: true, projects: true, board: true, worklogs: false, files: true,
    team: true, projects_manage: false, tasks_manage: false, storage_view: false, security_view: false,
  }),
  manager: Object.freeze({
    dashboard: true, projects: true, board: true, worklogs: true, files: true,
    team: true, projects_manage: true, tasks_manage: true, storage_view: false, security_view: false,
  }),
  employee: Object.freeze({
    dashboard: true, projects: true, board: true, worklogs: true, files: true,
    team: true, projects_manage: false, tasks_manage: true, storage_view: false, security_view: false,
  }),
});

export function roleDefaultPermissions(role) {
  const norm = ROLES.includes(role) ? role : 'employee';
  return { ...ROLE_DEFAULT_PERMISSIONS[norm] };
}

export function resolveUserPermissions(role, rawPermissions = null) {
  const base = roleDefaultPermissions(role);
  if (role === 'super_admin' || !rawPermissions) return base;
  let parsed = rawPermissions;
  if (typeof rawPermissions === 'string') {
    try { parsed = JSON.parse(rawPermissions); } catch { return base; }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return base;
  for (const key of PERMISSION_KEYS) {
    if (typeof parsed[key] === 'boolean') base[key] = parsed[key];
  }
  return base;
}

export function hasPermission(user, permKey) {
  if (!user) return false;
  if (user.access === 'super_admin') return true;
  const perms = user.permissions || roleDefaultPermissions(user.access);
  return perms[permKey] === true;
}

export function sanitizePermissionsInput(actor, targetRole, incoming) {
  if (incoming === undefined) return { provided: false };
  if (incoming === null) return { provided: true, json: null };
  if (typeof incoming !== 'object' || Array.isArray(incoming)) {
    throw new Error('Поле permissions должно быть объектом или null');
  }
  if (targetRole === 'super_admin') {
    return { provided: true, json: null };
  }
  for (const key of Object.keys(incoming)) {
    if (!PERMISSION_KEYS.includes(key)) {
      throw new Error(`Неизвестное разрешение: ${key}`);
    }
    if (typeof incoming[key] !== 'boolean') {
      throw new Error(`Разрешение ${key} должно быть логическим значением`);
    }
  }
  const defaults = roleDefaultPermissions(targetRole);
  const out = {};
  for (const key of PERMISSION_KEYS) {
    const desired = typeof incoming[key] === 'boolean' ? incoming[key] : defaults[key];
    if (actor.access !== 'super_admin') {
      if ((key === 'security_view' || key === 'storage_view') && desired && actor.access !== 'admin') {
        throw new Error('Только Admin или Super Admin могут выдавать доступ к Хранилищу и Безопасности');
      }
      if (key === 'projects_manage' && desired && actor.access === 'hr') {
        throw new Error('HR не может выдавать право управления проектами');
      }
      if (desired && !hasPermission(actor, key)) {
        throw new Error(`Нельзя выдать право "${key}", которого нет у вашей учётной записи`);
      }
    }
    out[key] = desired;
  }
  return { provided: true, json: JSON.stringify(out), resolved: out };
}

export const ROLE_RANK = Object.freeze({
  employee: 1,
  manager: 2,
  hr: 3,
  admin: 4,
  super_admin: 5,
});

export function normalizeLegacyRole(role) {
  if (role === 'member') return 'employee';
  return ROLES.includes(role) ? role : 'employee';
}

export const isSuperAdmin = u => u?.access === 'super_admin';
export const isAdminOrAbove = u => u?.access === 'super_admin' || u?.access === 'admin';
export const isHrOrAbove = u => u?.access === 'super_admin' || u?.access === 'hr';
export const canManageUsers = u => u?.access === 'super_admin' || u?.access === 'admin' || u?.access === 'hr';
export const canViewAuditLogs = u => u?.access === 'super_admin' || u?.access === 'admin';
export const canManageSystem = u => u?.access === 'super_admin';
export const canExportBackup = u => u?.access === 'super_admin' || u?.access === 'admin';
export const canManageProjects = u => u?.access === 'super_admin' || u?.access === 'admin' || u?.access === 'manager' || hasPermission(u, 'projects_manage');

/**
 * Strict hierarchy (v1.3.2): Super Admin > Admin > HR > Manager > Employee.
 * An actor may only manage accounts of a strictly LOWER rank and may only assign strictly lower roles.
 * The only exception is Super Admin, who may assign every role (including promoting a second Super Admin)
 * and may change role / active state of another Super Admin (last-Super-Admin protection applies).
 */
export function allowedTargetRolesForActor(actor) {
  if (!actor) return [];
  if (actor.access === 'super_admin') return [...ROLES];
  if (actor.access === 'admin') return ['hr', 'manager', 'employee'];
  if (actor.access === 'hr') return ['manager', 'employee'];
  return [];
}

const rankOf = u => ROLE_RANK[u?.access] || 0;

/** Profile / role / activation management of targetUser (and role assignment when desiredRole is given). */
export function canActorManageUser(actor, targetUser, desiredRole = null) {
  if (!actor || !canManageUsers(actor)) return false;
  if (desiredRole && !allowedTargetRolesForActor(actor).includes(desiredRole)) return false;
  if (!targetUser) return true;
  if (actor.access === 'super_admin') return true;
  if (targetUser.id !== undefined && targetUser.id === actor.id) return false;
  return rankOf(targetUser) < rankOf(actor);
}

/**
 * Security-sensitive operations on ANOTHER account: password reset, password/e-mail change, MFA reset,
 * unlock, session revocation. Never allowed against an equal or higher rank - not even for Super Admin
 * against another Super Admin (that would allow silent takeover of a peer). Use self-service endpoints
 * (/api/me/password, /api/auth/mfa/*) for one's own account.
 */
export function canActorManageSecurity(actor, targetUser) {
  if (!actor || !targetUser || !canManageUsers(actor)) return false;
  if (targetUser.id === actor.id) return false;
  return rankOf(targetUser) < rankOf(actor);
}

/** Session revocation is defensive (it can only log someone out), so Super Admin may also apply it to a peer. */
export function canActorRevokeSessions(actor, targetUser) {
  if (!actor || !targetUser) return false;
  if (actor.access === 'super_admin') return true;
  return canActorManageSecurity(actor, targetUser);
}

export function canViewEmployeeProfile(actor, targetUserId) {
  if (!actor) return false;
  if (actor.id === targetUserId) return true;
  return actor.access === 'super_admin' || actor.access === 'hr' || actor.access === 'admin';
}

export function canViewSensitiveHrFields(actor) {
  if (!actor) return false;
  return actor.access === 'super_admin' || actor.access === 'hr';
}

export function canEditEmployeeHrFields(actor) {
  if (!actor) return false;
  return actor.access === 'super_admin' || actor.access === 'hr';
}

export function isMissingSchemaError(err) {
  const code = String(err?.code || '');
  const msg = String(err?.message || '');
  return (
    code === 'ER_BAD_FIELD_ERROR'
    || code === 'ER_NO_SUCH_TABLE'
    || err?.errno === 1054
    || err?.errno === 1146
    || /no such (?:column|table)|has no column named|Unknown column|doesn't exist/i.test(msg)
  );
}

export function canAccessProject(db, user, projectId) {
  if (!user) return false;
  if (isAdminOrAbove(user)) return true;
  const runCheck = (withApprovals, withReviewer = false) => {
    const extraTaskRoles = withApprovals
      ? (withReviewer ? ' OR t.manager_id = ? OR t.director_id = ? OR t.reviewer_id = ?' : ' OR t.manager_id = ? OR t.director_id = ?')
      : '';
    const extraParams = withApprovals ? (withReviewer ? [user.id, user.id, user.id] : [user.id, user.id]) : [];
    const hit = db.get(
      `SELECT 1 FROM projects p
       WHERE p.id = ? AND (
         p.owner_id = ?
         OR EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = p.id AND pm.user_id = ?)
         OR EXISTS (
           SELECT 1 FROM tasks t
           WHERE t.project_id = p.id AND (
             t.assignee_id = ? OR t.created_by = ?${extraTaskRoles}
             OR EXISTS (SELECT 1 FROM task_members tm WHERE tm.task_id = t.id AND tm.user_id = ?)
           )
         )
       )`,
      projectId, user.id, user.id, user.id, user.id, ...extraParams, user.id
    );
    return Boolean(hit);
  };
  try {
    return runCheck(true, true);
  } catch (err) {
    if (isMissingSchemaError(err)) {
      try { return runCheck(true, false); } catch (err2) {
        if (isMissingSchemaError(err2)) return runCheck(false, false);
        throw err2;
      }
    }
    throw err;
  }
}

/**
 * Batched visibility for /api/state (replaces per-project / per-task canAccessProject calls).
 * Same rules as canAccessProject + canViewTask, evaluated in SQL with EXISTS and indexes.
 */
export function accessibleProjectIds(db, user) {
  if (!user) return new Set();
  if (isAdminOrAbove(user)) return null; // null = all
  const fetchIds = (withApprovals, withReviewer = false) => {
    const extraTaskRoles = withApprovals
      ? (withReviewer ? ' OR t.manager_id = ? OR t.director_id = ? OR t.reviewer_id = ?' : ' OR t.manager_id = ? OR t.director_id = ?')
      : '';
    const extraParams = withApprovals ? (withReviewer ? [user.id, user.id, user.id] : [user.id, user.id]) : [];
    return db.all(
      `SELECT p.id FROM projects p
       WHERE p.owner_id = ?
          OR EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = p.id AND pm.user_id = ?)
          OR EXISTS (
            SELECT 1 FROM tasks t
            WHERE t.project_id = p.id AND (
              t.assignee_id = ? OR t.created_by = ?${extraTaskRoles}
              OR EXISTS (SELECT 1 FROM task_members tm WHERE tm.task_id = t.id AND tm.user_id = ?)
            )
          )`,
      // Plain positional parameters: node:sqlite in Node 22.13 rejects reused numbered parameters (?1).
      user.id, user.id, user.id, user.id, ...extraParams, user.id
    );
  };
  let rows;
  try {
    rows = fetchIds(true, true);
  } catch (err) {
    if (isMissingSchemaError(err)) {
      try { rows = fetchIds(true, false); } catch (err2) {
        if (isMissingSchemaError(err2)) rows = fetchIds(false, false);
        else throw err2;
      }
    } else throw err;
  }
  return new Set(rows.map(r => r.id));
}

export function canEditProject(user, project) {
  if (!user || !project) return false;
  if (isAdminOrAbove(user)) return true;
  return (user.access === 'manager' || hasPermission(user, 'projects_manage')) && project.ownerId === user.id;
}

export function canDeleteProject(user, project) {
  if (!user || !project) return false;
  if (isAdminOrAbove(user)) return true;
  return (user.access === 'manager' || hasPermission(user, 'projects_manage')) && project.ownerId === user.id;
}

export function canViewTask(db, user, task) {
  if (!user || !task) return false;
  if (isAdminOrAbove(user)) return true;
  if (
    task.assigneeId === user.id
    || task.createdBy === user.id
    || task.managerId === user.id
    || task.directorId === user.id
    || task.reviewerId === user.id
    || (task.coassignees || []).includes(user.id)
    || (task.watchers || []).includes(user.id)
  ) {
    return true;
  }
  return canAccessProject(db, user, task.projectId);
}

export function canEditTask(db, user, task) {
  if (!user || !task) return false;
  if (isAdminOrAbove(user)) return true;
  if (user.access === 'manager') {
    const p = db.get('SELECT owner_id AS ownerId FROM projects WHERE id = ?', task.projectId);
    if (p && p.ownerId === user.id) return true;
  }
  return (
    task.assigneeId === user.id
    || task.createdBy === user.id
    || task.managerId === user.id
    || task.directorId === user.id
    || task.reviewerId === user.id
    || (task.coassignees || []).includes(user.id)
  );
}

export function canDeleteTask(db, user, task) {
  if (!user || !task) return false;
  if (isAdminOrAbove(user)) return true;
  if (user.access === 'manager') {
    const p = db.get('SELECT owner_id AS ownerId FROM projects WHERE id = ?', task.projectId);
    if (p && p.ownerId === user.id) return true;
  }
  return task.createdBy === user.id;
}
