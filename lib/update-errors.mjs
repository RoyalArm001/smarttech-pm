const transientCodes = new Set([
  'EAI_AGAIN', 'ENOTFOUND', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT',
  'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET', 'TimeoutError',
]);

// Never expose raw fetch causes: URLs can contain signed asset query strings or tokens.
export function networkFailure(error) {
  const pending = [error];
  const seen = new Set();
  const codes = [];
  while (pending.length && seen.size < 20) {
    const item = pending.shift();
    if (!item || typeof item !== 'object' || seen.has(item)) continue;
    seen.add(item);
    const code = String(item.code || item.name || '');
    if (/^[A-Za-z][A-Za-z0-9_]{1,60}$/.test(code) && !['Error', 'TypeError', 'AggregateError'].includes(code)) codes.push(code);
    if (item.cause) pending.push(item.cause);
    if (Array.isArray(item.errors)) pending.push(...item.errors);
  }
  return { codes: [...new Set(codes)], retryable: codes.length > 0 && codes.every(c => transientCodes.has(c)) };
}

export function isReleaseQuarantined(failure, release) {
  if (!failure || failure.version !== release?.version || failure.digest !== release?.digest) return false;
  if (failure.retryable === true && failure.phase === 'downloading') return false;
  // Older workers quarantined the release even when fetch never produced any bytes.
  if ((!failure.phase || failure.phase === 'downloading') && failure.reason === 'fetch failed') return false;
  return true;
}
