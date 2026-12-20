import {
  collectSystemHealth,
  DIAG_STATUS,
  diagnoseAllEmployeesLocal,
  diagnoseIntegrationsLocal,
  getDiagnosticRunDetail,
  getDiagnosticSettings,
  listDiagnosticHistory,
  listUpdateDiagnosticBaselines,
  runDiagnosticSuite,
  runSafeRecovery,
  saveDiagnosticSettings,
} from './diagnostics.mjs';
import { RAW_RESPONSE } from '../core/http.mjs';
import { getNextcloudControlSettings, saveNextcloudControlSettings } from '../integrations/nextcloud-control.mjs';
import { HttpError, rejectUnknownFields, str } from '../core/validation.mjs';

const SAFE_UUID_RE = /^[0-9a-f-]{16,64}$/i;

export function registerDiagnosticsRoutes(route, { db, cfg, audit }) {
  // 1. System Health & Overview (ZERO outbound Nextcloud requests!)
  route('GET', '/api/admin/diagnostics/overview', { roles: ['super_admin'] }, () => {
    const settings = getDiagnosticSettings(db);
    const systemHealth = collectSystemHealth(db, cfg, { settings });
    const empDiag = diagnoseAllEmployeesLocal(db, cfg);
    const intDiag = diagnoseIntegrationsLocal(db, cfg, { employeeDiag: empDiag });
    const history = listDiagnosticHistory(db, { limit: 5 });
    const latestUpdate = listUpdateDiagnosticBaselines(db, { limit: 1 })[0] || null;
    const ncControl = getNextcloudControlSettings(db);

    const statuses = [systemHealth.status, empDiag.status, intDiag.status];
    let overallStatus = DIAG_STATUS.HEALTHY;
    if (statuses.includes(DIAG_STATUS.CRITICAL)) overallStatus = DIAG_STATUS.CRITICAL;
    else if (statuses.includes(DIAG_STATUS.MANUAL_INTERVENTION_REQUIRED)) overallStatus = DIAG_STATUS.MANUAL_INTERVENTION_REQUIRED;
    else if (statuses.includes(DIAG_STATUS.EXTERNAL_UNAVAILABLE)) overallStatus = DIAG_STATUS.EXTERNAL_UNAVAILABLE;
    else if (statuses.includes(DIAG_STATUS.WARNING)) overallStatus = DIAG_STATUS.WARNING;

    return {
      overallStatus,
      systemHealth,
      employeeSummary: empDiag.summary,
      integrationStatus: intDiag.status,
      settings,
      nextcloudEmergency: {
        pauseBackground: Boolean(ncControl.pauseBackground),
        suspendAll: Boolean(ncControl.suspendAll),
        operatingMode: ncControl.operatingMode,
      },
      latestUpdate,
      recentRuns: history.items,
    };
  });

  // 2. Employee Account Diagnostics (Stage A local checks — ZERO outbound requests!)
  route('GET', '/api/admin/diagnostics/employees', { roles: ['super_admin'] }, ({ url, query }) => {
    const q = k => String(url?.searchParams?.get(k) ?? query?.[k] ?? '').trim();
    const search = q('search').toLowerCase();
    const severity = q('severity').toLowerCase();
    const problemOnly = ['1', 'true', 'yes'].includes(q('problemOnly').toLowerCase());
    const data = diagnoseAllEmployeesLocal(db, cfg);
    let items = data.employees.map(e => {
      const { integrityFingerprints: _fp, ...pub } = e;
      return pub;
    });
    if (search) {
      items = items.filter(e =>
        String(e.name || '').toLowerCase().includes(search)
        || String(e.email || '').toLowerCase().includes(search)
        || String(e.department || '').toLowerCase().includes(search)
      );
    }
    if (severity) {
      items = items.filter(e => e.status === severity);
    }
    if (problemOnly) {
      items = items.filter(e => e.problems.length > 0);
    }
    return { status: data.status, summary: data.summary, employees: items };
  });

  // 3. Integration Diagnostics (local telemetry + encryption integrity — ZERO outbound requests!)
  route('GET', '/api/admin/diagnostics/integrations', { roles: ['super_admin'] }, () => {
    const empDiag = diagnoseAllEmployeesLocal(db, cfg);
    const data = diagnoseIntegrationsLocal(db, cfg, { employeeDiag: empDiag });
    return { status: data.status, components: data.components };
  });

  // 4. Update Diagnostics (pre/post comparison, rollback availability)
  route('GET', '/api/admin/diagnostics/updates', { roles: ['super_admin'] }, ({ url, query }) => {
    const rawLimit = url?.searchParams?.get('limit') ?? query?.limit;
    const limit = Math.max(1, Math.min(50, Number(rawLimit) || 15));
    const items = listUpdateDiagnosticBaselines(db, { limit });
    return { latest: items[0] || null, items };
  });

  // 5. Diagnostic History (filterable by date, employee, component, severity, version)
  route('GET', '/api/admin/diagnostics/history', { roles: ['super_admin'] }, ({ url, query }) => {
    const q = k => String(url?.searchParams?.get(k) ?? query?.[k] ?? '').trim();
    return listDiagnosticHistory(db, {
      from: q('from'),
      to: q('to'),
      employeeId: q('employeeId'),
      component: q('component'),
      severity: q('severity'),
      version: q('version'),
      limit: q('limit') || 50,
    });
  });

  // 6. Detailed Run & Sanitized Downloadable Report
  route('GET', '/api/admin/diagnostics/runs/:uuid', { roles: ['super_admin'] }, ({ params }) => {
    const uuid = String(params.uuid || '').trim();
    if (!SAFE_UUID_RE.test(uuid)) throw new HttpError(400, 'Некорректный идентификатор отчёта');
    const run = getDiagnosticRunDetail(db, uuid);
    if (!run) throw new HttpError(404, 'Отчёт диагностики не найден');
    return run;
  });

  route('GET', '/api/admin/diagnostics/runs/:uuid/export', { roles: ['super_admin'] }, ({ res, params }) => {
    const uuid = String(params.uuid || '').trim();
    if (!SAFE_UUID_RE.test(uuid)) throw new HttpError(400, 'Некорректный идентификатор отчёта');
    const run = getDiagnosticRunDetail(db, uuid);
    if (!run) throw new HttpError(404, 'Отчёт диагностики не найден');
    const payload = Buffer.from(JSON.stringify(run, null, 2), 'utf8');
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="smarttech-diagnostics-${uuid.slice(0, 12)}.json"`,
      'Content-Length': payload.length,
      'Cache-Control': 'no-store',
    });
    res.end(payload);
    return RAW_RESPONSE;
  });

  // 7. Automation & Resource Protection Controls
  route('GET', '/api/admin/diagnostics/settings', { roles: ['super_admin'] }, () => {
    return { settings: getDiagnosticSettings(db) };
  });

  route('PUT', '/api/admin/diagnostics/settings', { roles: ['super_admin'], maxBodyBytes: 16 * 1024 }, ({ user, body, ip, userAgent }) => {
    const allowed = [
      'preUpdateEnabled', 'postUpdateEnabled', 'scheduledLocalEnabled',
      'employeeIntegrityEnabled', 'externalVerificationEnabled', 'autoRecoveryEnabled',
      'backgroundMonitoringEnabled', 'criticalNotificationsEnabled',
      'pauseBackgroundDiagnostics', 'emergencyIntegrationSuspension',
      'diagnosticIntervalSeconds', 'maxConcurrentJobs', 'maxRetryAttempts',
      'externalRequestBudget', 'historyRetentionDays',
      'cpuPressureThresholdPct', 'memoryPressureThresholdPct',
      'dbLatencyThresholdMs', 'appLatencyThresholdMs',
      'minFreeDiskMb', 'maxQueueSize',
    ];
    rejectUnknownFields(body || {}, allowed);
    const saved = saveDiagnosticSettings(db, body || {}, user.id);
    audit(user, 'diagnostics.settings_updated', 'system', 'diagnostics', 'success', ip, userAgent, {
      preUpdateEnabled: saved.preUpdateEnabled,
      postUpdateEnabled: saved.postUpdateEnabled,
      externalVerificationEnabled: saved.externalVerificationEnabled,
      autoRecoveryEnabled: saved.autoRecoveryEnabled,
      pauseBackgroundDiagnostics: saved.pauseBackgroundDiagnostics,
      emergencyIntegrationSuspension: saved.emergencyIntegrationSuspension,
    });
    return { ok: true, settings: saved };
  });

  // 8. Operational Actions: Run Full / Local / Employee / Integration Diagnostics
  route('POST', '/api/admin/diagnostics/run', { roles: ['super_admin'], maxBodyBytes: 8 * 1024 }, async ({ user, body, ip, userAgent }) => {
    rejectUnknownFields(body || {}, ['mode', 'employeeId', 'component', 'allowExternal', 'autoRecover']);
    const mode = str(body?.mode || 'local', 'mode', { max: 24 });
    if (!['local', 'full', 'employee', 'integration'].includes(mode)) {
      throw new HttpError(400, 'Недопустимый режим диагностики');
    }
    const employeeId = body?.employeeId ? Number(body.employeeId) : null;
    if (mode === 'employee' && (!Number.isInteger(employeeId) || employeeId <= 0)) {
      throw new HttpError(400, 'Укажите корректного сотрудника');
    }
    const component = str(body?.component || '', 'component', { required: false, max: 48 });
    const allowExternal = Boolean(body?.allowExternal);
    const autoRecover = Boolean(body?.autoRecover);

    const run = await runDiagnosticSuite(db, cfg, {
      mode,
      triggerSource: 'manual',
      employeeId,
      component,
      allowExternal,
      autoRecover,
      actorUserId: user.id,
    });
    audit(user, 'diagnostics.run', 'system', run.runUuid || mode, run.overallStatus === DIAG_STATUS.CRITICAL ? 'failure' : 'success', ip, userAgent, {
      mode,
      employeeId,
      component,
      allowExternal,
      overallStatus: run.overallStatus,
      outboundRequestsCount: run.outboundRequestsCount || 0,
    });
    return { ok: true, run };
  });

  // 9. Pause / Emergency Controls Shortcut
  route('POST', '/api/admin/diagnostics/pause', { roles: ['super_admin'], maxBodyBytes: 4 * 1024 }, ({ user, body, ip, userAgent }) => {
    rejectUnknownFields(body || {}, ['pauseBackgroundDiagnostics', 'pauseNextcloudBackground', 'emergencyIntegrationSuspension', 'reason']);
    const patch = {};
    if (body?.pauseBackgroundDiagnostics !== undefined) {
      patch.pauseBackgroundDiagnostics = Boolean(body.pauseBackgroundDiagnostics);
    }
    if (body?.emergencyIntegrationSuspension !== undefined) {
      patch.emergencyIntegrationSuspension = Boolean(body.emergencyIntegrationSuspension);
    }
    const settings = Object.keys(patch).length ? saveDiagnosticSettings(db, patch, user.id) : getDiagnosticSettings(db);
    let ncControl = getNextcloudControlSettings(db);
    if (body?.pauseNextcloudBackground !== undefined || body?.emergencyIntegrationSuspension !== undefined) {
      const savedNc = saveNextcloudControlSettings(db, user, {
        ...(body?.pauseNextcloudBackground !== undefined ? { pauseBackground: Boolean(body.pauseNextcloudBackground) } : {}),
        ...(body?.emergencyIntegrationSuspension !== undefined ? { suspendAll: Boolean(body.emergencyIntegrationSuspension) } : {}),
        emergencyReason: str(body?.reason || '', 'reason', { required: false, max: 200 }),
      });
      ncControl = savedNc?.settings || getNextcloudControlSettings(db, { fresh: true });
    }
    audit(user, 'diagnostics.pause_updated', 'system', 'diagnostics', 'success', ip, userAgent, {
      pauseBackgroundDiagnostics: settings.pauseBackgroundDiagnostics,
      pauseNextcloudBackground: Boolean(ncControl.pauseBackground),
      emergencyIntegrationSuspension: Boolean(ncControl.suspendAll),
    });
    return {
      ok: true,
      settings,
      nextcloudEmergency: {
        pauseBackground: Boolean(ncControl.pauseBackground),
        suspendAll: Boolean(ncControl.suspendAll),
      },
    };
  });

  // 10. Manual Safe Recovery Trigger
  route('POST', '/api/admin/diagnostics/recover', { roles: ['super_admin'], maxBodyBytes: 4 * 1024 }, ({ user, body, ip, userAgent }) => {
    rejectUnknownFields(body || {}, []);
    const actions = runSafeRecovery(db, cfg, { actorUserId: user.id });
    audit(user, 'diagnostics.manual_recovery', 'system', 'diagnostics', 'success', ip, userAgent, {
      actionsCount: actions.length,
    });
    return { ok: true, actions };
  });
}
