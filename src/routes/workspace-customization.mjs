import { hasPermission, isMissingSchemaError, isSuperAdmin } from '../auth/rbac.mjs';
import { utcNowSql } from '../db/db.mjs';
import { HttpError, rejectUnknownFields } from '../core/validation.mjs';
import {
  BUILTIN_BACKGROUNDS,
  GRADIENT_PRESETS,
  LOCKED_NAV_SECTIONS,
  NAV_SECTION_IDS,
  ONBOARDING_STEP_IDS,
  SOLID_COLOR_PRESETS,
  TEMPLATE_IDS,
  WIDGET_IDS,
  WORKSPACE_TEMPLATES,
  normalizePreferences,
  normalizeWorkspaceConfig,
  recommendTemplateForRole,
  validateWorkspaceConfigPatch,
} from './settings-routes.mjs';

const ONBOARDING_STATUSES = ['not_started', 'in_progress', 'completed', 'skipped'];
const DEFAULT_ROLE_TEMPLATES = Object.freeze({
  employee: 'employee',
  manager: 'project_management',
  hr: 'standard',
  admin: 'management',
  super_admin: 'management',
});
const DEFAULT_MANDATORY_STEPS = Object.freeze(['welcome']);

function safeJson(raw, fallback) {
  try {
    const v = JSON.parse(String(raw || ''));
    return v === null || v === undefined ? fallback : v;
  } catch {
    return fallback;
  }
}

export function normalizeAdminDefaults(row) {
  const roleTemplatesRaw = safeJson(row?.role_templates_json, {});
  const roleTemplates = { ...DEFAULT_ROLE_TEMPLATES };
  for (const [role, tpl] of Object.entries(roleTemplatesRaw || {})) {
    if (role in roleTemplates && TEMPLATE_IDS.includes(tpl) && tpl !== 'custom') roleTemplates[role] = tpl;
  }
  const defSectionsRaw = safeJson(row?.default_visible_sections_json, []);
  const defaultVisibleSections = Array.isArray(defSectionsRaw) && defSectionsRaw.length
    ? [...new Set(defSectionsRaw.filter(s => NAV_SECTION_IDS.includes(s)))]
    : [...NAV_SECTION_IDS];
  const bgRaw = safeJson(row?.enabled_backgrounds_json, []);
  const enabledBackgrounds = Array.isArray(bgRaw) && bgRaw.length
    ? [...new Set(['default', ...bgRaw.filter(b => BUILTIN_BACKGROUNDS.includes(b))])]
    : [...BUILTIN_BACKGROUNDS];
  const stepsRaw = safeJson(row?.onboarding_steps_json, []);
  const enabledSteps = Array.isArray(stepsRaw) && stepsRaw.length
    ? [...new Set(stepsRaw.filter(s => ONBOARDING_STEP_IDS.includes(s)))]
    : [...ONBOARDING_STEP_IDS];
  if (!enabledSteps.includes('welcome')) enabledSteps.unshift('welcome');
  if (!enabledSteps.includes('complete')) enabledSteps.push('complete');
  const mandRaw = safeJson(row?.mandatory_steps_json, DEFAULT_MANDATORY_STEPS);
  const mandatorySteps = Array.isArray(mandRaw)
    ? [...new Set(mandRaw.filter(s => ONBOARDING_STEP_IDS.includes(s) && enabledSteps.includes(s)))]
    : [...DEFAULT_MANDATORY_STEPS];
  return {
    onboardingEnabled: row ? Boolean(Number(row.onboarding_enabled)) : true,
    roleTemplates,
    defaultVisibleSections,
    enabledBackgrounds,
    enabledSteps,
    mandatorySteps,
    featureHintsVersion: Number(row?.feature_hints_version || 1),
    updatedAt: row?.updated_at || null,
  };
}

