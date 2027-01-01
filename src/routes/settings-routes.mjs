import fs from 'node:fs';
import path from 'node:path';
import { RAW_RESPONSE } from '../core/http.mjs';
import { ensurePrivateDir, hardenFilePermissions } from '../core/config.mjs';
import { decryptBuffer, deriveSubkey, encryptBuffer, randomUuid } from '../auth/crypto.mjs';
import { utcNowSql } from '../db/db.mjs';
import { HttpError, rejectUnknownFields } from '../core/validation.mjs';

/*
 * Personal settings of the signed-in user. Every route works on `user.id` only: there is no user id in the URL
 * or body, so an employee can never change another account, a role, permissions or HR data from here.
 *
 * v2.1.7 adds versioned `workspaceConfig` (fontSize, sidebarMode, template, background, navigation,
 * dashboardLayout, shortcuts) persisted inside `user_preferences.prefs_json` alongside the legacy v1 keys
 * without altering the exact `/api/me/preferences` contract.
 */

export const WORKSPACE_SCHEMA_VERSION = 2;

export const PREFERENCE_DEFAULTS = Object.freeze({
  theme: 'system',
  accent: 'blue',
  language: 'ru',
  density: 'comfortable',
  contentWidth: 'full',
  startView: 'dashboard',
  dashboard: Object.freeze({ stats: true, projects: true, deadlines: true, team: true, mineOnly: false }),
  workspace: Object.freeze({ boardAssignee: 'all', projectsStatus: '', worklogHours: 1 }),
});

const ENUMS = {
  theme: ['system', 'light', 'dark'],
  accent: ['blue', 'violet', 'green', 'teal', 'orange', 'rose'],
  language: ['ru', 'en', 'am'],
  density: ['comfortable', 'compact'],
  contentWidth: ['full', 'centered'],
  startView: ['dashboard', 'mine', 'board', 'projects', 'worklogs', 'files', 'mail'],
};
const DASHBOARD_KEYS = ['stats', 'projects', 'deadlines', 'team', 'mineOnly'];
const WORKSPACE_ENUMS = { boardAssignee: ['all', 'me'], projectsStatus: ['', 'planning', 'active', 'hold', 'done'] };
const WORKSPACE_NUMS = { worklogHours: [0.5, 1, 2, 4, 8] };

export const AVATAR_MAX_BYTES = 256 * 1024;
export const BACKGROUND_MAX_BYTES = 2 * 1024 * 1024; // 2 MB compressed raster background max

export const FONT_SIZES = Object.freeze(['small', 'normal', 'large']);
const PROOF_LEVELS = ['off', 'medium', 'high'];
export const SIDEBAR_MODES = Object.freeze(['expanded', 'compact']);
export const TEMPLATE_IDS = Object.freeze(['standard', 'employee', 'project_management', 'management', 'minimal', 'custom']);
export const BACKGROUND_TYPES = Object.freeze(['default', 'solid', 'gradient', 'builtin', 'custom']);
export const BACKGROUND_FITS = Object.freeze(['cover', 'contain', 'tile']);
export const BACKGROUND_POSITIONS = Object.freeze(['center', 'top', 'bottom', 'left', 'right']);
export const BUILTIN_BACKGROUNDS = Object.freeze([
  'default',
  'ararat-dawn', 'yerevan-horizon', 'alpine-waves', 'aurora-ribbons', 'geometric-glass', 'nordic-forest',
  'aurora', 'slate-grid', 'ocean-mist', 'warm-sand', 'forest-soft', 'yerevan-dusk', 'arctic-glass',
]);
export const GRADIENT_PRESETS = Object.freeze([
  'indigo-sky', 'emerald-teal', 'sunset-amber', 'midnight-slate', 'berry-dawn', 'steel-blue',
]);
export const SOLID_COLOR_PRESETS = Object.freeze([
  '#f4f6fa', '#eef2ff', '#ecfdf5', '#fef9c3', '#fff1f2', '#f1f5f9', '#0f172a', '#111827',
]);
export const NAV_SECTION_IDS = Object.freeze([
  'dashboard', 'projects', 'board', 'mine', 'archive', 'worklogs', 'files', 'chat', 'mail', 'team', 'support',
]);
export const LOCKED_NAV_SECTIONS = Object.freeze(['settings', 'help']);
export const WIDGET_IDS = Object.freeze([
  'stats', 'my_tasks', 'created_by_me', 'awaiting_review', 'overdue_tasks', 'projects',
  'calendar', 'notifications', 'team_presence', 'recent_files', 'support_requests',
  'quick_actions', 'recent_activity',
]);
export const WIDGET_SIZES = Object.freeze(['sm', 'md', 'lg', 'full']);
export const ONBOARDING_STEP_IDS = Object.freeze([
  'welcome', 'appearance', 'template', 'navigation', 'dashboard', 'tour', 'complete',
]);

const SHORTCUT_TARGETS = Object.freeze([
  'dashboard', 'mine', 'board', 'projects', 'archive', 'worklogs', 'files', 'chat', 'mail', 'team', 'support',
  'settings/profile', 'settings/workspace', 'settings/notifications', 'settings/security',
  'action:new-task', 'action:new-ticket', 'action:new-support',
]);

