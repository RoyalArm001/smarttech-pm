// 5-role Role-Based Access Control (RBAC) & Resource Authorization

export const ROLES = Object.freeze(['super_admin', 'admin', 'hr', 'manager', 'employee']);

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
export const canManageProjects = u => u?.access === 'super_admin' || u?.access === 'admin' || u?.access === 'manager';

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

export function canAccessProject(db, user, projectId) {
  if (!user) return false;
  if (isAdminOrAbove(user)) return true;
  if (user.access === 'hr') {
    // HR can see projects they own/member/participate in, or project directory metadata is scoped
    const hit = db.get(
      `SELECT 1 FROM projects p
       WHERE p.id = ? AND (
         p.owner_id = ?
         OR EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = p.id AND pm.user_id = ?)
         OR EXISTS (
           SELECT 1 FROM tasks t
           WHERE t.project_id = p.id AND (
             t.assignee_id = ? OR t.created_by = ?
             OR EXISTS (SELECT 1 FROM task_members tm WHERE tm.task_id = t.id AND tm.user_id = ?)
           )
         )
       )`,
      projectId, user.id, user.id, user.id, user.id, user.id
    );
    return Boolean(hit);
  }
  const hit = db.get(
    `SELECT 1 FROM projects p
     WHERE p.id = ? AND (
       p.owner_id = ?
       OR EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = p.id AND pm.user_id = ?)
       OR EXISTS (
         SELECT 1 FROM tasks t
         WHERE t.project_id = p.id AND (
           t.assignee_id = ? OR t.created_by = ?
           OR EXISTS (SELECT 1 FROM task_members tm WHERE tm.task_id = t.id AND tm.user_id = ?)
         )
       )
     )`,
    projectId, user.id, user.id, user.id, user.id, user.id
  );
  return Boolean(hit);
}

/**
 * Batched visibility for /api/state (replaces per-project / per-task canAccessProject calls).
 * Same rules as canAccessProject + canViewTask, evaluated in SQL with EXISTS and indexes.
 */
export function accessibleProjectIds(db, user) {
  if (!user) return new Set();
  if (isAdminOrAbove(user)) return null; // null = all
  const rows = db.all(
    `SELECT p.id FROM projects p
     WHERE p.owner_id = ?
        OR EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = p.id AND pm.user_id = ?)
        OR EXISTS (
          SELECT 1 FROM tasks t
          WHERE t.project_id = p.id AND (
            t.assignee_id = ? OR t.created_by = ?
            OR EXISTS (SELECT 1 FROM task_members tm WHERE tm.task_id = t.id AND tm.user_id = ?)
          )
        )`,
    // Plain positional parameters: node:sqlite in Node 22.13 rejects reused numbered parameters (?1).
    user.id, user.id, user.id, user.id, user.id
  );
  return new Set(rows.map(r => r.id));
}

export function canEditProject(user, project) {
  if (!user || !project) return false;
  if (isAdminOrAbove(user)) return true;
  return user.access === 'manager' && project.ownerId === user.id;
}

export function canDeleteProject(user, project) {
  if (!user || !project) return false;
  if (isAdminOrAbove(user)) return true;
  return user.access === 'manager' && project.ownerId === user.id;
}

export function canViewTask(db, user, task) {
  if (!user || !task) return false;
  if (isAdminOrAbove(user)) return true;
  if (
    task.assigneeId === user.id
    || task.createdBy === user.id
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