export function normalizeOnboardingState(row, role, adminDefaults) {
  const recommended = recommendTemplateForRole(role, adminDefaults?.roleTemplates);
  if (!row) {
    return {
      status: 'not_started',
      currentStep: 1,
      completedSteps: [],
      skippedSteps: [],
      seenTours: [],
      seenFeatures: [],
      recommendedTemplate: recommended,
      startedAt: null,
      completedAt: null,
      updatedAt: null,
    };
  }
  const status = ONBOARDING_STATUSES.includes(row.status) ? row.status : 'not_started';
  const step = Math.max(1, Math.min(7, Number(row.current_step || 1)));
  return {
    status,
    currentStep: step,
    completedSteps: Array.isArray(safeJson(row.completed_steps_json, [])) ? safeJson(row.completed_steps_json, []).filter(s => ONBOARDING_STEP_IDS.includes(s)) : [],
    skippedSteps: Array.isArray(safeJson(row.skipped_steps_json, [])) ? safeJson(row.skipped_steps_json, []).filter(s => ONBOARDING_STEP_IDS.includes(s)) : [],
    seenTours: Array.isArray(safeJson(row.seen_tours_json, [])) ? safeJson(row.seen_tours_json, []).filter(s => typeof s === 'string').slice(0, 60) : [],
    seenFeatures: Array.isArray(safeJson(row.seen_features_json, [])) ? safeJson(row.seen_features_json, []).filter(s => typeof s === 'string').slice(0, 60) : [],
    recommendedTemplate: TEMPLATE_IDS.includes(row.recommended_template) ? row.recommended_template : recommended,
    startedAt: row.started_at || null,
    completedAt: row.completed_at || null,
    updatedAt: row.updated_at || null,
  };
}

function buildRoleTemplateDefaults(role, adminDefaults) {
  const tplId = recommendTemplateForRole(role, adminDefaults.roleTemplates);
  const tpl = WORKSPACE_TEMPLATES[tplId] || WORKSPACE_TEMPLATES.standard;
  const adminHidden = NAV_SECTION_IDS.filter(s => !adminDefaults.defaultVisibleSections.includes(s) && !LOCKED_NAV_SECTIONS.includes(s));
  const hidden = [...new Set([...(tpl.navHidden || []), ...adminHidden])];
  return {
    preferences: {
      startView: tpl.startView || 'dashboard',
      density: tpl.density || 'comfortable',
    },
    workspaceConfig: {
      schemaVersion: 2,
      fontSize: 'normal',
      sidebarMode: tpl.sidebarMode || 'expanded',
      template: tplId,
      background: { type: 'default', value: 'default', brightness: 100, blur: 0, opacity: 100, version: 0 },
      navigation: {
        order: [...(tpl.navOrder || NAV_SECTION_IDS)],
        hidden,
        pinned: (tpl.navPinned || ['dashboard', 'mine']).filter(x => !hidden.includes(x)),
        favorites: [],
        collapsedGroups: [],
      },
      dashboardLayout: {
        widgets: (tpl.widgets || []).map(w => ({ ...w })),
      },
      shortcuts: [],
    },
  };
}

