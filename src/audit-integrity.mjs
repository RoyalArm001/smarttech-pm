import { sha256Hex } from './crypto.mjs';

/**
 * Computes legacy V1 audit hash (pre-userAgent binding) so existing historical rows
 * continue verifying cleanly after upgrading to V2.
 */
export function computeAuditHashV1(row, prevHash) {
  return sha256Hex(JSON.stringify([
    prevHash,
    row.ts,
    row.actorUserId ?? null,
    row.actorRole ?? null,
    row.action,
    row.targetType ?? null,
    row.targetId == null ? null : String(row.targetId),
    row.status || 'success',
    row.ipAddress || '',
    row.detailsJson ?? null,
  ]));
}

/**
 * Computes V2 hash-chained audit digest including normalized `userAgent` alongside actor,
 * action, target, status, IP, timestamp and serialized details.
 */
export function computeAuditHashV2(row, prevHash) {
  return sha256Hex(JSON.stringify([
    'v2',
    prevHash,
    row.ts,
    row.actorUserId ?? null,
    row.actorRole ?? null,
    row.action,
    row.targetType ?? null,
    row.targetId == null ? null : String(row.targetId),
    row.status || 'success',
    row.ipAddress || '',
    row.userAgent || '',
    row.detailsJson ?? null,
  ]));
}

/**
 * Appends a single V2 hash-chained audit record inside an active transaction (or standalone),
 * returning the persisted digest and timestamp, or throwing if the row cannot be persisted.
 */
export function insertHashedAuditLog(db, {
  actorUserId = null,
  actorRole = null,
  action,
  targetType = null,
  targetId = null,
  status = 'success',
  ipAddress = '',
  userAgent = '',
  details = null,
}, { lockForUpdate = false, ipMax = 128, uaMax = 512 } = {}) {
  const lockSql = lockForUpdate && db.engine === 'mysql' ? ' FOR UPDATE' : '';
  const last = db.get(`SELECT entry_hash FROM audit_logs ORDER BY id DESC LIMIT 1${lockSql}`);
  const prevHash = last?.entry_hash || 'GENESIS';
  const ts = new Date().toISOString();
  const cleanIp = String(ipAddress || '').slice(0, ipMax);
  const cleanUa = String(userAgent || '').slice(0, uaMax);
  const cleanTargetId = targetId == null ? null : String(targetId).slice(0, 128);
  const detailsJson = details ? JSON.stringify(details) : null;
  const entryHash = computeAuditHashV2({
    ts,
    actorUserId,
    actorRole,
    action,
    targetType,
    targetId: cleanTargetId,
    status,
    ipAddress: cleanIp,
    userAgent: cleanUa,
    detailsJson,
  }, prevHash);

  const res = db.run(
    `INSERT INTO audit_logs (ts, actor_user_id, actor_role, action, target_type, target_id, status, ip_address, user_agent, details_json, prev_hash, entry_hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ts,
    actorUserId,
    actorRole,
    action,
    targetType,
    cleanTargetId,
    status,
    cleanIp,
    cleanUa,
    detailsJson,
    prevHash,
    entryHash
  );
  if (!res || Number(res.changes || 0) !== 1) {
    throw new Error('Audit log entry could not be persisted');
  }
  return { id: Number(res.lastInsertRowid || 0), ts, prevHash, entryHash };
}

/**
 * Verifies hash linkage and row integrity across stored audit log rows.
 * Accepts both legacy V1 digests (written prior to userAgent hash binding) and V2 digests.
 */
export function verifyAuditLogChain(db, { limit = 5000 } = {}) {
  const safeLimit = Math.max(1, Math.min(50_000, Number(limit) || 5000));
  const totalRows = Number(db.get('SELECT COUNT(*) AS n FROM audit_logs')?.n || 0);
  if (!totalRows) {
    return { ok: true, checked: 0, totalRows: 0, validCount: 0, v2Count: 0, legacyV1Count: 0, brokenAtId: null, reason: '' };
  }

  const rows = db.all(
    `SELECT id, ts, actor_user_id AS actorUserId, actor_role AS actorRole, action,
            target_type AS targetType, target_id AS targetId, status,
            ip_address AS ipAddress, user_agent AS userAgent, details_json AS detailsJson,
            prev_hash AS prevHash, entry_hash AS entryHash
     FROM audit_logs
     ORDER BY id DESC
     LIMIT ?`,
    safeLimit
  ).reverse();

  let expectedPrev = 'GENESIS';
  const firstId = Number(rows[0].id);
  const prior = db.get('SELECT entry_hash FROM audit_logs WHERE id < ? ORDER BY id DESC LIMIT 1', firstId);
  if (prior?.entry_hash) expectedPrev = prior.entry_hash;

  let validCount = 0;
  let v2Count = 0;
  let legacyV1Count = 0;

  for (const row of rows) {
    const id = Number(row.id);
    if (!row.entryHash || String(row.prevHash || '') !== expectedPrev) {
      return {
        ok: false,
        checked: rows.length,
        totalRows,
        validCount,
        v2Count,
        legacyV1Count,
        brokenAtId: id,
        reason: 'prev_hash link mismatch',
      };
    }
    const hV2 = computeAuditHashV2(row, expectedPrev);
    if (row.entryHash === hV2) {
      v2Count++;
      validCount++;
      expectedPrev = row.entryHash;
      continue;
    }
    const hV1 = computeAuditHashV1(row, expectedPrev);
    if (row.entryHash === hV1) {
      legacyV1Count++;
      validCount++;
      expectedPrev = row.entryHash;
      continue;
    }
    return {
      ok: false,
      checked: rows.length,
      totalRows,
      validCount,
      v2Count,
      legacyV1Count,
      brokenAtId: id,
      reason: 'entry_hash integrity mismatch',
    };
  }

  return {
    ok: true,
    checked: rows.length,
    totalRows,
    validCount,
    v2Count,
    legacyV1Count,
    brokenAtId: null,
    reason: '',
  };
}