function defaultWidgets(visibleIds = WIDGET_IDS, sizeMap = {}) {
  const set = new Set(visibleIds);
  const ordered = [...visibleIds, ...WIDGET_IDS.filter(id => !set.has(id))];
  const defaultSizes = {
    stats: 'full',
    my_tasks: 'lg',
    created_by_me: 'md',
    awaiting_review: 'md',
    overdue_tasks: 'md',
    projects: 'lg',
    calendar: 'lg',
    notifications: 'md',
    team_presence: 'md',
    recent_files: 'md',
    support_requests: 'md',
    quick_actions: 'md',
    recent_activity: 'lg',
  };
  return ordered.map(id => ({
    id,
    visible: set.has(id),
    size: WIDGET_SIZES.includes(sizeMap[id]) ? sizeMap[id] : (defaultSizes[id] || 'md'),
  }));
}

export const WORKSPACE_TEMPLATES = Object.freeze({
  standard: Object.freeze({
    id: 'standard',
    label: 'Стандартное рабочее пространство',
    description: 'Сбалансированный набор разделов и виджетов для ежедневной работы',
    recommendedFor: ['employee', 'hr'],
    startView: 'dashboard',
    sidebarMode: 'expanded',
    density: 'comfortable',
    navOrder: [...NAV_SECTION_IDS],
    navHidden: [],
    navPinned: ['dashboard', 'mine', 'board'],
    widgets: defaultWidgets(['stats', 'my_tasks', 'overdue_tasks', 'projects', 'calendar', 'notifications', 'quick_actions']),
  }),
  employee: Object.freeze({
    id: 'employee',
    label: 'Рабочее место сотрудника',
    description: 'Фокус на назначенных задачах, сроках, файлах, комментариях и сдаче работ',
    recommendedFor: ['employee'],
    startView: 'mine',
    sidebarMode: 'expanded',
    density: 'comfortable',
    navOrder: ['mine', 'board', 'dashboard', 'files', 'chat', 'mail', 'support', 'worklogs', 'projects', 'archive', 'team'],
    navHidden: ['archive'],
    navPinned: ['mine', 'board', 'files'],
    widgets: defaultWidgets(['my_tasks', 'overdue_tasks', 'quick_actions', 'notifications', 'recent_files', 'calendar', 'support_requests']),
  }),
  project_management: Object.freeze({
    id: 'project_management',
    label: 'Управление проектами',
    description: 'Фокус на проектах, назначениях, прогрессе, дедлайнах и проверке результатов',
    recommendedFor: ['manager'],
    startView: 'board',
    sidebarMode: 'expanded',
    density: 'compact',
    navOrder: ['dashboard', 'projects', 'board', 'mine', 'worklogs', 'team', 'files', 'chat', 'mail', 'archive', 'support'],
    navHidden: [],
    navPinned: ['projects', 'board', 'team'],
    widgets: defaultWidgets(['stats', 'awaiting_review', 'overdue_tasks', 'projects', 'created_by_me', 'team_presence', 'calendar', 'recent_activity']),
  }),
  management: Object.freeze({
    id: 'management',
    label: 'Панель руководителя',
    description: 'Активность команды, прогресс проектов, согласования, отчёты и уведомления',
    recommendedFor: ['admin', 'super_admin'],
    startView: 'dashboard',
    sidebarMode: 'expanded',
    density: 'comfortable',
    navOrder: ['dashboard', 'projects', 'board', 'team', 'worklogs', 'mine', 'files', 'chat', 'mail', 'support', 'archive'],
    navHidden: [],
    navPinned: ['dashboard', 'projects', 'team'],
    widgets: defaultWidgets(['stats', 'awaiting_review', 'projects', 'team_presence', 'overdue_tasks', 'notifications', 'support_requests', 'recent_activity']),
  }),
  minimal: Object.freeze({
    id: 'minimal',
    label: 'Минимальное пространство',
    description: 'Только самые необходимые ежедневные разделы и компактное меню',
    recommendedFor: [],
    startView: 'mine',
    sidebarMode: 'compact',
    density: 'compact',
    navOrder: ['mine', 'board', 'files', 'chat', 'mail', 'support', 'dashboard', 'projects', 'archive', 'worklogs', 'team'],
    navHidden: ['archive', 'worklogs', 'team'],
    navPinned: ['mine', 'board'],
    widgets: defaultWidgets(['my_tasks', 'overdue_tasks', 'quick_actions', 'notifications']),
  }),
  custom: Object.freeze({
    id: 'custom',
    label: 'Своя настройка',
    description: 'Полностью индивидуальная конфигурация разрешённых разделов и виджетов',
    recommendedFor: [],
    startView: 'dashboard',
    sidebarMode: 'expanded',
    density: 'comfortable',
    navOrder: [...NAV_SECTION_IDS],
    navHidden: [],
    navPinned: ['dashboard', 'mine'],
    widgets: defaultWidgets(['stats', 'my_tasks', 'created_by_me', 'awaiting_review', 'overdue_tasks', 'projects', 'calendar', 'notifications', 'team_presence', 'recent_files', 'support_requests', 'quick_actions', 'recent_activity']),
  }),
});

export function recommendTemplateForRole(access, roleTemplates = {}) {
  const override = roleTemplates && typeof roleTemplates === 'object' ? roleTemplates[access] : '';
  if (override && TEMPLATE_IDS.includes(override) && override !== 'custom') return override;
  switch (access) {
    case 'super_admin':
    case 'admin':
      return 'management';
    case 'manager':
      return 'project_management';
    case 'hr':
      return 'standard';
    default:
      return 'employee';
  }
}

