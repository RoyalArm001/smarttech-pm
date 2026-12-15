import { utcNowSql } from './db.mjs';
import { isMissingSchemaError } from './rbac.mjs';
import { HttpError, rejectUnknownFields, str } from './validation.mjs';

/**
 * Validates that managerId and directorId reference active, non-deleted users
 * and never form self-management or circular management loops.
 */
export function validateHierarchyLinks(db, userId, managerId, directorId) {
  const uid = userId ? Number(userId) : 0;
  const mgr = managerId ? Number(managerId) : null;
  const dir = directorId ? Number(directorId) : null;

  if (mgr && uid && mgr === uid) {
    throw new HttpError(400, 'Сотрудник не может быть своим непосредственным руководителем', 'HIERARCHY_CYCLE');
  }
  if (dir && uid && dir === uid) {
    throw new HttpError(400, 'Сотрудник не может быть своим директором', 'HIERARCHY_CYCLE');
  }

  const checkUserExists = (refUserId, label) => {
    if (!refUserId) return;
    const row = db.get(
      "SELECT id, active, deleted_at, COALESCE(account_status, 'active') AS accountStatus FROM users WHERE id = ?",
      refUserId
    );
    if (!row || row.deleted_at || row.accountStatus === 'deleted') {
      throw new HttpError(400, `${label}: сотрудник не найден или удалён`, 'INVALID_HIERARCHY_USER');
    }
  };

  checkUserExists(mgr, 'Непосредственный руководитель');
  checkUserExists(dir, 'Директор / руководитель отдела');

  if (!uid) return { managerId: mgr, directorId: dir };

  // Walk upward along manager_id & director_id links to prevent cycles (A -> B -> A or multi-hop).
  const loadParents = id => {
    try {
      const r = db.get('SELECT manager_id AS managerId, director_id AS directorId FROM users WHERE id = ? AND deleted_at IS NULL', id);
      return r ? [r.managerId ? Number(r.managerId) : 0, r.directorId ? Number(r.directorId) : 0].filter(Boolean) : [];
    } catch (err) {
      if (isMissingSchemaError(err)) return [];
      throw err;
    }
  };

  const queue = [mgr, dir].filter(Boolean);
  const visited = new Set([uid]);
  let hops = 0;
  while (queue.length && hops < 128) {
    hops++;
    const cur = queue.shift();
    if (cur === uid) {
      throw new HttpError(400, 'Обнаружена циклическая иерархия управления', 'HIERARCHY_CYCLE');
    }
    if (visited.has(cur)) continue;
    visited.add(cur);
    for (const parentId of loadParents(cur)) {
      if (parentId === uid) {
        throw new HttpError(400, 'Обнаружена циклическая иерархия управления', 'HIERARCHY_CYCLE');
      }
      if (!visited.has(parentId)) queue.push(parentId);
    }
  }

  return { managerId: mgr, directorId: dir };
}

export function resolvePositionForUser(db, { positionId, currentPositionId = null, title = '', department = '' }) {
  if (positionId === undefined || positionId === null || positionId === '') {
    return {
      positionId: positionId === null || positionId === '' ? null : (currentPositionId || null),
      title: String(title || ''),
      department: String(department || ''),
    };
  }
  const pid = Number(positionId);
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new HttpError(400, 'Некорректный идентификатор должности', 'INVALID_POSITION');
  }
  const pos = db.get('SELECT id, name, department, active FROM job_positions WHERE id = ?', pid);
  if (!pos) {
    throw new HttpError(400, 'Выбранная должность не найдена', 'INVALID_POSITION');
  }
  if (!pos.active && Number(currentPositionId || 0) !== pid) {
    throw new HttpError(400, 'Нельзя назначить неактивную должность', 'INACTIVE_POSITION');
  }
  return {
    positionId: Number(pos.id),
    title: String(title || '').trim() || String(pos.name || ''),
    department: String(department || '').trim() || String(pos.department || ''),
  };
}

