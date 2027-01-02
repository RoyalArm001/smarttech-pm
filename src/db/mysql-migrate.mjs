import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { utcNowSql } from './db.mjs';
import { mysqlIdentifier } from './mysql-db.mjs';
import { initializeMysqlSchema, MYSQL_SCHEMA_VERSION, normalizeMysqlDatetime } from './mysql-schema.mjs';
import { TABLE_SPECS } from './sqlite-backup.mjs';
import { HttpError } from '../core/validation.mjs';

function openReadOnlySqlite(source) {
  if (typeof source === 'string') {
    const abs = path.resolve(source);
    if (!fs.existsSync(abs)) {
      throw new HttpError(404, `Файл SQLite не найден: ${abs}`);
    }
    const raw = new DatabaseSync(abs, { readOnly: true });
    return { db: raw, closeOnDone: true };
  }
  if (source?.raw) {
    return { db: source.raw, closeOnDone: false };
  }
  return { db: source, closeOnDone: false };
}

function sqliteTableExists(sdb, name) {
  return Boolean(sdb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

function sqliteTableCols(sdb, name) {
  if (!sqliteTableExists(sdb, name)) return new Set();
  return new Set(sdb.prepare(`PRAGMA table_info("${name}")`).all().map(r => r.name));
}

function mysqlTableExists(mdb, name) {
  return Boolean(mdb.get('SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?', name));
}

function pkKey(spec, row) {
  return spec.pk.map(k => String(row[k] ?? '')).join('|');
}

function normCompareVal(spec, col, val) {
  if (val === undefined || val === null) return null;
  if (spec.datetimeCols?.has(col)) return normalizeMysqlDatetime(val);
  if (typeof val === 'boolean') return val ? 1 : 0;
  if (Buffer.isBuffer(val)) return val.toString('hex');
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  return String(val);
}

function rowSignature(spec, row, activeCols = spec.cols) {
  const arr = activeCols.map(c => normCompareVal(spec, c, row[c]));
  return crypto.createHash('sha256').update(JSON.stringify(arr)).digest('hex');
}

function uniqueKeyToken(cols, row) {
  const vals = cols.map(c => {
    const v = row[c];
    if (v === undefined || v === null || v === '') return null;
    if (c === 'email') return String(v).trim().toLowerCase();
    return String(v);
  });
  if (vals.some(v => v === null)) return null;
  return JSON.stringify(vals);
}

function readSourceRowsForSpec(sdb, spec) {
  if (!sqliteTableExists(sdb, spec.table)) return { exists: false, rows: [], activeCols: [] };
  const availCols = sqliteTableCols(sdb, spec.table);
  const selectCols = spec.cols.filter(c => availCols.has(c));
  const rawRows = sdb.prepare(`SELECT ${selectCols.map(c => `"${c}"`).join(', ')} FROM "${spec.table}"`).all();
  const normalizedRows = rawRows.map(raw => {
    const obj = {};
    for (const col of spec.cols) {
      let val = Object.hasOwn(raw, col)
        ? raw[col]
        : (spec.defaults && Object.hasOwn(spec.defaults, col) ? spec.defaults[col] : null);
      if (col === 'email' && typeof val === 'string') val = val.trim().toLowerCase();
      if (spec.table === 'users' && col === 'access' && val === 'member') val = 'employee';
      if (spec.datetimeCols?.has(col)) val = normalizeMysqlDatetime(val);
      obj[col] = val === undefined ? null : val;
    }
    return obj;
  });
  const ordered = spec.sortRows ? spec.sortRows(normalizedRows) : normalizedRows;
  return { exists: true, rows: ordered, activeCols: selectCols };
}

function extractMysqlRowsForSpec(mdb, spec) {
  if (!mysqlTableExists(mdb, spec.table)) return { exists: false, rows: [] };
  const avail = new Set(
    mdb.all('SELECT COLUMN_NAME AS name FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ?', spec.table)
      .map(r => r.name)
  );
  const cols = spec.cols.filter(c => avail.has(c));
  const rows = mdb.all(`SELECT ${cols.map(c => mysqlIdentifier(c)).join(', ')} FROM ${mysqlIdentifier(spec.table)}`);
  return { exists: true, rows, cols };
}

export function verifySqliteSourceIntegrity(sdb) {
  const ic = sdb.prepare('PRAGMA integrity_check').get();
  if (ic?.integrity_check !== 'ok') {
    throw new HttpError(400, `SQLite source failed integrity_check: ${ic?.integrity_check || 'corrupt'}`);
  }
  const fks = sdb.prepare('PRAGMA foreign_key_check').all();
  if (fks.length > 0) {
    throw new HttpError(400, `SQLite source failed foreign_key_check on table '${fks[0].table}'`);
  }
}

/**
 * Inspects source SQLite tables against target MySQL tables without modifying MySQL.
 * Detects:
 * - PK collisions with differing contents (`conflicts`)
 * - Unique-key collisions across differing PKs (`duplicates`, e.g. email/uuid/token_hash)
 * - In-source or cross-target orphaned foreign keys (`missingFks`)
 * - Legacy Dual-DB auth placeholder rows (`password_hash === '!auth-in-control-db'`) eligible for safe auth upgrade
 */
export function analyzeSqliteToMysqlMigration(source, mysqlDb, { upgradeStubAuth = true } = {}) {
  const { db: sdb, closeOnDone } = openReadOnlySqlite(source);
  try {
    verifySqliteSourceIntegrity(sdb);

    const conflicts = [];
    const duplicates = [];
    const missingFks = [];
    const tablePlan = [];
    const sourceData = new Map();

    // Known parent IDs across source & target so orphan references fail early in dry-run
    const targetUsers = extractMysqlRowsForSpec(mysqlDb, TABLE_SPECS.find(s => s.table === 'users'));
    const targetProjects = extractMysqlRowsForSpec(mysqlDb, TABLE_SPECS.find(s => s.table === 'projects'));
    const sourceUserIds = new Set();
    const targetUserIds = new Set(targetUsers.rows.map(u => Number(u.id)));
    const sourceProjectIds = new Set();
    const targetProjectIds = new Set(targetProjects.rows.map(p => Number(p.id)));

    for (const spec of TABLE_SPECS) {
      const src = readSourceRowsForSpec(sdb, spec);
      const tgt = spec.table === 'users'
        ? targetUsers
        : (spec.table === 'projects' ? targetProjects : extractMysqlRowsForSpec(mysqlDb, spec));
      sourceData.set(spec.table, src);

      if (spec.table === 'users') src.rows.forEach(r => sourceUserIds.add(Number(r.id)));
      if (spec.table === 'projects') src.rows.forEach(r => sourceProjectIds.add(Number(r.id)));

      const tgtByPk = new Map(tgt.rows.map(r => [pkKey(spec, r), r]));
      const tgtUniques = (spec.uniqueKeys || []).map(cols => {
        const m = new Map();
        for (const row of tgt.rows) {
          const tok = uniqueKeyToken(cols, row);
          if (tok) m.set(tok, pkKey(spec, row));
        }
        return { cols, map: m };
      });
      const seenSourceUniques = (spec.uniqueKeys || []).map(() => new Map());

      let identicalRows = 0;
      let toInsert = 0;
      let toUpgradeStubAuth = 0;
      let conflictingRows = 0;

      // Ignore auto-generated default seed row id=1 in storage_settings if empty target vs source id=1
      const compareCols = spec.cols;

      for (const row of src.rows) {
        const idKey = pkKey(spec, row);

        // Quick parent sanity check when migrating partial data
        if (spec.table === 'projects' && row.owner_id != null && !sourceUserIds.has(Number(row.owner_id)) && !targetUserIds.has(Number(row.owner_id))) {
          missingFks.push({ table: 'projects', pk: idKey, col: 'owner_id', missingRef: row.owner_id });
        }
        if (spec.table === 'tasks' && !sourceProjectIds.has(Number(row.project_id)) && !targetProjectIds.has(Number(row.project_id))) {
          missingFks.push({ table: 'tasks', pk: idKey, col: 'project_id', missingRef: row.project_id });
        }

        // Duplicate unique keys inside source or colliding with different PK in target MySQL
        for (let ui = 0; ui < (spec.uniqueKeys || []).length; ui++) {
          const uCols = spec.uniqueKeys[ui];
          const tok = uniqueKeyToken(uCols, row);
          if (!tok) continue;
          const prevSrcPk = seenSourceUniques[ui].get(tok);
          if (prevSrcPk !== undefined && prevSrcPk !== idKey) {
            duplicates.push({ table: spec.table, uniqueCols: uCols, value: tok, sourcePk1: prevSrcPk, sourcePk2: idKey, scope: 'source' });
          } else {
            seenSourceUniques[ui].set(tok, idKey);
          }
          const tgtOwnerPk = tgtUniques[ui].map.get(tok);
          if (tgtOwnerPk !== undefined && tgtOwnerPk !== idKey) {
            duplicates.push({ table: spec.table, uniqueCols: uCols, value: tok, sourcePk: idKey, targetPk: tgtOwnerPk, scope: 'target_collision' });
          }
        }

        const existing = tgtByPk.get(idKey);
        if (!existing) {
          toInsert++;
          continue;
        }

        // Never treat target singleton metadata (system_settings.id=1) as a data conflict when MySQL has live runtime/migration timestamps
        if (spec.table === 'system_settings') {
          identicalRows++;
          continue;
        }

        const isDualStubUser = spec.table === 'users'
          && existing.password_hash === '!auth-in-control-db'
          && row.password_hash && row.password_hash !== '!auth-in-control-db';

        if (isDualStubUser && upgradeStubAuth) {
          toUpgradeStubAuth++;
          continue;
        }

        // storage_settings / reminder_settings / integration_monitoring_settings / mcp_settings / nextcloud_control_settings seed rows id=1 in initialized MySQL can differ only on auto-seed updated_at timestamp
        const isSingletonTable = spec.table === 'storage_settings'
          || spec.table === 'reminder_settings'
          || spec.table === 'integration_monitoring_settings'
          || spec.table === 'mcp_settings'
          || spec.table === 'nextcloud_control_settings'
          || spec.table === 'diagnostic_settings'
          || spec.table === 'presence_settings'
          || spec.table === 'workspace_admin_defaults'
          || spec.table === 'mail_system_settings'
          || spec.table === 'company_shared_mailbox';
        const isSeedSingleton = isSingletonTable
          && Number(row.id) === 1 && tgt.rows.length === 1 && targetUsers.rows.length === 0;
        const compareCols = isSingletonTable
          ? spec.cols.filter(c => c !== 'updated_at')
          : spec.cols;
        const srcSig = rowSignature(spec, row, compareCols);
        const tgtSig = rowSignature(spec, existing, compareCols);
        if (srcSig === tgtSig || isSeedSingleton) {
          identicalRows++;
        } else {
          conflictingRows++;
          conflicts.push({
            table: spec.table,
            pk: idKey,
            reason: 'row_differs_in_target',
          });
        }
      }

      tablePlan.push({
        table: spec.table,
        sourceExists: src.exists,
        targetExists: tgt.exists,
        sourceRows: src.rows.length,
        targetRows: tgt.rows.length,
        toInsert,
        toUpgradeStubAuth,
        identicalRows,
        conflictingRows,
      });
    }

    const sqlVerRow = sdb.prepare('PRAGMA user_version').get();
    return {
      sourceSqliteVersion: Number(sqlVerRow?.user_version || 0),
      sourceData,
      tablePlan,
      conflicts,
      duplicates,
      missingFks,
      hasConflicts: conflicts.length > 0,
      hasDuplicates: duplicates.length > 0,
      hasMissingFks: missingFks.length > 0,
    };
  } finally {
    if (closeOnDone) sdb.close();
  }
}

/**
 * Idempotent, transactional SQLite-to-MySQL migration engine with dry-run, duplicate/conflict detection,
 * SHA-256 readback verification, and legacy Dual-DB stub auth upgrade support.
 */
export function migrateSqliteToMysql(
  source,
  mysqlDb,
  cfg = null,
  { dryRun = false, conflictMode = 'fail', upgradeStubAuth = true } = {}
) {
  if (!['fail', 'skip', 'overwrite'].includes(conflictMode)) {
    throw new HttpError(400, `Unsupported conflictMode: ${conflictMode}`);
  }

  const analysis = analyzeSqliteToMysqlMigration(source, mysqlDb, { upgradeStubAuth });

  if (dryRun) {
    return {
      ok: !analysis.hasConflicts && !analysis.hasDuplicates && !analysis.hasMissingFks,
      dryRun: true,
      conflictMode,
      sourceSqliteVersion: analysis.sourceSqliteVersion,
      hasConflicts: analysis.hasConflicts,
      hasDuplicates: analysis.hasDuplicates,
      hasMissingFks: analysis.hasMissingFks,
      conflicts: analysis.conflicts,
      duplicates: analysis.duplicates,
      missingFks: analysis.missingFks,
      tablePlan: analysis.tablePlan,
    };
  }

  if (analysis.hasMissingFks) {
    const f = analysis.missingFks[0];
    throw new HttpError(409, `Нарушение внешнего ключа в исходных данных (${f.table}.${f.col}=${f.missingRef})`);
  }
  if (analysis.hasDuplicates) {
    const d = analysis.duplicates[0];
    throw new HttpError(
      409,
      `Обнаружен дубликат уникального ключа в таблице ${d.table} (${d.uniqueCols.join(', ')})`,
      'MIGRATION_DUPLICATE_CONFLICT'
    );
  }
  if (analysis.hasConflicts && conflictMode === 'fail') {
    const c = analysis.conflicts[0];
    throw new HttpError(
      409,
      `Конфликт существующих записей в MySQL (${c.table} PK=${c.pk}). Используйте --dry-run для проверки или conflictMode=skip|overwrite.`,
      'MIGRATION_CONFLICT'
    );
  }

  // Initialize MySQL schema OUTSIDE transaction because MySQL DDL causes implicit commit
  const initRes = initializeMysqlSchema(mysqlDb, mysqlDb.raw?.config?.database || '');
  const summary = Object.create(null);
  const autoIncTables = [];

  const conflictPksByTable = new Map();
  for (const c of analysis.conflicts) {
    if (!conflictPksByTable.has(c.table)) conflictPksByTable.set(c.table, new Set());
    conflictPksByTable.get(c.table).add(c.pk);
  }

  const migTarget = String(mysqlDb.raw?.config?.database || mysqlDb.get('SELECT DATABASE() AS d')?.d || 'default').toLowerCase();
  const migLockName = `stpm_mig_${crypto.createHash('sha256').update(migTarget).digest('hex').slice(0, 24)}`;
  const lockRow = mysqlDb.get('SELECT GET_LOCK(?, 30) AS acquired', migLockName);
  if (lockRow && Number(lockRow.acquired) !== 1) {
    throw new HttpError(409, 'Миграция уже выполняется в другом процессе');
  }

  try {
    mysqlDb.tx(() => {
      for (const spec of TABLE_SPECS) {
        const src = analysis.sourceData.get(spec.table);
        const plan = analysis.tablePlan.find(p => p.table === spec.table);
        if (!src || !src.exists) {
          summary[spec.table] = { sourceRows: 0, inserted: 0, upgradedAuth: 0, skipped: 0, targetRows: plan?.targetRows || 0, verified: true };
          continue;
        }

        const qCols = spec.cols.map(c => mysqlIdentifier(c)).join(', ');
        const ph = spec.cols.map(() => '?').join(', ');
        const nonPkCols = spec.cols.filter(c => !spec.pk.includes(c));
        const overwriteClause = nonPkCols.length
          ? 'ON DUPLICATE KEY UPDATE ' + nonPkCols.map(c => `${mysqlIdentifier(c)} = VALUES(${mysqlIdentifier(c)})`).join(', ')
          : `ON DUPLICATE KEY UPDATE ${mysqlIdentifier(spec.pk[0])} = VALUES(${mysqlIdentifier(spec.pk[0])})`;

        const conflictSet = conflictPksByTable.get(spec.table) || new Set();
        const existingTarget = extractMysqlRowsForSpec(mysqlDb, spec);
        const existingMap = new Map(existingTarget.rows.map(r => [pkKey(spec, r), r]));

        let inserted = 0;
        let updated = 0;
        let upgradedAuth = 0;
        let skipped = 0;
        const expectedDigests = new Map();

        for (const row of src.rows) {
          const k = pkKey(spec, row);
          const existing = existingMap.get(k);
          const isStubUpgrade = spec.table === 'users'
            && existing?.password_hash === '!auth-in-control-db'
            && row.password_hash && row.password_hash !== '!auth-in-control-db'
            && upgradeStubAuth;

          if (existing && spec.table === 'system_settings') {
            skipped++;
            continue;
          }
          if (existing && !isStubUpgrade) {
            if (!conflictSet.has(k) || conflictMode === 'skip') {
              skipped++;
              continue;
            }
          }

          const vals = spec.cols.map(c => (row[c] === undefined ? null : row[c]));
          if (!existing) {
            mysqlDb.run(`INSERT INTO ${mysqlIdentifier(spec.table)} (${qCols}) VALUES (${ph})`, ...vals);
            inserted++;
            expectedDigests.set(k, rowSignature(spec, row));
          } else if (isStubUpgrade || conflictMode === 'overwrite') {
            mysqlDb.run(`INSERT INTO ${mysqlIdentifier(spec.table)} (${qCols}) VALUES (${ph}) ${overwriteClause}`, ...vals);
            updated++;
            if (isStubUpgrade) upgradedAuth++;
            expectedDigests.set(k, rowSignature(spec, row));
          }
        }

        // Transactional readback integrity verification
        if (expectedDigests.size > 0) {
          const readback = extractMysqlRowsForSpec(mysqlDb, spec);
          const rbMap = new Map(readback.rows.map(r => [pkKey(spec, r), r]));
          for (const [k, expDigest] of expectedDigests.entries()) {
            const actualRow = rbMap.get(k);
            if (!actualRow || rowSignature(spec, actualRow) !== expDigest) {
              throw new HttpError(500, `Нарушение целостности при проверке миграции ${spec.table} (PK=${k})`);
            }
          }
        }

        if (spec.autoInc) autoIncTables.push(spec.table);
        const totalTarget = Number(mysqlDb.get(`SELECT COUNT(*) AS n FROM ${mysqlIdentifier(spec.table)}`)?.n || 0);
        summary[spec.table] = {
          sourceRows: src.rows.length,
          inserted,
          updated,
          upgradedAuth,
          skipped,
          targetRows: totalTarget,
          verified: true,
        };
      }

      const nowSql = utcNowSql();
      const migSummaryJson = JSON.stringify(summary);
      mysqlDb.run(
        `INSERT INTO system_settings (id, db_mode, mysql_initialized_at, mysql_schema_version, mysql_server_version, last_migrated_at, last_migration_summary, updated_at)
         VALUES (1, 'mysql_only', ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           db_mode = 'mysql_only',
           mysql_initialized_at = COALESCE(mysql_initialized_at, VALUES(mysql_initialized_at)),
           mysql_schema_version = VALUES(mysql_schema_version),
           mysql_server_version = VALUES(mysql_server_version),
           last_migrated_at = VALUES(last_migrated_at),
           last_migration_summary = VALUES(last_migration_summary),
           updated_at = VALUES(updated_at)`,
        nowSql, initRes.schemaVersion, initRes.serverVersion || '', nowSql, migSummaryJson, nowSql
      );
    });

    for (const tbl of autoIncTables) {
      const maxId = Number(mysqlDb.get(`SELECT COALESCE(MAX(id), 0) AS m FROM ${mysqlIdentifier(tbl)}`)?.m || 0);
      mysqlDb.raw.query(`ALTER TABLE ${mysqlIdentifier(tbl)} AUTO_INCREMENT = ${maxId + 1}`);
    }

    const fkErrors = mysqlDb.raw.foreignKeyErrors();
    if (fkErrors.length > 0) {
      throw new HttpError(400, `Нарушение внешних ключей MySQL после миграции: ${fkErrors.map(e => e.table).join(', ')}`);
    }

    const totals = Object.values(summary).reduce(
      (acc, s) => ({
        inserted: acc.inserted + (s.inserted || 0),
        updated: acc.updated + (s.updated || 0),
        skipped: acc.skipped + (s.skipped || 0),
        verifiedTables: acc.verifiedTables + (s.verified ? 1 : 0),
      }),
      { inserted: 0, updated: 0, skipped: 0, verifiedTables: 0 }
    );

    return {
      ok: true,
      dryRun: false,
      conflictMode,
      schemaVersion: initRes.schemaVersion,
      serverVersion: initRes.serverVersion,
      totalInserted: totals.inserted,
      totalUpdated: totals.updated,
      totalSkipped: totals.skipped,
      verifiedTables: totals.verifiedTables,
      summary,
      tablePlan: analysis.tablePlan,
    };
  } finally {
    try { mysqlDb.get('SELECT RELEASE_LOCK(?) AS r', migLockName); } catch { /* ignore */ }
  }
}

/**
 * Restores a verified SQLite (`smarttech.db`) recovery snapshot back into live MySQL/MariaDB transactionally.
 * Checks newer-employee protection before modifying anything and verifies row counts & SHA-256 checksums
 * inside the restore transaction before committing.
 */
export function restoreSqliteSnapshotIntoMysql(
  sourceSqlite,
  mysqlDb,
  { preserveNewerEmployees = true, forceOverwrite = false } = {}
) {
  const { db: sdb, closeOnDone } = openReadOnlySqlite(sourceSqlite);
  try {
    verifySqliteSourceIntegrity(sdb);

    const hasUsersMysql = mysqlTableExists(mysqlDb, 'users');
    if (hasUsersMysql && preserveNewerEmployees && !forceOverwrite) {
      const liveStats = mysqlDb.get('SELECT COUNT(*) AS cnt, MAX(id) AS maxId, MAX(created_at) AS maxCreated FROM users');
      const bkStats = sqliteTableExists(sdb, 'users')
        ? sdb.prepare('SELECT COUNT(*) AS cnt, MAX(id) AS maxId, MAX(created_at) AS maxCreated FROM users').get()
        : { cnt: 0, maxId: 0, maxCreated: null };
      const liveMaxC = normalizeMysqlDatetime(liveStats?.maxCreated);
      const bkMaxC = normalizeMysqlDatetime(bkStats?.maxCreated);
      if (
        Number(liveStats?.cnt || 0) > Number(bkStats?.cnt || 0)
        || Number(liveStats?.maxId || 0) > Number(bkStats?.maxId || 0)
        || (liveMaxC && (!bkMaxC || liveMaxC > bkMaxC))
      ) {
        throw new HttpError(
          409,
          'В текущей базе MySQL обнаружены более новые сотрудники/записи, чем в резервной копии. Включите forceOverwrite только при осознанном откате.',
          'NEWER_DATA_GUARD'
        );
      }
    }

    const initRes = initializeMysqlSchema(mysqlDb, mysqlDb.raw?.config?.database || '');
    const tableSnapshots = [];
    for (const spec of TABLE_SPECS) {
      const src = readSourceRowsForSpec(sdb, spec);
      const expectedDigest = crypto.createHash('sha256')
        .update(JSON.stringify(src.rows.map(r => rowSignature(spec, r))))
        .digest('hex');
      tableSnapshots.push({ spec, rows: src.rows, expectedDigest });
    }

    const rstTarget = String(mysqlDb.raw?.config?.database || mysqlDb.get('SELECT DATABASE() AS d')?.d || 'default').toLowerCase();
    const rstLockName = `stpm_rst_${crypto.createHash('sha256').update(rstTarget).digest('hex').slice(0, 24)}`;
    const lockRow = mysqlDb.get('SELECT GET_LOCK(?, 30) AS acquired', rstLockName);
    if (lockRow && Number(lockRow.acquired) !== 1) {
      throw new HttpError(409, 'Восстановление уже выполняется другим процессом');
    }

    try {
      const restoredCounts = Object.create(null);

      mysqlDb.tx(() => {
        // Delete child-to-parent in strict topological reverse order (FK checks remain ON)
        for (const spec of [...TABLE_SPECS].reverse()) {
          if (spec.table === 'folders') {
            mysqlDb.run('UPDATE folders SET parent_id = NULL');
          }
          mysqlDb.run(`DELETE FROM ${mysqlIdentifier(spec.table)}`);
        }

        // Re-insert parent-to-child preserving exact IDs, secrets, timestamps, and FKs
        for (const { spec, rows, expectedDigest } of tableSnapshots) {
          if (rows.length > 0) {
            const qCols = spec.cols.map(c => mysqlIdentifier(c)).join(', ');
            const ph = spec.cols.map(() => '?').join(', ');
            const sql = `INSERT INTO ${mysqlIdentifier(spec.table)} (${qCols}) VALUES (${ph})`;
            for (const row of rows) {
              mysqlDb.run(sql, ...spec.cols.map(c => (row[c] === undefined ? null : row[c])));
            }
          }

          // Deterministic readback verification inside the same transaction
          const orderBy = spec.pk.map(c => mysqlIdentifier(c)).join(', ');
          const actualRows = mysqlDb.all(`SELECT ${spec.cols.map(c => mysqlIdentifier(c)).join(', ')} FROM ${mysqlIdentifier(spec.table)} ORDER BY ${orderBy}`);
          const orderedActual = spec.sortRows ? spec.sortRows(actualRows) : actualRows;
          if (orderedActual.length !== rows.length) {
            throw new HttpError(500, `Ошибка проверки восстановления таблицы ${spec.table}: ожидалось ${rows.length}, получено ${orderedActual.length}`);
          }
          const actualDigest = crypto.createHash('sha256')
            .update(JSON.stringify(orderedActual.map(r => rowSignature(spec, r))))
            .digest('hex');
          // For self-referential folder sort, compare unordered set of signatures cleanly
          if (spec.table === 'folders') {
            const expSigs = new Set(rows.map(r => rowSignature(spec, r)));
            for (const r of orderedActual) {
              if (!expSigs.has(rowSignature(spec, r))) {
                throw new HttpError(500, `Расхождение данных в восстановленной таблице folders`);
              }
            }
          } else if (actualDigest !== expectedDigest) {
            // Sort both arrays of signatures by PK in case SQLite read order differed slightly from MySQL ORDER BY
            const expByPk = new Map(rows.map(r => [pkKey(spec, r), rowSignature(spec, r)]));
            for (const r of orderedActual) {
              if (expByPk.get(pkKey(spec, r)) !== rowSignature(spec, r)) {
                throw new HttpError(500, `Контрольная сумма восстановленной таблицы ${spec.table} не совпала (PK=${pkKey(spec, r)})`);
              }
            }
          }
          restoredCounts[spec.table] = orderedActual.length;
        }
      });

      for (const spec of TABLE_SPECS) {
        if (spec.autoInc) {
          const maxId = Number(mysqlDb.get(`SELECT COALESCE(MAX(id), 0) AS m FROM ${mysqlIdentifier(spec.table)}`)?.m || 0);
          mysqlDb.raw.query(`ALTER TABLE ${mysqlIdentifier(spec.table)} AUTO_INCREMENT = ${maxId + 1}`);
        }
      }

      const fkErrors = mysqlDb.raw.foreignKeyErrors();
      if (fkErrors.length > 0) {
        throw new HttpError(500, `Нарушение внешних ключей MySQL после восстановления: ${fkErrors.map(e => e.table).join(', ')}`);
      }

      return {
        ok: true,
        schemaVersion: initRes.schemaVersion,
        serverVersion: initRes.serverVersion,
        counts: restoredCounts,
        usersCount: restoredCounts.users || 0,
      };
    } finally {
      try { mysqlDb.get('SELECT RELEASE_LOCK(?) AS r', rstLockName); } catch { /* ignore */ }
    }
  } finally {
    if (closeOnDone) sdb.close();
  }
}
