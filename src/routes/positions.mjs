import { utcNowSql } from '../db/db.mjs';
import { isMissingSchemaError } from '../auth/rbac.mjs';
import { HttpError, rejectUnknownFields, str } from '../core/validation.mjs';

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

/**
 * Resolves optional departmentId + department name without discarding legacy free-text department strings.
 */
export function resolveDepartmentForUser(db, { departmentId, currentDepartmentId = null, department = '' }) {
  if (departmentId === undefined || departmentId === null || departmentId === '') {
    const cleanText = String(department || '').trim();
    if (!cleanText) {
      return {
        departmentId: (departmentId === null || departmentId === '') ? null : (currentDepartmentId || null),
        department: '',
      };
    }
    try {
      const matched = db.get('SELECT id, name FROM departments WHERE lower(trim(name)) = lower(trim(?))', cleanText);
      if (matched) return { departmentId: Number(matched.id), department: matched.name };
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
    }
    return {
      departmentId: currentDepartmentId || null,
      department: cleanText,
    };
  }
  const did = Number(departmentId);
  if (!Number.isInteger(did) || did <= 0) {
    throw new HttpError(400, 'Некорректный идентификатор отдела', 'INVALID_DEPARTMENT');
  }
  const dept = db.get('SELECT id, name, head_user_id AS headUserId, active FROM departments WHERE id = ?', did);
  if (!dept) throw new HttpError(400, 'Выбранный отдел не найден', 'INVALID_DEPARTMENT');
  if (!dept.active && Number(currentDepartmentId || 0) !== did) {
    throw new HttpError(400, 'Нельзя назначить неактивный отдел', 'INACTIVE_DEPARTMENT');
  }
  return {
    departmentId: Number(dept.id),
    department: String(dept.name || ''),
    headUserId: dept.headUserId ? Number(dept.headUserId) : null,
  };
}