export const WORKSPACE_CONFIG_DEFAULTS = Object.freeze({
  schemaVersion: WORKSPACE_SCHEMA_VERSION,
  fontSize: 'normal',
  sidebarMode: 'expanded',
  template: 'standard',
  background: Object.freeze({
    type: 'default',
    value: 'default',
    brightness: 100,
    blur: 0,
    opacity: 100,
    fit: 'cover',
    position: 'center',
    version: 0,
  }),
  navigation: Object.freeze({
    order: Object.freeze([...NAV_SECTION_IDS]),
    hidden: Object.freeze([]),
    pinned: Object.freeze(['dashboard', 'mine', 'board']),
    favorites: Object.freeze([]),
    collapsedGroups: Object.freeze([]),
  }),
  dashboardLayout: Object.freeze({
    widgets: Object.freeze(defaultWidgets(['stats', 'my_tasks', 'overdue_tasks', 'projects', 'calendar', 'notifications', 'quick_actions'])),
  }),
  shortcuts: Object.freeze([]),
});

function bool(v, field) {
  if (typeof v !== 'boolean') throw new HttpError(400, `Поле «${field}» должно быть true или false`);
  return v;
}

function pick(v, list, field) {
  if (typeof v !== 'string' || !list.includes(v)) throw new HttpError(400, `Недопустимое значение поля «${field}»`);
  return v;
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function sanitizeLabel(val, max = 48) {
  return String(val ?? '').replace(/[<>]/g, '').replace(/[\r\n\t\x00-\x1f]/g, ' ').trim().slice(0, max);
}

function isSafeHexColor(val) {
  return typeof val === 'string' && /^#[0-9a-f]{6}$/i.test(val.trim());
}

/** Merges stored JSON with the defaults; keeps exact v1 contract for `/api/me/preferences`. */
export function normalizePreferences(stored) {
  const src = stored && typeof stored === 'object' ? stored : {};
  const out = { ...PREFERENCE_DEFAULTS, dashboard: { ...PREFERENCE_DEFAULTS.dashboard }, workspace: { ...PREFERENCE_DEFAULTS.workspace } };
  for (const [key, list] of Object.entries(ENUMS)) if (list.includes(src[key])) out[key] = src[key];
  for (const key of DASHBOARD_KEYS) if (typeof src.dashboard?.[key] === 'boolean') out.dashboard[key] = src.dashboard[key];
  for (const [key, list] of Object.entries(WORKSPACE_ENUMS)) if (list.includes(src.workspace?.[key])) out.workspace[key] = src.workspace[key];
  for (const [key, list] of Object.entries(WORKSPACE_NUMS)) if (list.includes(src.workspace?.[key])) out.workspace[key] = src.workspace[key];
  return out;
}

/** Normalizes v2 workspace customization fields safely (migrates legacy v1 configs with zero data loss). */
export function normalizeWorkspaceConfig(stored, { bgVersion = 0 } = {}) {
  const root = stored && typeof stored === 'object' ? stored : {};
  const src = root.workspaceConfig && typeof root.workspaceConfig === 'object' ? root.workspaceConfig : {};
  const legacyDash = root.dashboard && typeof root.dashboard === 'object' ? root.dashboard : {};

  const fontSize = FONT_SIZES.includes(src.fontSize) ? src.fontSize : 'normal';
  const sidebarMode = SIDEBAR_MODES.includes(src.sidebarMode) ? src.sidebarMode : 'expanded';
  const template = TEMPLATE_IDS.includes(src.template) ? src.template : 'standard';

  const bgRaw = src.background && typeof src.background === 'object' ? src.background : {};
  let bgType = BACKGROUND_TYPES.includes(bgRaw.type) ? bgRaw.type : 'default';
  let bgValue = 'default';
  if (bgType === 'solid') {
    bgValue = isSafeHexColor(bgRaw.value) ? bgRaw.value.toLowerCase() : SOLID_COLOR_PRESETS[0];
  } else if (bgType === 'gradient') {
    bgValue = GRADIENT_PRESETS.includes(bgRaw.value) ? bgRaw.value : GRADIENT_PRESETS[0];
  } else if (bgType === 'builtin') {
    bgValue = BUILTIN_BACKGROUNDS.includes(bgRaw.value) ? bgRaw.value : 'default';
  } else if (bgType === 'custom') {
    if (Number(bgVersion || bgRaw.version || 0) > 0) {
      bgValue = 'custom';
    } else {
      bgType = 'default';
      bgValue = 'default';
    }
  }
  const background = {
    type: bgType,
    value: bgValue,
    brightness: clampInt(bgRaw.brightness, 60, 140, 100),
    blur: clampInt(bgRaw.blur, 0, 16, 0),
    opacity: clampInt(bgRaw.opacity, 10, 100, 100),
    fit: BACKGROUND_FITS.includes(bgRaw.fit) ? bgRaw.fit : 'cover',
    position: BACKGROUND_POSITIONS.includes(bgRaw.position) ? bgRaw.position : 'center',
    version: Number(bgVersion || 0),
  };

  const navRaw = src.navigation && typeof src.navigation === 'object' ? src.navigation : {};
  const rawOrder = Array.isArray(navRaw.order) ? navRaw.order.filter(v => NAV_SECTION_IDS.includes(v)) : [];
  const order = [...new Set([...rawOrder, ...NAV_SECTION_IDS])];
  const hidden = [...new Set((Array.isArray(navRaw.hidden) ? navRaw.hidden : []).filter(v => NAV_SECTION_IDS.includes(v) && !LOCKED_NAV_SECTIONS.includes(v)))];
  const pinned = [...new Set((Array.isArray(navRaw.pinned) ? navRaw.pinned : WORKSPACE_CONFIG_DEFAULTS.navigation.pinned).filter(v => NAV_SECTION_IDS.includes(v) && !hidden.includes(v)))];
  const favorites = [];
  const favSeen = new Set();
  for (const f of (Array.isArray(navRaw.favorites) ? navRaw.favorites : [])) {
    const view = typeof f === 'string' ? f : f?.view;
    if (!NAV_SECTION_IDS.includes(view) || favSeen.has(view)) continue;
    favSeen.add(view);
    favorites.push({ view, label: typeof f === 'object' ? sanitizeLabel(f.label, 32) : '' });
    if (favorites.length >= 6) break;
  }
  const collapsedGroups = [...new Set((Array.isArray(navRaw.collapsedGroups) ? navRaw.collapsedGroups : []).filter(g => typeof g === 'string' && ['favorites', 'shortcuts', 'workspace'].includes(g)))];

  // Dashboard layout: migrate legacy v1 dashboard flags when no v2 widget list is saved yet.
  let widgets = [];
  if (Array.isArray(src.dashboardLayout?.widgets) && src.dashboardLayout.widgets.length) {
    const seen = new Set();
    for (const w of src.dashboardLayout.widgets) {
      if (!w || !WIDGET_IDS.includes(w.id) || seen.has(w.id)) continue;
      seen.add(w.id);
      widgets.push({
        id: w.id,
        visible: Boolean(w.visible),
        size: WIDGET_SIZES.includes(w.size) ? w.size : 'md',
      });
    }
    for (const id of WIDGET_IDS) {
      if (!seen.has(id)) widgets.push({ id, visible: false, size: 'md' });
    }
  } else {
    const baseVis = new Set(['stats', 'my_tasks', 'overdue_tasks', 'projects', 'calendar', 'notifications', 'quick_actions']);
    if (legacyDash.stats === false) baseVis.delete('stats');
    if (legacyDash.projects === false) baseVis.delete('projects');
    if (legacyDash.deadlines === false) baseVis.delete('overdue_tasks');
    if (legacyDash.team === true) baseVis.add('team_presence');
    widgets = defaultWidgets([...baseVis]);
  }

  const shortcuts = [];
  const scSeen = new Set();
  for (const sc of (Array.isArray(src.shortcuts) ? src.shortcuts : [])) {
    if (!sc || !SHORTCUT_TARGETS.includes(sc.target)) continue;
    const label = sanitizeLabel(sc.label, 40);
    if (!label) continue;
    const id = sanitizeLabel(sc.id || `${sc.target}`, 48) || `sc-${shortcuts.length + 1}`;
    if (scSeen.has(sc.target)) continue;
    scSeen.add(sc.target);
    shortcuts.push({ id, label, target: sc.target });
    if (shortcuts.length >= 8) break;
  }

  return {
    schemaVersion: WORKSPACE_SCHEMA_VERSION,
    fontSize,
    sidebarMode,
    proofLevel: PROOF_LEVELS.includes(src.proofLevel) ? src.proofLevel : 'medium',
    template,
    background,
    navigation: { order, hidden, pinned, favorites, collapsedGroups },
    dashboardLayout: { widgets },
    shortcuts,
  };
}

/** Validates a partial update strictly (unknown keys and bad values are rejected, not ignored). */
export function validatePreferencePatch(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Ожидается объект настроек');
  rejectUnknownFields(body, [...Object.keys(ENUMS), 'dashboard', 'workspace']);
  const patch = {};
  for (const [key, list] of Object.entries(ENUMS)) if (body[key] !== undefined) patch[key] = pick(body[key], list, key);
  if (body.dashboard !== undefined) {
    if (!body.dashboard || typeof body.dashboard !== 'object' || Array.isArray(body.dashboard)) throw new HttpError(400, 'Недопустимые настройки обзора');
    rejectUnknownFields(body.dashboard, DASHBOARD_KEYS);
    patch.dashboard = {};
    for (const key of DASHBOARD_KEYS) if (body.dashboard[key] !== undefined) patch.dashboard[key] = bool(body.dashboard[key], key);
  }
  if (body.workspace !== undefined) {
    if (!body.workspace || typeof body.workspace !== 'object' || Array.isArray(body.workspace)) throw new HttpError(400, 'Недопустимые настройки рабочего пространства');
    rejectUnknownFields(body.workspace, [...Object.keys(WORKSPACE_ENUMS), ...Object.keys(WORKSPACE_NUMS)]);
    patch.workspace = {};
    for (const [key, list] of Object.entries(WORKSPACE_ENUMS)) if (body.workspace[key] !== undefined) patch.workspace[key] = pick(body.workspace[key], list, key);
    for (const [key, list] of Object.entries(WORKSPACE_NUMS)) {
      if (body.workspace[key] === undefined) continue;
      if (!list.includes(body.workspace[key])) throw new HttpError(400, `Недопустимое значение поля «${key}»`);
      patch.workspace[key] = body.workspace[key];
    }
  }
  return patch;
}

/** Strictly validates a workspaceConfig patch (zero arbitrary HTML/JS/CSS injection!). */
export function validateWorkspaceConfigPatch(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Ожидается объект конфигурации рабочего пространства');
  rejectUnknownFields(body, ['fontSize', 'sidebarMode', 'proofLevel', 'template', 'background', 'navigation', 'dashboardLayout', 'shortcuts', 'preferences']);
  const out = {};
  if (body.fontSize !== undefined) out.fontSize = pick(body.fontSize, FONT_SIZES, 'fontSize');
  if (body.proofLevel !== undefined) out.proofLevel = pick(body.proofLevel, PROOF_LEVELS, 'proofLevel');
  if (body.sidebarMode !== undefined) out.sidebarMode = pick(body.sidebarMode, SIDEBAR_MODES, 'sidebarMode');
  if (body.template !== undefined) out.template = pick(body.template, TEMPLATE_IDS, 'template');

  if (body.background !== undefined) {
    const b = body.background;
    if (!b || typeof b !== 'object' || Array.isArray(b)) throw new HttpError(400, 'Недопустимые настройки фона');
    rejectUnknownFields(b, ['type', 'value', 'brightness', 'blur', 'opacity', 'fit', 'position']);
    const bgPatch = {};
    if (b.type !== undefined) bgPatch.type = pick(b.type, BACKGROUND_TYPES, 'background.type');
    if (b.fit !== undefined) bgPatch.fit = pick(b.fit, BACKGROUND_FITS, 'background.fit');
    if (b.position !== undefined) bgPatch.position = pick(b.position, BACKGROUND_POSITIONS, 'background.position');
    if (b.value !== undefined) {
      if (typeof b.value !== 'string') throw new HttpError(400, 'Недопустимое значение фона');
      const v = b.value.trim();
      const targetType = bgPatch.type || 'builtin';
      if (targetType === 'solid') {
        if (!isSafeHexColor(v)) throw new HttpError(400, 'Укажите корректный HEX-цвет (#RRGGBB)');
        bgPatch.value = v.toLowerCase();
      } else if (targetType === 'gradient') {
        if (!GRADIENT_PRESETS.includes(v)) throw new HttpError(400, 'Неизвестный градиент');
        bgPatch.value = v;
      } else if (targetType === 'builtin') {
        if (!BUILTIN_BACKGROUNDS.includes(v)) throw new HttpError(400, 'Неизвестный встроенный фон');
        bgPatch.value = v;
      } else if (targetType === 'custom') {
        bgPatch.value = 'custom';
      } else {
        bgPatch.value = 'default';
      }
    }
    if (b.brightness !== undefined) {
      const n = Number(b.brightness);
      if (!Number.isFinite(n) || n < 60 || n > 140) throw new HttpError(400, 'Яркость должна быть от 60 до 140');
      bgPatch.brightness = Math.round(n);
    }
    if (b.blur !== undefined) {
      const n = Number(b.blur);
      if (!Number.isFinite(n) || n < 0 || n > 16) throw new HttpError(400, 'Размытие должно быть от 0 до 16');
      bgPatch.blur = Math.round(n);
    }
    if (b.opacity !== undefined) {
      const n = Number(b.opacity);
      if (!Number.isFinite(n) || n < 10 || n > 100) throw new HttpError(400, 'Прозрачность должна быть от 10 до 100');
      bgPatch.opacity = Math.round(n);
    }
    out.background = bgPatch;
  }

  if (body.navigation !== undefined) {
    const n = body.navigation;
    if (!n || typeof n !== 'object' || Array.isArray(n)) throw new HttpError(400, 'Недопустимые настройки навигации');
    rejectUnknownFields(n, ['order', 'hidden', 'pinned', 'favorites', 'collapsedGroups']);
    const navPatch = {};
    if (n.order !== undefined) {
      if (!Array.isArray(n.order) || n.order.some(v => !NAV_SECTION_IDS.includes(v))) throw new HttpError(400, 'Некорректный порядок разделов меню');
      navPatch.order = [...new Set([...n.order, ...NAV_SECTION_IDS])];
    }
    if (n.hidden !== undefined) {
      if (!Array.isArray(n.hidden) || n.hidden.some(v => !NAV_SECTION_IDS.includes(v))) throw new HttpError(400, 'Некорректный список скрытых разделов');
      navPatch.hidden = [...new Set(n.hidden.filter(v => !LOCKED_NAV_SECTIONS.includes(v)))];
    }
    if (n.pinned !== undefined) {
      if (!Array.isArray(n.pinned) || n.pinned.some(v => !NAV_SECTION_IDS.includes(v))) throw new HttpError(400, 'Некорректный список закреплённых разделов');
      navPatch.pinned = [...new Set(n.pinned)];
    }
    if (n.favorites !== undefined) {
      if (!Array.isArray(n.favorites) || n.favorites.length > 6) throw new HttpError(400, 'Максимум 6 избранных разделов');
      navPatch.favorites = n.favorites.map(f => {
        const view = typeof f === 'string' ? f : f?.view;
        if (!NAV_SECTION_IDS.includes(view)) throw new HttpError(400, 'Некорректный раздел в избранном');
        return { view, label: typeof f === 'object' ? sanitizeLabel(f.label, 32) : '' };
      });
    }
    if (n.collapsedGroups !== undefined) {
      if (!Array.isArray(n.collapsedGroups) || n.collapsedGroups.some(g => !['favorites', 'shortcuts', 'workspace'].includes(g))) {
        throw new HttpError(400, 'Некорректная группа навигации');
      }
      navPatch.collapsedGroups = [...new Set(n.collapsedGroups)];
    }
    out.navigation = navPatch;
  }

  if (body.dashboardLayout !== undefined) {
    const dl = body.dashboardLayout;
    if (!dl || typeof dl !== 'object' || Array.isArray(dl)) throw new HttpError(400, 'Недопустимый макет обзора');
    rejectUnknownFields(dl, ['widgets']);
    if (!Array.isArray(dl.widgets)) throw new HttpError(400, 'Ожидается массив виджетов');
    const seen = new Set();
    const widgets = [];
    for (const w of dl.widgets) {
      if (!w || typeof w !== 'object') throw new HttpError(400, 'Некорректный виджет');
      rejectUnknownFields(w, ['id', 'visible', 'size']);
      const id = pick(w.id, WIDGET_IDS, 'widget.id');
      if (seen.has(id)) continue;
      seen.add(id);
      widgets.push({
        id,
        visible: w.visible === undefined ? true : bool(w.visible, 'widget.visible'),
        size: w.size === undefined ? 'md' : pick(w.size, WIDGET_SIZES, 'widget.size'),
      });
    }
    for (const id of WIDGET_IDS) {
      if (!seen.has(id)) widgets.push({ id, visible: false, size: 'md' });
    }
    out.dashboardLayout = { widgets };
  }

  if (body.shortcuts !== undefined) {
    if (!Array.isArray(body.shortcuts) || body.shortcuts.length > 8) throw new HttpError(400, 'Максимум 8 личных ярлыков');
    out.shortcuts = body.shortcuts.map((sc, idx) => {
      if (!sc || typeof sc !== 'object') throw new HttpError(400, 'Некорректный ярлык');
      rejectUnknownFields(sc, ['id', 'label', 'target']);
      const target = pick(sc.target, SHORTCUT_TARGETS, 'shortcut.target');
      const label = sanitizeLabel(sc.label, 40);
      if (!label) throw new HttpError(400, 'Укажите название ярлыка');
      return { id: sanitizeLabel(sc.id || `sc-${idx + 1}`, 48) || `sc-${idx + 1}`, label, target };
    });
  }

  if (body.preferences !== undefined) {
    out.preferences = validatePreferencePatch(body.preferences);
  }

  return out;
}

/** Detects the image type from its first bytes; SVG and anything else is refused (no script-capable formats). */
export function detectAvatarMime(buf) {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

export function registerSettingsRoutes(route, workDb, db, cfg = null) {
  const bgSubdir = () => {
    const base = cfg?.uploadsDir || (cfg?.dataRoot ? path.join(cfg.dataRoot, 'uploads') : null);
    if (!base) return null;
    const dir = path.join(base, 'workspace-backgrounds');
    ensurePrivateDir(dir);
    return dir;
  };
  const bgSubkey = () => (cfg?.dataKey ? deriveSubkey(cfg.dataKey, 'workspace-bg-encryption-v1') : null);
  const safeBgPath = (storageKey) => {
    const dir = bgSubdir();
    if (!dir || !storageKey || !/^[0-9a-f-]{36}\.enc$/i.test(String(storageKey))) return null;
    const resolved = path.resolve(dir, String(storageKey));
    return resolved.startsWith(path.resolve(dir) + path.sep) ? resolved : null;
  };
  const deleteBackgroundStorageFile = (storageKey) => {
    try {
      const p = safeBgPath(storageKey);
      if (p && fs.existsSync(p)) fs.unlinkSync(p);
    } catch { /* non-fatal cleanup */ }
  };
  const deleteUserBackground = (userId) => {
    try {
      const cur = workDb.get('SELECT storage_key FROM user_workspace_backgrounds WHERE user_id = ?', userId);
      if (cur?.storage_key) deleteBackgroundStorageFile(cur.storage_key);
      workDb.run('DELETE FROM user_workspace_backgrounds WHERE user_id = ?', userId);
    } catch {
      try { workDb.run('DELETE FROM user_workspace_backgrounds WHERE user_id = ?', userId); } catch { /* ignore */ }
    }
  };
  const writeEncryptedBackground = (buf) => {
    const dir = bgSubdir();
    const key = bgSubkey();
    if (!dir || !key) return null;
    const uuid = randomUuid();
    const storageKey = `${uuid}.enc`;
    const target = path.resolve(dir, storageKey);
    const { iv, tag, encrypted } = encryptBuffer(buf, key, uuid);
    const packed = Buffer.concat([Buffer.from('SWB1', 'ascii'), iv, tag, encrypted]);
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, packed, { mode: 0o600 });
    fs.renameSync(tmp, target);
    hardenFilePermissions(target);
    return storageKey;
  };
  const readEncryptedBackground = (storageKey) => {
    const target = safeBgPath(storageKey);
    const key = bgSubkey();
    if (!target || !key || !fs.existsSync(target)) return null;
    const packed = fs.readFileSync(target);
    if (packed.length < 32 || packed.subarray(0, 4).toString('ascii') !== 'SWB1') return null;
    const uuid = String(storageKey).replace(/\.enc$/i, '');
    const iv = packed.subarray(4, 16);
    const tag = packed.subarray(16, 32);
    const encrypted = packed.subarray(32);
    return decryptBuffer(encrypted, iv, tag, key, uuid);
  };
  function readRawPrefsJson(userId) {
    let row;
    try { row = workDb.get('SELECT prefs_json FROM user_preferences WHERE user_id = ?', userId); } catch { row = null; }
    let parsed = {};
    try { parsed = row?.prefs_json ? JSON.parse(row.prefs_json) : {}; } catch { parsed = {}; }
    return { parsed, stored: Boolean(row) };
  }

  /** One query: the normalized settings and whether the user has saved any yet. */
  function readPrefsRow(userId) {
    const { parsed, stored } = readRawPrefsJson(userId);
    return { preferences: normalizePreferences(parsed), stored };
  }
  const readPrefs = userId => readPrefsRow(userId).preferences;

  function backgroundVersion(userId) {
    try { return Number(workDb.get('SELECT version FROM user_workspace_backgrounds WHERE user_id = ?', userId)?.version || 0); } catch { return 0; }
  }

  /** Same result from a users row that was joined with user_preferences (columns prefs_json, prefs_user_id). */
  function prefsFromRow(row) {
    let parsed = {};
    try { parsed = row?.prefs_json ? JSON.parse(row.prefs_json) : {}; } catch { parsed = {}; }
    const bgVer = Number(row?.bg_version || 0);
    return {
      preferences: normalizePreferences(parsed),
      workspaceConfig: normalizeWorkspaceConfig(parsed, { bgVersion: bgVer }),
      backgroundVersion: bgVer,
      stored: Boolean(row?.prefs_user_id),
    };
  }

  function avatarVersion(userId) {
    try { return Number(workDb.get('SELECT version FROM user_avatars WHERE user_id = ?', userId)?.version || 0); } catch { return 0; }
  }

  function hasStoredPrefs(userId) {
    try { return Boolean(workDb.get('SELECT user_id FROM user_preferences WHERE user_id = ?', userId)); } catch { return false; }
  }

  function saveUserPrefsDocument(userId, doc) {
    const json = JSON.stringify(doc);
    const nowSql = utcNowSql();
    workDb.tx(() => {
      if (workDb.get('SELECT user_id FROM user_preferences WHERE user_id = ?', userId)) {
        workDb.run('UPDATE user_preferences SET prefs_json = ?, updated_at = ? WHERE user_id = ?', json, nowSql, userId);
      } else {
        workDb.run('INSERT INTO user_preferences (user_id, prefs_json, updated_at) VALUES (?, ?, ?)', userId, json, nowSql);
      }
    });
    return nowSql;
  }

  route('GET', '/api/me/preferences', {}, ({ user }) => ({ preferences: readPrefs(user.id), stored: hasStoredPrefs(user.id), avatarVersion: avatarVersion(user.id) }));

  route('PUT', '/api/me/preferences', { maxBodyBytes: 16 * 1024 }, ({ user, body }) => {
    const patch = validatePreferencePatch(body);
    const { parsed } = readRawPrefsJson(user.id);
    const cur = normalizePreferences(parsed);
    const nextPrefs = normalizePreferences({
      ...cur,
      ...patch,
      dashboard: { ...cur.dashboard, ...(patch.dashboard || {}) },
      workspace: { ...cur.workspace, ...(patch.workspace || {}) },
    });
    const doc = { ...nextPrefs };
    if (parsed.workspaceConfig || patch.dashboard) {
      const nextWs = normalizeWorkspaceConfig(parsed, { bgVersion: backgroundVersion(user.id) });
      if (patch.dashboard) {
        const dashMap = { stats: 'stats', projects: 'projects', deadlines: 'overdue_tasks', team: 'team_presence' };
        for (const [dk, wid] of Object.entries(dashMap)) {
          if (patch.dashboard[dk] === undefined) continue;
          const item = nextWs.dashboardLayout.widgets.find(w => w.id === wid);
          if (item) item.visible = patch.dashboard[dk];
        }
      }
      doc.workspaceConfig = nextWs;
    }
    saveUserPrefsDocument(user.id, doc);
    return { preferences: nextPrefs };
  });

  // Upload or replace the profile photo. The client sends a square image already scaled down (base64).
  route('PUT', '/api/me/avatar', { maxBodyBytes: 400 * 1024 }, ({ user, body, ip, userAgent }) => {
    rejectUnknownFields(body, ['image']);
    const raw = typeof body.image === 'string' ? body.image.replace(/^data:image\/(png|jpeg|webp);base64,/, '') : '';
    if (!raw || !/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) throw new HttpError(400, 'Загрузите изображение PNG, JPEG или WebP');
    const buf = Buffer.from(raw, 'base64');
    if (!buf.length || buf.length > AVATAR_MAX_BYTES) throw new HttpError(413, 'Фото слишком большое: максимум 256 КБ');
    const mime = detectAvatarMime(buf);
    if (!mime) throw new HttpError(400, 'Загрузите изображение PNG, JPEG или WebP');
    const data = buf.toString('base64');
    const nowSql = utcNowSql();
    let version = 1;
    workDb.tx(() => {
      const cur = workDb.get('SELECT version FROM user_avatars WHERE user_id = ?', user.id);
      if (cur) {
        version = Number(cur.version || 0) + 1;
        workDb.run('UPDATE user_avatars SET mime = ?, data_b64 = ?, version = ?, updated_at = ? WHERE user_id = ?', mime, data, version, nowSql, user.id);
      } else {
        workDb.run('INSERT INTO user_avatars (user_id, mime, data_b64, version, updated_at) VALUES (?, ?, ?, ?, ?)', user.id, mime, data, version, nowSql);
      }
    });
    db.appendAuditLog({
      actorUserId: user.id, actorRole: user.access, action: 'profile.avatar_update', targetType: 'user', targetId: user.id,
      status: 'success', ipAddress: ip, userAgent, details: { bytes: buf.length, mime },
    });
    return { avatarVersion: version };
  });

  route('DELETE', '/api/me/avatar', {}, ({ user, ip, userAgent }) => {
    workDb.run('DELETE FROM user_avatars WHERE user_id = ?', user.id);
    db.appendAuditLog({
      actorUserId: user.id, actorRole: user.access, action: 'profile.avatar_remove', targetType: 'user', targetId: user.id,
      status: 'success', ipAddress: ip, userAgent,
    });
    return { avatarVersion: 0 };
  });

  // Personal workspace background image (strictly private to `user.id`, raster only, SVG refused).
  // Stored AES-256-GCM encrypted inside `cfg.uploadsDir/workspace-backgrounds/` (never bloated in MariaDB).
  route('PUT', '/api/me/background', { maxBodyBytes: 3200 * 1024 }, ({ user, body, ip, userAgent }) => {
    rejectUnknownFields(body, ['image', 'width', 'height']);
    const raw = typeof body.image === 'string' ? body.image.replace(/^data:image\/(png|jpeg|webp);base64,/, '') : '';
    if (!raw || !/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) throw new HttpError(400, 'Загрузите изображение PNG, JPEG или WebP');
    const buf = Buffer.from(raw, 'base64');
    if (!buf.length || buf.length > BACKGROUND_MAX_BYTES) throw new HttpError(413, 'Изображение слишком большое: максимум 2 МБ');
    const mime = detectAvatarMime(buf);
    if (!mime) throw new HttpError(400, 'Поддерживаются только изображения PNG, JPEG или WebP');
    const width = clampInt(body.width, 0, 3840, 0);
    const height = clampInt(body.height, 0, 2160, 0);
    const storageKey = writeEncryptedBackground(buf);
    const fallbackData = storageKey ? '' : buf.toString('base64');
    const nowSql = utcNowSql();
    let version = 1;
    let prevStorageKey = null;
    workDb.tx(() => {
      const cur = workDb.get('SELECT version, storage_key FROM user_workspace_backgrounds WHERE user_id = ?', user.id);
      if (cur) {
        version = Number(cur.version || 0) + 1;
        prevStorageKey = cur.storage_key || null;
        workDb.run(
          'UPDATE user_workspace_backgrounds SET mime = ?, data_b64 = ?, storage_key = ?, width = ?, height = ?, size_bytes = ?, version = ?, updated_at = ? WHERE user_id = ?',
          mime, fallbackData, storageKey, width, height, buf.length, version, nowSql, user.id
        );
      } else {
        workDb.run(
          'INSERT INTO user_workspace_backgrounds (user_id, mime, data_b64, storage_key, width, height, size_bytes, version, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          user.id, mime, fallbackData, storageKey, width, height, buf.length, version, nowSql
        );
      }
    });
    if (prevStorageKey && prevStorageKey !== storageKey) deleteBackgroundStorageFile(prevStorageKey);
    const { parsed } = readRawPrefsJson(user.id);
    const nextPrefs = normalizePreferences(parsed);
    const nextWs = normalizeWorkspaceConfig(parsed, { bgVersion: version });
    nextWs.background = { ...nextWs.background, type: 'custom', value: 'custom', version };
    saveUserPrefsDocument(user.id, { ...nextPrefs, workspaceConfig: nextWs });
    db.appendAuditLog({
      actorUserId: user.id, actorRole: user.access, action: 'workspace.background_upload', targetType: 'user', targetId: user.id,
      status: 'success', ipAddress: ip, userAgent, details: { bytes: buf.length, mime, width, height, storedOnDisk: Boolean(storageKey) },
    });
    return { backgroundVersion: version, background: nextWs.background, storedOnDisk: Boolean(storageKey) };
  });

  route('DELETE', '/api/me/background', {}, ({ user, ip, userAgent }) => {
    deleteUserBackground(user.id);
    const { parsed } = readRawPrefsJson(user.id);
    const nextPrefs = normalizePreferences(parsed);
    const nextWs = normalizeWorkspaceConfig(parsed, { bgVersion: 0 });
    if (nextWs.background.type === 'custom') nextWs.background = { ...nextWs.background, type: 'default', value: 'default', version: 0 };
    saveUserPrefsDocument(user.id, { ...nextPrefs, workspaceConfig: nextWs });
    db.appendAuditLog({
      actorUserId: user.id, actorRole: user.access, action: 'workspace.background_remove', targetType: 'user', targetId: user.id,
      status: 'success', ipAddress: ip, userAgent,
    });
    return { backgroundVersion: 0, background: nextWs.background };
  });

  route('GET', '/api/me/background', {}, ({ res, user }) => {
    let row = null;
    try {
      row = workDb.get('SELECT mime, data_b64, storage_key, version FROM user_workspace_backgrounds WHERE user_id = ?', user.id);
    } catch {
      row = workDb.get('SELECT mime, data_b64, version FROM user_workspace_backgrounds WHERE user_id = ?', user.id);
    }
    if (!row) throw new HttpError(404, 'Фон не найден');
    let buf = null;
    if (row.storage_key) {
      buf = readEncryptedBackground(row.storage_key);
    }
    if (!buf && row.data_b64) {
      buf = Buffer.from(row.data_b64, 'base64');
    }
    if (!buf || !buf.length) throw new HttpError(404, 'Фон не найден');
    const mime = detectAvatarMime(buf);
    if (!mime) throw new HttpError(404, 'Фон не найден');
    res.writeHead(200, {
      'Content-Type': mime,
      'Content-Length': buf.length,
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=86400',
    });
    res.end(buf);
    return RAW_RESPONSE;
  });

  // Profile photos are visible to signed-in users only (names and initials are already shown to colleagues).
  route('GET', '/api/users/:id/avatar', {}, ({ res, params }) => {
    const id = Number(params.id);
    if (!Number.isInteger(id) || id <= 0) throw new HttpError(404, 'Фото не найдено');
    const row = workDb.get('SELECT mime, data_b64, version FROM user_avatars WHERE user_id = ?', id);
    if (!row) throw new HttpError(404, 'Фото не найдено');
    const buf = Buffer.from(row.data_b64, 'base64');
    const mime = detectAvatarMime(buf);
    if (!mime) throw new HttpError(404, 'Фото не найдено');
    res.writeHead(200, {
      'Content-Type': mime,
      'Content-Length': buf.length,
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=86400',
    });
    res.end(buf);
    return RAW_RESPONSE;
  });

  return {
    readPrefs,
    readPrefsRow,
    readRawPrefsJson,
    saveUserPrefsDocument,
    backgroundVersion,
    deleteUserBackground,
    prefsFromRow,
  };
}