export function registerPositionRoutes(route, { db, workDb }) {
  route('GET', '/api/positions', {}, ({ user, url }) => {
    const includeInactive = url.searchParams.get('includeInactive') === '1'
      && ['super_admin', 'admin', 'hr'].includes(user.access);
    try {
      const rows = workDb.all(
        `SELECT p.id, p.name, p.department, p.active, p.created_by AS createdBy, p.created_at AS createdAt, p.updated_at AS updatedAt,
                (SELECT COUNT(*) FROM users u WHERE u.position_id = p.id AND u.deleted_at IS NULL) AS userCount
         FROM job_positions p
         ${includeInactive ? '' : 'WHERE p.active = 1'}
         ORDER BY p.active DESC, p.name ASC`
      );
      return {
        positions: rows.map(r => ({
          id: Number(r.id),
          name: r.name,
          department: r.department || '',
          active: Boolean(r.active),
          userCount: Number(r.userCount || 0),
          createdBy: r.createdBy ? Number(r.createdBy) : null,
          createdAt: r.createdAt || null,
          updatedAt: r.updatedAt || null,
        })),
      };
    } catch (err) {
      if (isMissingSchemaError(err)) return { positions: [] };
      throw err;
    }
  });

  route('POST', '/api/positions', { roles: ['super_admin', 'admin', 'hr'], statusCode: 201 }, ({ user, body, ip, userAgent }) => {
    rejectUnknownFields(body || {}, ['name', 'department', 'active']);
    const name = str(body?.name, 'Название должности', { required: true, min: 1, max: 160 }).trim();
    const department = str(body?.department || '', 'Отдел', { max: 120 }).trim();
    const active = body?.active === undefined ? 1 : (Number(body.active) || body.active === true ? 1 : 0);

    const dup = workDb.get('SELECT id FROM job_positions WHERE lower(trim(name)) = lower(trim(?))', name);
    if (dup) {
      throw new HttpError(409, 'Должность с таким названием уже существует', 'POSITION_EXISTS');
    }
    const nowSql = utcNowSql();
    const res = workDb.run(
      'INSERT INTO job_positions (name, department, active, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      name, department, active, user.id, nowSql, nowSql
    );
    const id = Number(res.lastInsertRowid);
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'position.create',
      targetType: 'position',
      targetId: id,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { name, department, active: Boolean(active) },
    });
    const pos = {
      id,
      name,
      department,
      active: Boolean(active),
      userCount: 0,
      createdBy: user.id,
      createdAt: nowSql,
      updatedAt: nowSql,
    };
    return {
      ok: true,
      position: pos,
      ...pos,
    };
  });

  route('PUT', '/api/positions/:id', { roles: ['super_admin', 'admin', 'hr'] }, ({ user, params, body, ip, userAgent }) => {
    const id = Number(params.id);
    if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'Некорректный ID должности');
    const cur = workDb.get('SELECT id, name, department, active FROM job_positions WHERE id = ?', id);
    if (!cur) throw new HttpError(404, 'Должность не найдена');

    rejectUnknownFields(body || {}, ['name', 'department', 'active']);
    const nextName = body?.name !== undefined
      ? str(body.name, 'Название должности', { required: true, min: 1, max: 160 }).trim()
      : cur.name;
    const nextDept = body?.department !== undefined
      ? str(body.department, 'Отдел', { max: 120 }).trim()
      : (cur.department || '');
    const nextActive = body?.active !== undefined ? (body.active === true || Number(body.active) === 1 ? 1 : 0) : Number(cur.active);

    const dup = workDb.get('SELECT id FROM job_positions WHERE lower(trim(name)) = lower(trim(?)) AND id <> ?', nextName, id);
    if (dup) throw new HttpError(409, 'Должность с таким названием уже существует', 'POSITION_EXISTS');

    const nowSql = utcNowSql();
    workDb.tx(() => {
      workDb.run(
        'UPDATE job_positions SET name = ?, department = ?, active = ?, updated_at = ? WHERE id = ?',
        nextName, nextDept, nextActive, nowSql, id
      );
      if (nextName !== cur.name) {
        // Keep active non-deleted users synced with renamed position while preserving deleted employees' history.
        workDb.run(
          "UPDATE users SET title = ?, updated_at = ? WHERE position_id = ? AND deleted_at IS NULL AND COALESCE(account_status, 'active') <> 'deleted'",
          nextName, nowSql, id
        );
      }
    });

    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: nextActive ? 'position.update' : 'position.deactivate',
      targetType: 'position',
      targetId: id,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { oldName: cur.name, name: nextName, department: nextDept, active: Boolean(nextActive) },
    });
    const pos = {
      id,
      name: nextName,
      department: nextDept,
      active: Boolean(nextActive),
      updatedAt: nowSql,
    };
    return {
      ok: true,
      position: pos,
      ...pos,
    };
  });

  route('DELETE', '/api/positions/:id', { roles: ['super_admin', 'admin', 'hr'] }, ({ user, params, ip, userAgent }) => {
    const id = Number(params.id);
    if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'Некорректный ID должности');
    const cur = workDb.get('SELECT id, name, department, active FROM job_positions WHERE id = ?', id);
    if (!cur) throw new HttpError(404, 'Должность не найдена');
    const nowSql = utcNowSql();
    workDb.run('UPDATE job_positions SET active = 0, updated_at = ? WHERE id = ?', nowSql, id);
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'position.deactivate',
      targetType: 'position',
      targetId: id,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { name: cur.name },
    });
    return { ok: true, id, active: false };
  });
}