export function registerDepartmentRoutes(route, { db, workDb }) {
  route('GET', '/api/departments', {}, ({ user, url }) => {
    const includeInactive = url.searchParams.get('includeInactive') === '1'
      && ['super_admin', 'admin', 'hr'].includes(user.access);
    try {
      const rows = workDb.all(
        `SELECT d.id, d.name, d.description, d.head_user_id AS headUserId, d.active,
                d.created_by AS createdBy, d.created_at AS createdAt, d.updated_at AS updatedAt,
                COALESCE(hu.name, '') AS headName,
                (SELECT COUNT(*) FROM users u WHERE (u.department_id = d.id OR (u.department_id IS NULL AND lower(trim(u.department)) = lower(trim(d.name)))) AND u.deleted_at IS NULL) AS userCount
         FROM departments d
         LEFT JOIN users hu ON hu.id = d.head_user_id
         ${includeInactive ? '' : 'WHERE d.active = 1'}
         ORDER BY d.active DESC, d.name ASC`
      );
      return {
        departments: rows.map(r => ({
          id: Number(r.id),
          name: r.name,
          description: r.description || '',
          headUserId: r.headUserId ? Number(r.headUserId) : null,
          headName: r.headName || '',
          active: Boolean(r.active),
          userCount: Number(r.userCount || 0),
          createdBy: r.createdBy ? Number(r.createdBy) : null,
          createdAt: r.createdAt || null,
          updatedAt: r.updatedAt || null,
        })),
      };
    } catch (err) {
      if (isMissingSchemaError(err)) return { departments: [] };
      throw err;
    }
  });

  route('POST', '/api/departments', { roles: ['super_admin', 'admin', 'hr'], statusCode: 201 }, ({ user, body, ip, userAgent }) => {
    rejectUnknownFields(body || {}, ['name', 'description', 'headUserId', 'active']);
    const name = str(body?.name, 'Название отдела', { required: true, min: 1, max: 160 }).trim();
    const description = str(body?.description || '', 'Описание отдела', { max: 500 }).trim();
    const active = body?.active === undefined ? 1 : (body.active === true || Number(body.active) === 1 ? 1 : 0);
    let headUserId = null;
    if (body?.headUserId !== undefined && body.headUserId !== null && body.headUserId !== '') {
      headUserId = Number(body.headUserId);
      if (!Number.isInteger(headUserId) || headUserId <= 0) {
        throw new HttpError(400, 'Некорректный руководитель отдела', 'INVALID_DEPARTMENT_HEAD');
      }
      const head = workDb.get("SELECT id FROM users WHERE id = ? AND deleted_at IS NULL AND COALESCE(account_status, 'active') <> 'deleted'", headUserId);
      if (!head) throw new HttpError(400, 'Руководитель отдела не найден или удалён', 'INVALID_DEPARTMENT_HEAD');
    }

    const dup = workDb.get('SELECT id FROM departments WHERE lower(trim(name)) = lower(trim(?))', name);
    if (dup) throw new HttpError(409, 'Отдел с таким названием уже существует', 'DEPARTMENT_EXISTS');

    const nowSql = utcNowSql();
    const res = workDb.run(
      'INSERT INTO departments (name, description, head_user_id, active, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      name, description, headUserId, active, user.id, nowSql, nowSql
    );
    const id = Number(res.lastInsertRowid);
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'department.create',
      targetType: 'department',
      targetId: id,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { name, headUserId, active: Boolean(active) },
    });
    const dept = {
      id,
      name,
      description,
      headUserId,
      active: Boolean(active),
      userCount: 0,
      createdBy: user.id,
      createdAt: nowSql,
      updatedAt: nowSql,
    };
    return { ok: true, department: dept, ...dept };
  });

  route('PUT', '/api/departments/:id', { roles: ['super_admin', 'admin', 'hr'] }, ({ user, params, body, ip, userAgent }) => {
    const id = Number(params.id);
    if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'Некорректный ID отдела');
    const cur = workDb.get('SELECT id, name, description, head_user_id AS headUserId, active FROM departments WHERE id = ?', id);
    if (!cur) throw new HttpError(404, 'Отдел не найден');

    rejectUnknownFields(body || {}, ['name', 'description', 'headUserId', 'active']);
    const nextName = body?.name !== undefined
      ? str(body.name, 'Название отдела', { required: true, min: 1, max: 160 }).trim()
      : cur.name;
    const nextDesc = body?.description !== undefined
      ? str(body.description, 'Описание отдела', { max: 500 }).trim()
      : (cur.description || '');
    const nextActive = body?.active !== undefined ? (body.active === true || Number(body.active) === 1 ? 1 : 0) : Number(cur.active);
    let nextHeadId = cur.headUserId ? Number(cur.headUserId) : null;
    if (body?.headUserId !== undefined) {
      if (body.headUserId === null || body.headUserId === '') nextHeadId = null;
      else {
        nextHeadId = Number(body.headUserId);
        if (!Number.isInteger(nextHeadId) || nextHeadId <= 0) {
          throw new HttpError(400, 'Некорректный руководитель отдела', 'INVALID_DEPARTMENT_HEAD');
        }
        const head = workDb.get("SELECT id FROM users WHERE id = ? AND deleted_at IS NULL AND COALESCE(account_status, 'active') <> 'deleted'", nextHeadId);
        if (!head) throw new HttpError(400, 'Руководитель отдела не найден или удалён', 'INVALID_DEPARTMENT_HEAD');
      }
    }

    const dup = workDb.get('SELECT id FROM departments WHERE lower(trim(name)) = lower(trim(?)) AND id <> ?', nextName, id);
    if (dup) throw new HttpError(409, 'Отдел с таким названием уже существует', 'DEPARTMENT_EXISTS');

    const nowSql = utcNowSql();
    workDb.tx(() => {
      workDb.run(
        'UPDATE departments SET name = ?, description = ?, head_user_id = ?, active = ?, updated_at = ? WHERE id = ?',
        nextName, nextDesc, nextHeadId, nextActive, nowSql, id
      );
      if (nextName !== cur.name) {
        workDb.run(
          "UPDATE users SET department = ?, updated_at = ? WHERE department_id = ? AND deleted_at IS NULL AND COALESCE(account_status, 'active') <> 'deleted'",
          nextName, nowSql, id
        );
      }
    });
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: nextActive ? 'department.update' : 'department.deactivate',
      targetType: 'department',
      targetId: id,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { oldName: cur.name, name: nextName, headUserId: nextHeadId, active: Boolean(nextActive) },
    });
    const dept = {
      id,
      name: nextName,
      description: nextDesc,
      headUserId: nextHeadId,
      active: Boolean(nextActive),
      updatedAt: nowSql,
    };
    return { ok: true, department: dept, ...dept };
  });

  route('DELETE', '/api/departments/:id', { roles: ['super_admin', 'admin', 'hr'] }, ({ user, params, ip, userAgent }) => {
    const id = Number(params.id);
    if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'Некорректный ID отдела');
    const cur = workDb.get('SELECT id, name FROM departments WHERE id = ?', id);
    if (!cur) throw new HttpError(404, 'Отдел не найден');
    const nowSql = utcNowSql();
    workDb.run('UPDATE departments SET active = 0, updated_at = ? WHERE id = ?', nowSql, id);
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'department.deactivate',
      targetType: 'department',
      targetId: id,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { name: cur.name },
    });
    return { ok: true, id, active: false };
  });
}
