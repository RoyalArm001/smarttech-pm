/**
 * SmartTech PM Release Versioning Policy (introduced in v2.0.0)
 *
 * - Starting from v2.0.0, minor and patch components strictly range from 0 to 9:
 *   v2.0.0 -> v2.0.1 -> ... -> v2.0.8 -> v2.0.9 -> v2.1.0 -> ... -> v2.9.9 -> v3.0.0
 * - Historical v0.x and v1.x releases (including v1.10.0 .. v1.10.9) remain fully supported
 *   for version parsing, comparison, backup/migration compatibility, and upgrades.
 */

export const HISTORICAL_STABLE_RE = /^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/;
export const THREE_DIGIT_POLICY_RE = /^(?:[2-9]|[1-9]\d{1,7})\.[0-9]\.[0-9]$/;
export const VERSIONING_POLICY = Object.freeze({
  scheme: 'three-digit-0-9',
  effectiveFrom: '2.0.0',
  minorMin: 0,
  minorMax: 9,
  patchMin: 0,
  patchMax: 9,
  legacyCompatibleThrough: '1.x',
});

export function stripVersionPrefix(raw) {
  const s = String(raw ?? '').trim();
  return s.startsWith('v') || s.startsWith('V') ? s.slice(1) : s;
}

export function parseVersion(raw) {
  const normalized = stripVersionPrefix(raw);
  if (!HISTORICAL_STABLE_RE.test(normalized)) return null;
  const [major, minor, patch] = normalized.split('.').map(Number);
  const isLegacy = major < 2;
  const policyCompliant = isLegacy
    ? true
    : (minor >= 0 && minor <= 9 && patch >= 0 && patch <= 9);
  return {
    major,
    minor,
    patch,
    normalized,
    tag: `v${normalized}`,
    isLegacy,
    policyCompliant,
  };
}

export function isHistoricalVersion(raw) {
  const parsed = parseVersion(raw);
  return Boolean(parsed && parsed.isLegacy);
}

export function isPolicyCompliantVersion(raw) {
  const parsed = parseVersion(raw);
  return Boolean(parsed && !parsed.isLegacy && parsed.policyCompliant);
}

export function isSupportedReleaseVersion(raw) {
  const parsed = parseVersion(raw);
  return Boolean(parsed && parsed.policyCompliant);
}

export function assertValidReleaseVersion(raw, { requireV2Policy = false } = {}) {
  const parsed = parseVersion(raw);
  if (!parsed) {
    throw new Error(`Invalid release version: ${String(raw ?? '')}`);
  }
  if (requireV2Policy && parsed.isLegacy) {
    throw new Error(`Release version must be >= 2.0.0 under v2 three-digit policy: ${parsed.normalized}`);
  }
  if (!parsed.policyCompliant) {
    throw new Error(`Version ${parsed.normalized} violates SmartTech PM three-digit policy (minor and patch must be 0..9 for v2.0.0+)`);
  }
  return parsed;
}

export function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) throw new Error('Invalid stable version');
  if (pa.major !== pb.major) return Math.sign(pa.major - pb.major);
  if (pa.minor !== pb.minor) return Math.sign(pa.minor - pb.minor);
  if (pa.patch !== pb.patch) return Math.sign(pa.patch - pb.patch);
  return 0;
}

/**
 * Compute the next patch release under SmartTech PM's 0-9 carry policy:
 *   2.0.0 -> 2.0.1, 2.0.8 -> 2.0.9, 2.0.9 -> 2.1.0,
 *   2.1.9 -> 2.2.0, 2.9.8 -> 2.9.9, 2.9.9 -> 3.0.0.
 * Legacy v1.x transitions directly to 2.0.0.
 */
export function nextPatchVersion(current) {
  const p = parseVersion(current);
  if (!p) throw new Error(`Invalid version: ${String(current ?? '')}`);
  if (p.isLegacy) return '2.0.0';
  if (!p.policyCompliant) {
    throw new Error(`Cannot step from non-compliant version ${p.normalized}`);
  }
  if (p.patch < 9) return `${p.major}.${p.minor}.${p.patch + 1}`;
  if (p.minor < 9) return `${p.major}.${p.minor + 1}.0`;
  return `${p.major + 1}.0.0`;
}

/**
 * Compute the next minor release under SmartTech PM's 0-9 carry policy:
 *   2.0.x -> 2.1.0, 2.8.x -> 2.9.0, 2.9.x -> 3.0.0.
 */
export function nextMinorVersion(current) {
  const p = parseVersion(current);
  if (!p) throw new Error(`Invalid version: ${String(current ?? '')}`);
  if (p.isLegacy) return '2.0.0';
  if (!p.policyCompliant) {
    throw new Error(`Cannot step from non-compliant version ${p.normalized}`);
  }
  if (p.minor < 9) return `${p.major}.${p.minor + 1}.0`;
  return `${p.major + 1}.0.0`;
}

/** Compute the next major release: 2.x.y -> 3.0.0. */
export function nextMajorVersion(current) {
  const p = parseVersion(current);
  if (!p) throw new Error(`Invalid version: ${String(current ?? '')}`);
  if (p.isLegacy) return '2.0.0';
  return `${p.major + 1}.0.0`;
}