export function registerWorkspaceCustomizationRoutes(route, { db, workDb, settings }) {
  function readAdminDefaults() {
    try {
      const row = workDb.get('SELECT * FROM workspace_admin_defaults WHERE id = 1');
      return normalizeAdminDefaults(row);
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
      return normalizeAdminDefaults(null);
    }
  }

  function readOnboardingRow(userId) {
    try {
      return workDb.get('SELECT * FROM user_onboarding_state WHERE user_id = ?', userId);
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
      return null;
    }
  }

  function upsertOnboardingState(userId, nextState) {
    const nowSql = utcNowSql();
    workDb.tx(() => {
      const cur = readOnboardingRow(userId);
      const args = [
        nextState.status,
        nextState.currentStep,
        JSON.stringify(nextState.completedSteps),
        JSON.stringify(nextState.skippedSteps),
        JSON.stringify(nextState.seenTours),
        JSON.stringify(nextState.seenFeatures),
        nextState.recommendedTemplate,
        nextState.startedAt,
        nextState.completedAt,
        nowSql,
        userId,
      ];
      if (cur) {
        workDb.run(
          `UPDATE user_onboarding_state
           SET status = ?, current_step = ?, completed_steps_json = ?, skipped_steps_json = ?,
               seen_tours_json = ?, seen_features_json = ?, recommended_template = ?,
               started_at = ?, completed_at = ?, updated_at = ?
           WHERE user_id = ?`,
          ...args
        );
      } else {
        workDb.run(
          `INSERT INTO user_onboarding_state (
             status, current_step, completed_steps_json, skipped_steps_json,
             seen_tours_json, seen_features_json, recommended_template,
             started_at, completed_at, updated_at, user_id
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ...args
        );
      }
    });
  }

  function availableNavForUser(user) {
    return NAV_SECTION_IDS.filter(id => {
      if (id === 'dashboard') return hasPermission(user, 'dashboard');
      if (id === 'projects') return hasPermission(user, 'projects');
      if (id === 'board' || id === 'mine' || id === 'archive') return hasPermission(user, 'board');
      if (id === 'worklogs') return hasPermission(user, 'worklogs');
      if (id === 'files') return hasPermission(user, 'files');
      if (id === 'team') return hasPermission(user, 'team');
      return true;
    });
  }

  function availableWidgetsForUser(user) {
    return WIDGET_IDS.filter(id => {
      if (id === 'projects') return hasPermission(user, 'projects');
      if (id === 'team_presence') return hasPermission(user, 'team');
      if (id === 'recent_files') return hasPermission(user, 'files');
      if (id === 'awaiting_review') return ['super_admin', 'admin', 'manager'].includes(user.access);
      if (id === 'created_by_me') return hasPermission(user, 'tasks_manage') || ['super_admin', 'admin', 'manager'].includes(user.access);
      return true;
    });
  }

  route('GET', '/api/me/workspace-config', {}, ({ user }) => {
    const adminDefaults = readAdminDefaults();
    const { parsed, stored } = settings.readRawPrefsJson(user.id);
    const bgVer = settings.backgroundVersion(user.id);
    const preferences = normalizePreferences(parsed);
    const workspaceConfig = normalizeWorkspaceConfig(parsed, { bgVersion: bgVer });
    const onboarding = normalizeOnboardingState(readOnboardingRow(user.id), user.access, adminDefaults);
    const recommendedTemplate = recommendTemplateForRole(user.access, adminDefaults.roleTemplates);
    return {
      preferences,
      preferencesStored: stored,
      workspaceConfig,
      backgroundVersion: bgVer,
      onboarding,
      onboardingEnabled: adminDefaults.onboardingEnabled,
      enabledSteps: adminDefaults.enabledSteps,
      mandatorySteps: adminDefaults.mandatorySteps,
      featureHintsVersion: adminDefaults.featureHintsVersion,
      recommendedTemplate,
      templates: Object.values(WORKSPACE_TEMPLATES),
      builtinBackgrounds: BUILTIN_BACKGROUNDS.filter(b => adminDefaults.enabledBackgrounds.includes(b)),
      gradientPresets: GRADIENT_PRESETS,
      solidPresets: SOLID_COLOR_PRESETS,
      availableNavSections: availableNavForUser(user),
      lockedNavSections: LOCKED_NAV_SECTIONS,
      availableWidgets: availableWidgetsForUser(user),
    };
  });

  route('PUT', '/api/me/workspace-config', { maxBodyBytes: 32 * 1024 }, ({ user, body }) => {
    const patch = validateWorkspaceConfigPatch(body);
    const { parsed } = settings.readRawPrefsJson(user.id);
    const bgVer = settings.backgroundVersion(user.id);
    const curPrefs = normalizePreferences(parsed);
    const curWs = normalizeWorkspaceConfig(parsed, { bgVersion: bgVer });

    const nextPrefs = patch.preferences
      ? normalizePreferences({
          ...curPrefs,
          ...patch.preferences,
          dashboard: { ...curPrefs.dashboard, ...(patch.preferences.dashboard || {}) },
          workspace: { ...curPrefs.workspace, ...(patch.preferences.workspace || {}) },
        })
      : curPrefs;

    const mergedBg = patch.background
      ? {
          ...curWs.background,
          ...patch.background,
          version: bgVer,
        }
      : { ...curWs.background, version: bgVer };
    if (mergedBg.type === 'custom' && bgVer <= 0) {
      mergedBg.type = 'default';
      mergedBg.value = 'default';
    }

    const mergedNav = patch.navigation
      ? {
          ...curWs.navigation,
          ...patch.navigation,
        }
      : curWs.navigation;
    // Ensure hidden sections cannot stay pinned
    mergedNav.pinned = (mergedNav.pinned || []).filter(s => !(mergedNav.hidden || []).includes(s));

    const nextWs = normalizeWorkspaceConfig({
      ...nextPrefs,
      workspaceConfig: {
        ...curWs,
        ...(patch.proofLevel !== undefined ? { proofLevel: patch.proofLevel } : {}),
        ...(patch.fontSize !== undefined ? { fontSize: patch.fontSize } : {}),
        ...(patch.sidebarMode !== undefined ? { sidebarMode: patch.sidebarMode } : {}),
        ...(patch.template !== undefined ? { template: patch.template } : {}),
        background: mergedBg,
        navigation: mergedNav,
        dashboardLayout: patch.dashboardLayout || curWs.dashboardLayout,
        shortcuts: patch.shortcuts !== undefined ? patch.shortcuts : curWs.shortcuts,
      },
    }, { bgVersion: bgVer });

    settings.saveUserPrefsDocument(user.id, { ...nextPrefs, workspaceConfig: nextWs });
    return { ok: true, preferences: nextPrefs, workspaceConfig: nextWs };
  });

  route('POST', '/api/me/preferences/reset', {}, ({ user, ip, userAgent }) => {
    const adminDefaults = readAdminDefaults();
    const roleDef = buildRoleTemplateDefaults(user.access, adminDefaults);
    const { parsed } = settings.readRawPrefsJson(user.id);
    const curPrefs = normalizePreferences(parsed);
    // Keep the user's chosen language when resetting layout defaults.
    const nextPrefs = normalizePreferences({
      ...roleDef.preferences,
      language: curPrefs.language,
      theme: 'system',
      accent: 'blue',
      contentWidth: 'full',
      dashboard: { stats: true, projects: true, deadlines: true, team: true, mineOnly: false },
      workspace: { boardAssignee: 'all', projectsStatus: '', worklogHours: 1 },
    });
    settings.deleteUserBackground(user.id);
    const nextWs = normalizeWorkspaceConfig({ ...nextPrefs, workspaceConfig: roleDef.workspaceConfig }, { bgVersion: 0 });
    settings.saveUserPrefsDocument(user.id, { ...nextPrefs, workspaceConfig: nextWs });
    db.appendAuditLog({
      actorUserId: user.id, actorRole: user.access, action: 'workspace.preferences_reset',
      targetType: 'user', targetId: user.id, status: 'success', ipAddress: ip, userAgent,
    });
    return { ok: true, preferences: nextPrefs, workspaceConfig: nextWs, backgroundVersion: 0 };
  });

  /* ==================== Personal Onboarding & Guided Tours ==================== */
  route('GET', '/api/me/onboarding', {}, ({ user }) => {
    const adminDefaults = readAdminDefaults();
    return {
      onboarding: normalizeOnboardingState(readOnboardingRow(user.id), user.access, adminDefaults),
      onboardingEnabled: adminDefaults.onboardingEnabled,
      enabledSteps: adminDefaults.enabledSteps,
      mandatorySteps: adminDefaults.mandatorySteps,
      featureHintsVersion: adminDefaults.featureHintsVersion,
    };
  });

  route('PUT', '/api/me/onboarding', { maxBodyBytes: 8 * 1024 }, ({ user, body }) => {
    rejectUnknownFields(body || {}, ['status', 'currentStep', 'completedSteps', 'skippedSteps', 'seenTours', 'seenFeatures', 'recommendedTemplate']);
    const adminDefaults = readAdminDefaults();
    const cur = normalizeOnboardingState(readOnboardingRow(user.id), user.access, adminDefaults);
    const nowSql = utcNowSql();

    const nextStatus = body.status !== undefined
      ? (ONBOARDING_STATUSES.includes(body.status) ? body.status : (() => { throw new HttpError(400, 'Недопустимый статус онбординга'); })())
      : cur.status;
    const nextStep = body.currentStep !== undefined
      ? Math.max(1, Math.min(7, Math.round(Number(body.currentStep) || 1)))
      : cur.currentStep;
    const completedSteps = Array.isArray(body.completedSteps)
      ? [...new Set(body.completedSteps.filter(s => ONBOARDING_STEP_IDS.includes(s)))]
      : cur.completedSteps;
    const skippedSteps = Array.isArray(body.skippedSteps)
      ? [...new Set(body.skippedSteps.filter(s => ONBOARDING_STEP_IDS.includes(s)))]
      : cur.skippedSteps;
    const seenTours = Array.isArray(body.seenTours)
      ? [...new Set([...cur.seenTours, ...body.seenTours.filter(s => typeof s === 'string').map(s => s.slice(0, 48))].slice(-60))]
      : cur.seenTours;
    const seenFeatures = Array.isArray(body.seenFeatures)
      ? [...new Set([...cur.seenFeatures, ...body.seenFeatures.filter(s => typeof s === 'string').map(s => s.slice(0, 48))].slice(-60))]
      : cur.seenFeatures;
    const recommendedTemplate = TEMPLATE_IDS.includes(body.recommendedTemplate) ? body.recommendedTemplate : cur.recommendedTemplate;

    const next = {
      status: nextStatus,
      currentStep: nextStep,
      completedSteps,
      skippedSteps,
      seenTours,
      seenFeatures,
      recommendedTemplate,
      startedAt: cur.startedAt || (['in_progress', 'completed', 'skipped'].includes(nextStatus) ? nowSql : null),
      completedAt: nextStatus === 'completed' ? (cur.completedAt || nowSql) : (nextStatus === 'not_started' ? null : cur.completedAt),
    };
    upsertOnboardingState(user.id, next);
    return { ok: true, onboarding: { ...next, updatedAt: nowSql } };
  });

  route('POST', '/api/me/onboarding/restart', {}, ({ user }) => {
    const adminDefaults = readAdminDefaults();
    const cur = normalizeOnboardingState(readOnboardingRow(user.id), user.access, adminDefaults);
    const next = {
      status: 'in_progress',
      currentStep: 1,
      completedSteps: [],
      skippedSteps: [],
      seenTours: [],
      seenFeatures: cur.seenFeatures,
      recommendedTemplate: recommendTemplateForRole(user.access, adminDefaults.roleTemplates),
      startedAt: utcNowSql(),
      completedAt: null,
    };
    upsertOnboardingState(user.id, next);
    return { ok: true, onboarding: next };
  });

  /* ==================== Lightweight Dashboard Feed (Existing Tables Only, Zero Nextcloud Calls) ==================== */
  route('GET', '/api/workspace/dashboard-feed', {}, ({ user }) => {
    let notifications = [];
    let unreadNotifications = 0;
    try {
      notifications = workDb.all(
        `SELECT id, type, title, body, task_id AS taskId, project_id AS projectId, target_url AS targetUrl, read_at AS readAt, created_at AS createdAt
         FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 6`,
        user.id
      );
      unreadNotifications = Number(workDb.get('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL', user.id)?.n || 0);
    } catch { /* ignore */ }

    let recentFiles = [];
    if (hasPermission(user, 'files')) {
      try {
        recentFiles = workDb.all(
          `SELECT id, original_name AS name, mime_type AS mimeType, size_bytes AS sizeBytes, created_at AS createdAt
           FROM files WHERE owner_id = ? AND COALESCE(status, 'active') = 'active' ORDER BY id DESC LIMIT 6`,
          user.id
        );
      } catch { /* ignore */ }
    }

    let supportRequests = [];
    try {
      const canAll = ['super_admin', 'admin'].includes(user.access);
      supportRequests = canAll
        ? workDb.all(
            `SELECT id, subject, status, priority, created_at AS createdAt FROM support_requests ORDER BY id DESC LIMIT 5`
          )
        : workDb.all(
            `SELECT id, subject, status, priority, created_at AS createdAt FROM support_requests WHERE employee_id = ? ORDER BY id DESC LIMIT 5`,
            user.id
          );
    } catch { /* ignore */ }

    let recentActivity = [];
    try {
      const isAdm = ['super_admin', 'admin', 'manager'].includes(user.access);
      recentActivity = workDb.all(
        `SELECT e.id, e.task_id AS taskId, t.title AS taskTitle, e.event_type AS eventType, e.note, e.created_at AS createdAt, u.name AS actorName
         FROM task_workflow_events e
         JOIN tasks t ON t.id = e.task_id
         LEFT JOIN users u ON u.id = e.actor_user_id
         ${isAdm ? '' : 'WHERE (t.assignee_id = ? OR t.created_by = ? OR EXISTS (SELECT 1 FROM task_members tm WHERE tm.task_id = t.id AND tm.user_id = ?))'}
         ORDER BY e.id DESC LIMIT 8`,
        ...(isAdm ? [] : [user.id, user.id, user.id])
      );
    } catch { /* ignore */ }

    return {
      notifications,
      unreadNotifications,
      recentFiles,
      supportRequests,
      recentActivity,
    };
  });

  /* ==================== Super Admin Onboarding & Workspace Defaults ==================== */
  route('GET', '/api/admin/onboarding', {}, ({ user }) => {
    if (!isSuperAdmin(user)) throw new HttpError(403, 'Раздел доступен только Super Admin');
    const defaults = readAdminDefaults();
    let users = [];
    try {
      users = workDb.all(
        `SELECT u.id, u.name, u.email, u.access, u.active, u.created_at AS createdAt,
                COALESCE(NULLIF(d.name, ''), u.department, '') AS department,
                os.status AS onboardingStatus, os.current_step AS currentStep,
                os.completed_at AS completedAt, os.updated_at AS onboardingUpdatedAt,
                up.updated_at AS prefsUpdatedAt
         FROM users u
         LEFT JOIN departments d ON d.id = u.department_id
         LEFT JOIN user_onboarding_state os ON os.user_id = u.id
         LEFT JOIN user_preferences up ON up.user_id = u.id
         WHERE u.deleted_at IS NULL AND COALESCE(u.account_status, 'active') <> 'deleted'
         ORDER BY u.active DESC, u.name ASC`
      );
    } catch {
      users = workDb.all(
        `SELECT u.id, u.name, u.email, u.access, u.active, u.created_at AS createdAt
         FROM users u ORDER BY u.active DESC, u.name ASC`
      );
    }
    const items = users.map(u => ({
      id: Number(u.id),
      name: u.name,
      email: u.email,
      access: u.access,
      department: u.department || '',
      active: Boolean(u.active),
      onboardingStatus: ONBOARDING_STATUSES.includes(u.onboardingStatus) ? u.onboardingStatus : 'not_started',
      currentStep: Number(u.currentStep || 1),
      completedAt: u.completedAt || null,
      updatedAt: u.onboardingUpdatedAt || null,
      hasCustomPrefs: Boolean(u.prefsUpdatedAt),
      recommendedTemplate: recommendTemplateForRole(u.access, defaults.roleTemplates),
    }));
    const summary = {
      total: items.length,
      completed: items.filter(x => x.onboardingStatus === 'completed').length,
      inProgress: items.filter(x => x.onboardingStatus === 'in_progress').length,
      skipped: items.filter(x => x.onboardingStatus === 'skipped').length,
      notStarted: items.filter(x => x.onboardingStatus === 'not_started').length,
    };
    return {
      defaults,
      summary,
      users: items,
      templates: Object.values(WORKSPACE_TEMPLATES).filter(t => t.id !== 'custom'),
      navSections: [...NAV_SECTION_IDS],
      builtinBackgrounds: [...BUILTIN_BACKGROUNDS],
      onboardingSteps: [...ONBOARDING_STEP_IDS],
    };
  });

  route('PUT', '/api/admin/onboarding/defaults', { maxBodyBytes: 16 * 1024 }, ({ user, body, ip, userAgent }) => {
    if (!isSuperAdmin(user)) throw new HttpError(403, 'Раздел доступен только Super Admin');
    rejectUnknownFields(body || {}, [
      'onboardingEnabled', 'roleTemplates', 'defaultVisibleSections',
      'enabledBackgrounds', 'enabledSteps', 'mandatorySteps', 'featureHintsVersion',
    ]);
    const cur = readAdminDefaults();
    const nextEnabled = body.onboardingEnabled === undefined ? cur.onboardingEnabled : Boolean(body.onboardingEnabled);
    const nextRoleTemplates = { ...cur.roleTemplates };
    if (body.roleTemplates && typeof body.roleTemplates === 'object') {
      for (const [r, t] of Object.entries(body.roleTemplates)) {
        if (r in nextRoleTemplates && TEMPLATE_IDS.includes(t) && t !== 'custom') nextRoleTemplates[r] = t;
      }
    }
    const nextSections = Array.isArray(body.defaultVisibleSections)
      ? [...new Set(body.defaultVisibleSections.filter(s => NAV_SECTION_IDS.includes(s)))]
      : cur.defaultVisibleSections;
    if (!nextSections.length) throw new HttpError(400, 'Оставьте хотя бы один видимый раздел по умолчанию');
    const nextBgs = Array.isArray(body.enabledBackgrounds)
      ? [...new Set(['default', ...body.enabledBackgrounds.filter(b => BUILTIN_BACKGROUNDS.includes(b))])]
      : cur.enabledBackgrounds;
    const nextSteps = Array.isArray(body.enabledSteps)
      ? [...new Set(['welcome', ...body.enabledSteps.filter(s => ONBOARDING_STEP_IDS.includes(s)), 'complete'])]
      : cur.enabledSteps;
    const nextMandatory = Array.isArray(body.mandatorySteps)
      ? [...new Set(body.mandatorySteps.filter(s => ONBOARDING_STEP_IDS.includes(s) && nextSteps.includes(s)))]
      : cur.mandatorySteps;
    const nextHintVer = body.featureHintsVersion !== undefined
      ? Math.max(1, Math.min(9999, Math.round(Number(body.featureHintsVersion) || cur.featureHintsVersion)))
      : cur.featureHintsVersion;
    const nowSql = utcNowSql();

    workDb.tx(() => {
      workDb.run(workDb.engine === 'mysql' ? 'INSERT IGNORE INTO workspace_admin_defaults (id) VALUES (1)' : 'INSERT OR IGNORE INTO workspace_admin_defaults (id) VALUES (1)');
      workDb.run(
        `UPDATE workspace_admin_defaults
         SET onboarding_enabled = ?, role_templates_json = ?, default_visible_sections_json = ?,
             enabled_backgrounds_json = ?, onboarding_steps_json = ?, mandatory_steps_json = ?,
             feature_hints_version = ?, updated_by = ?, updated_at = ?
         WHERE id = 1`,
        nextEnabled ? 1 : 0,
        JSON.stringify(nextRoleTemplates),
        JSON.stringify(nextSections),
        JSON.stringify(nextBgs),
        JSON.stringify(nextSteps),
        JSON.stringify(nextMandatory),
        nextHintVer,
        user.id,
        nowSql
      );
    });
    db.appendAuditLog({
      actorUserId: user.id, actorRole: user.access, action: 'admin.onboarding_defaults_updated',
      targetType: 'system', targetId: 'workspace_admin_defaults', status: 'success', ipAddress: ip, userAgent,
      details: { onboardingEnabled: nextEnabled, roleTemplates: nextRoleTemplates, featureHintsVersion: nextHintVer },
    });
    // NOTE: Deliberately NEVER overwrites any employee's personal workspace preferences!
    return {
      ok: true,
      defaults: {
        onboardingEnabled: nextEnabled,
        roleTemplates: nextRoleTemplates,
        defaultVisibleSections: nextSections,
        enabledBackgrounds: nextBgs,
        enabledSteps: nextSteps,
        mandatorySteps: nextMandatory,
        featureHintsVersion: nextHintVer,
        updatedAt: nowSql,
      },
    };
  });

  route('POST', '/api/admin/onboarding/users/:id/restart', {}, ({ user, params, ip, userAgent }) => {
    if (!isSuperAdmin(user)) throw new HttpError(403, 'Раздел доступен только Super Admin');
    const targetId = Number(params.id);
    if (!Number.isInteger(targetId) || targetId <= 0) throw new HttpError(400, 'Некорректный ID сотрудника');
    const target = workDb.get('SELECT id, access FROM users WHERE id = ?', targetId);
    if (!target) throw new HttpError(404, 'Сотрудник не найден');
    const adminDefaults = readAdminDefaults();
    const cur = normalizeOnboardingState(readOnboardingRow(targetId), target.access, adminDefaults);
    upsertOnboardingState(targetId, {
      status: 'not_started',
      currentStep: 1,
      completedSteps: [],
      skippedSteps: [],
      seenTours: [],
      seenFeatures: cur.seenFeatures,
      recommendedTemplate: recommendTemplateForRole(target.access, adminDefaults.roleTemplates),
      startedAt: null,
      completedAt: null,
    });
    db.appendAuditLog({
      actorUserId: user.id, actorRole: user.access, action: 'admin.onboarding_restarted',
      targetType: 'user', targetId: targetId, status: 'success', ipAddress: ip, userAgent,
    });
    return { ok: true, userId: targetId, status: 'not_started' };
  });

  route('POST', '/api/admin/onboarding/users/:id/reset-workspace', {}, ({ user, params, body, ip, userAgent }) => {
    if (!isSuperAdmin(user)) throw new HttpError(403, 'Раздел доступен только Super Admin');
    if (body?.confirm !== true) throw new HttpError(400, 'Требуется явное подтверждение сброса рабочего пространства');
    const targetId = Number(params.id);
    if (!Number.isInteger(targetId) || targetId <= 0) throw new HttpError(400, 'Некорректный ID сотрудника');
    const target = workDb.get('SELECT id, access FROM users WHERE id = ?', targetId);
    if (!target) throw new HttpError(404, 'Сотрудник не найден');
    const adminDefaults = readAdminDefaults();
    const roleDef = buildRoleTemplateDefaults(target.access, adminDefaults);
    const { parsed } = settings.readRawPrefsJson(targetId);
    const curPrefs = normalizePreferences(parsed);
    const nextPrefs = normalizePreferences({
      ...roleDef.preferences,
      language: curPrefs.language,
      theme: 'system',
      accent: 'blue',
      contentWidth: 'full',
      dashboard: { stats: true, projects: true, deadlines: true, team: true, mineOnly: false },
      workspace: { boardAssignee: 'all', projectsStatus: '', worklogHours: 1 },
    });
    settings.deleteUserBackground(targetId);
    const nextWs = normalizeWorkspaceConfig({ ...nextPrefs, workspaceConfig: roleDef.workspaceConfig }, { bgVersion: 0 });
    settings.saveUserPrefsDocument(targetId, { ...nextPrefs, workspaceConfig: nextWs });
    db.appendAuditLog({
      actorUserId: user.id, actorRole: user.access, action: 'admin.workspace_reset',
      targetType: 'user', targetId: targetId, status: 'success', ipAddress: ip, userAgent,
    });
    return { ok: true, userId: targetId };
  });

  return {
    readAdminDefaults,
    readOnboardingRow,
  };
}
