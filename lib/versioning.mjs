/**
 * SmartTech PM & Mail Bebest Release Versioning Policy
 *
 * - Starting from v2.6, public release versions use strictly two numeric parts:
 *   2.6 -> 2.7 -> 2.8 -> 2.9 -> 3.0 -> ... (minor component bounded to 0..9).
 * - Public UI display always renders two parts (e.g., 2.5.2 -> 2.5, 2.6.0 -> 2.6, 3.0.0 -> 3.0).
 * - Historical three-part releases (0.x, 1.x, 2.0.0..2.5.x) remain fully supported for
 *   full-component numeric comparison, backups, upgrades, and rollbacks.
 * - Technical 3-part SemVer (e.g., 2.6.0 for npm package metadata) is derived via toTechnicalVersion().
 */

export const TWO_PART_VERSION_RE = /^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/;
export const HISTORICAL_STABLE_RE = /^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/;
export const SUPPORTED_VERSION_RE = /^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})(?:\.(0|[1-9]\d{0,7}))?$/;
export const TWO_PART_POLICY_RE = /^(?:[2-9]|[1-9]\d{1,7})\.[0-9]$/;
export const THREE_DIGIT_POLICY_RE = /^(?:[2-9]|[1-9]\d{1,7})\.[0-9]\.[0-9]$/;
export const VERSIONING_POLICY = Object.freeze({
  scheme: 'two-part-0-9',
  effectiveFrom: '2.6',
  minorMin: 0,
  minorMax: 9,
  displayParts: 2,
  legacyThreePartScheme: 'three-digit-0-9',
  legacyCompatibleThrough: '2.5.x',
});

export function stripVersionPrefix(raw) {
  const s = String(raw ?? '').trim();
  return s.startsWith('v') || s.startsWith('V') ? s.slice(1) : s;
}

export function parseVersion(raw) {
  const normalized = stripVersionPrefix(raw);
  if (!SUPPORTED_VERSION_RE.test(normalized)) return null;
  const segments = normalized.split('.').map(Number);
  const parts = segments.length;
  const [major, minor] = segments;
  const hasPatch = parts === 3;
  const patch = hasPatch ? segments[2] : 0;
  const isLegacy = major < 2;
  const isTwoPart = parts === 2;
  const policyCompliant = isLegacy
    ? true
    : (minor >= 0 && minor <= 9 && (!hasPatch || (patch >= 0 && patch <= 9)));
  const display = `${major}.${minor}`;
  const technical = hasPatch ? normalized : `${display}.0`;
  return {
    major,
    minor,
    patch,
    parts,
    hasPatch,
    normalized,
    display,
    technical,
    tag: `v${normalized}`,
    displayTag: `v${display}`,
    isLegacy,
    isTwoPart,
    policyCompliant,
  };
}

export function formatDisplayVersion(raw) {
  const s = stripVersionPrefix(raw);
  if (!s) return '';
  const parsed = parseVersion(s);
  if (parsed) return parsed.display;
  const m = /^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})(?:\.\d+)*(?:-[0-9A-Za-z.-]+)?$/.exec(s);
  return m ? `${m[1]}.${m[2]}` : s;
}

export function formatDisplayTag(raw) {
  const d = formatDisplayVersion(raw);
  return d ? `v${d}` : '';
}

export function toTechnicalVersion(raw) {
  const parsed = parseVersion(raw);
  if (!parsed) throw new Error(`Invalid release version: ${String(raw ?? '')}`);
  return parsed.technical;
}

export function isHistoricalVersion(raw) {
  const parsed = parseVersion(raw);
  return Boolean(parsed && parsed.isLegacy);
}

export function isPolicyCompliantVersion(raw) {
  const parsed = parseVersion(raw);
  return Boolean(parsed && !parsed.isLegacy && parsed.policyCompliant);
}

export function isTwoPartPolicyVersion(raw) {
  const parsed = parseVersion(raw);
  return Boolean(
    parsed
    && parsed.isTwoPart
    && !parsed.isLegacy
    && parsed.policyCompliant
    && (parsed.major > 2 || parsed.minor >= 6)
  );
}

export function isSupportedReleaseVersion(raw) {
  const parsed = parseVersion(raw);
  return Boolean(parsed && parsed.policyCompliant);
}

export function assertValidReleaseVersion(raw, { requireV2Policy = false, requireTwoPart = false } = {}) {
  const parsed = parseVersion(raw);
  if (!parsed) {
    throw new Error(`Invalid release version: ${String(raw ?? '')}`);
  }
  if (requireV2Policy && parsed.isLegacy) {
    throw new Error(`Release version must be >= 2.0 under v2 policy: ${parsed.normalized}`);
  }
  if (!parsed.policyCompliant) {
    throw new Error(`Version ${parsed.normalized} violates SmartTech PM versioning policy (minor must be 0..9 for v2+)`);
  }
  if (requireTwoPart && !isTwoPartPolicyVersion(parsed.normalized)) {
    throw new Error(`Release version must use two-part 0-9 format from 2.6 onward: ${parsed.normalized}`);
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
 * Compute the next two-part release under SmartTech PM's 0-9 carry policy:
 *   2.5.2 -> 2.6, 2.6 -> 2.7, 2.8 -> 2.9, 2.9 -> 3.0, 2.9.9 -> 3.0, 3.9 -> 4.0.
 * Legacy v1.x transitions directly to 2.0.
 */
export function nextReleaseVersion(current) {
  const p = parseVersion(current);
  if (!p) throw new Error(`Invalid version: ${String(current ?? '')}`);
  if (p.isLegacy) return '2.0';
  if (!p.policyCompliant) {
    throw new Error(`Cannot step from non-compliant version ${p.normalized}`);
  }
  if (p.minor < 9) return `${p.major}.${p.minor + 1}`;
  return `${p.major + 1}.0`;
}

export const nextPatchVersion = nextReleaseVersion;
export const nextMinorVersion = nextReleaseVersion;

/** Compute the next major release: 2.x -> 3.0. */
export function nextMajorVersion(current) {
  const p = parseVersion(current);
  if (!p) throw new Error(`Invalid version: ${String(current ?? '')}`);
  if (p.isLegacy) return '2.0';
  return `${p.major + 1}.0`;
}
