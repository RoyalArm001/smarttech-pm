function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Resolves mentioned user IDs while respecting explicitly selected employee IDs.
 * Prevents duplicate employees sharing a display name from being spuriously added
 * when the author selected a specific employee ID via autocomplete.
 */
export function resolveExplicitAndTextMentions({
  candidates = [],
  text = '',
  actorUserId = null,
  explicitIds = [],
  canAccess = () => true,
  allowEmail = true,
  allowFirstName = false,
  max = Infinity,
} = {}) {
  const actorId = Number(actorUserId || 0);
  const explicitList = [];
  const seenExplicit = new Set();
  for (const rawId of Array.isArray(explicitIds) ? explicitIds : []) {
    const id = Number(rawId);
    if (Number.isInteger(id) && id > 0 && id !== actorId && !seenExplicit.has(id)) {
      seenExplicit.add(id);
      explicitList.push(id);
    }
  }

  const rawText = String(text || '');
  if ((!rawText || !rawText.includes('@')) && !explicitList.length) return [];

  const byId = new Map();
  for (const u of candidates) {
    const uid = Number(u?.id);
    if (uid > 0 && uid !== actorId) byId.set(uid, u);
  }

  const resolvedIds = [];
  const resolvedSet = new Set();
  const blockedFullNames = new Set();
  const explicitUsers = [];

  for (const id of explicitList) {
    if (resolvedIds.length >= max) break;
    const u = byId.get(id);
    if (u && canAccess(u)) {
      resolvedIds.push(id);
      resolvedSet.add(id);
      explicitUsers.push(u);
      const fullName = String(u.name || '').trim().toLowerCase();
      if (fullName.length >= 3) blockedFullNames.add(fullName);
    }
  }

  if (!rawText.includes('@') || resolvedIds.length >= max) {
    return resolvedIds;
  }

  // Consume one matching @FullName occurrence per explicitly selected employee from a lowercase copy
  // so first-name or homonym fallback cannot pull in a different employee with the same name.
  let remainingLower = rawText.toLowerCase();
  const explicitNamesDesc = explicitUsers
    .map(u => String(u.name || '').trim().toLowerCase())
    .filter(n => n.length >= 3)
    .sort((a, b) => b.length - a.length);
  for (const fullName of explicitNamesDesc) {
    const needle = `@${fullName}`;
    const reOne = new RegExp(`${escapeRegExp(needle)}(?![\\p{L}\\p{N}_-])`, 'iu');
    remainingLower = remainingLower.replace(reOne, ' ');
  }

  for (const u of candidates) {
    if (resolvedIds.length >= max) break;
    const uid = Number(u?.id);
    if (!uid || uid === actorId || resolvedSet.has(uid)) continue;

    let hit = false;
    if (remainingLower.includes('@')) {
      const email = String(u.email || '').trim().toLowerCase();
      const emailLocal = email.split('@')[0];
      const fullName = String(u.name || '').trim().toLowerCase();
      const firstName = fullName.split(/\s+/)[0] || '';

      if (allowEmail && email) {
        if (remainingLower.includes(`@${email}`)) hit = true;
        else if (emailLocal && emailLocal.length >= 3) {
          hit = new RegExp(`@${escapeRegExp(emailLocal)}(?![\\p{L}\\p{N}._-])`, 'iu').test(remainingLower);
        }
      }
      if (!hit && fullName && fullName.length >= 3 && !blockedFullNames.has(fullName)) {
        hit = new RegExp(`@${escapeRegExp(fullName)}(?![\\p{L}\\p{N}_-])`, 'iu').test(remainingLower);
      }
      if (!hit && allowFirstName && firstName && firstName.length >= 3) {
        hit = new RegExp(`@${escapeRegExp(firstName)}(?![\\p{L}\\p{N}_-])`, 'iu').test(remainingLower);
      }
    }

    if (hit && canAccess(u)) {
      resolvedIds.push(uid);
      resolvedSet.add(uid);
    }
  }

  return resolvedIds;
}
