// Pure zero-dependency RFC 5322 / RFC 2047 / MIME parser & strict email HTML sanitizer for Webmail.

const SAFE_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

function decodeBytesWithCharset(buf, charset = 'utf-8') {
  const cs = String(charset || 'utf-8').trim().toLowerCase().replace(/^"|"$/g, '');
  const map = {
    utf8: 'utf-8',
    'utf-8': 'utf-8',
    ascii: 'ascii',
    'us-ascii': 'ascii',
    latin1: 'iso-8859-1',
    'iso-8859-1': 'iso-8859-1',
    'cp1251': 'windows-1251',
    'win-1251': 'windows-1251',
    'windows-1251': 'windows-1251',
    'koi8-r': 'koi8-r',
    'koi8-u': 'koi8-u',
  };
  const target = map[cs] || cs;
  try {
    return new TextDecoder(target, { fatal: false }).decode(buf);
  } catch {
    return buf.toString('utf8');
  }
}

function decodeQuotedPrintableBytes(rawStr) {
  const cleaned = String(rawStr || '').replace(/=\r?\n/g, '');
  const bytes = [];
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (ch === '=' && /^[0-9a-f]{2}$/i.test(cleaned.slice(i + 1, i + 3))) {
      bytes.push(parseInt(cleaned.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      const code = cleaned.charCodeAt(i);
      if (code < 128) bytes.push(code);
      else {
        for (const b of Buffer.from(cleaned[i], 'utf8')) bytes.push(b);
      }
    }
  }
  return Buffer.from(bytes);
}

/** Decodes RFC 2047 encoded words (=?UTF-8?B?...?= / =?charset?Q?...?=). */
export function decodeHeaderWords(raw) {
  const s = String(raw || '');
  if (!s.includes('=?')) return s.trim();
  // Remove linear whitespace separating adjacent encoded words per RFC 2047 section 6.2
  const collapsed = s.replace(/\?=\s+=\?/g, '?==?');
  return collapsed.replace(/=\?([^?]+)\?([bqBQ])\?([^?]*)\?=/g, (_, charset, enc, text) => {
    try {
      const buf = enc.toUpperCase() === 'B'
        ? Buffer.from(text.replace(/\s+/g, ''), 'base64')
        : decodeQuotedPrintableBytes(text.replace(/_/g, ' '));
      return decodeBytesWithCharset(buf, charset);
    } catch {
      return text;
    }
  }).trim();
}

function unfoldAndSplitHeaders(headerText) {
  const unfolded = String(headerText || '').replace(/\r?\n([ \t]+)/g, ' ');
  const headers = new Map();
  for (const line of unfolded.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = line.slice(idx + 1).trim();
    if (!headers.has(key)) headers.set(key, val);
    else headers.set(key, `${headers.get(key)}, ${val}`);
  }
  return headers;
}

function parseContentType(rawHeader) {
  const raw = decodeHeaderWords(rawHeader || 'text/plain; charset=utf-8');
  const parts = raw.split(';');
  const mimeType = String(parts[0] || 'text/plain').trim().toLowerCase();
  const params = Object.create(null);
  for (let i = 1; i < parts.length; i++) {
    const eq = parts[i].indexOf('=');
    if (eq <= 0) continue;
    const k = parts[i].slice(0, eq).trim().toLowerCase();
    let v = parts[i].slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    if (k && k !== '__proto__' && k !== 'constructor' && k !== 'prototype') {
      params[k] = v;
    }
  }
  return { mimeType, params };
}

function parseRfc2231Param(params, baseKey) {
  if (params[baseKey]) return decodeHeaderWords(params[baseKey]);
  const star = params[`${baseKey}*`];
  if (star) {
    const m = /^([^']*)'[^']*'(.*)$/.exec(star);
    if (m) {
      try { return decodeBytesWithCharset(Buffer.from(decodeURIComponent(m[2]), 'latin1'), m[1] || 'utf-8'); } catch {
        try { return decodeURIComponent(m[2]); } catch { return m[2]; }
      }
    }
  }
  let joined = '';
  for (let idx = 0; idx < 16; idx++) {
    const seg = params[`${baseKey}*${idx}*`] ?? params[`${baseKey}*${idx}`];
    if (seg === undefined) break;
    joined += seg;
  }
  if (joined) {
    const m = /^([^']*)'[^']*'(.*)$/.exec(joined);
    if (m) {
      try { return decodeURIComponent(m[2]); } catch { return m[2]; }
    }
    return decodeHeaderWords(joined);
  }
  return '';
}

export function parseAddressList(raw) {
  const decoded = decodeHeaderWords(raw || '');
  if (!decoded) return [];
  const items = [];
  let cur = '';
  let inQuotes = false;
  let angleDepth = 0;
  for (let i = 0; i < decoded.length; i++) {
    const ch = decoded[i];
    if (ch === '"' && decoded[i - 1] !== '\\') inQuotes = !inQuotes;
    else if (!inQuotes && ch === '<') angleDepth++;
    else if (!inQuotes && ch === '>' && angleDepth > 0) angleDepth--;
    else if (!inQuotes && angleDepth === 0 && ch === ',') {
      if (cur.trim()) items.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) items.push(cur.trim());

  return items.map(entry => {
    const m = /^(.*)<([^>]+)>\s*$/.exec(entry);
    if (m) {
      const name = m[1].trim().replace(/^"|"$/g, '').replace(/\\"/g, '"').trim();
      const address = m[2].trim();
      return { name, address };
    }
    const bare = entry.trim();
    return { name: '', address: bare };
  }).filter(x => x.address || x.name);
}

function decodePartBody(bodyBuf, cte) {
  const enc = String(cte || '').trim().toLowerCase();
  if (enc === 'base64') {
    const b64 = bodyBuf.toString('ascii').replace(/[^A-Za-z0-9+/=]/g, '');
    return Buffer.from(b64, 'base64');
  }
  if (enc === 'quoted-printable') {
    return decodeQuotedPrintableBytes(bodyBuf.toString('latin1'));
  }
  return bodyBuf;
}

function splitMultipartBodies(bodyBuf, boundary) {
  if (!boundary) return [];
  const delim = Buffer.from(`--${boundary}`, 'latin1');
  const out = [];
  let pos = bodyBuf.indexOf(delim);
  while (pos !== -1) {
    pos += delim.length;
    if (bodyBuf.subarray(pos, pos + 2).equals(Buffer.from('--'))) break;
    if (bodyBuf.subarray(pos, pos + 2).equals(Buffer.from('\r\n'))) pos += 2;
    else if (bodyBuf.subarray(pos, pos + 1).equals(Buffer.from('\n'))) pos += 1;
    const nextPos = bodyBuf.indexOf(delim, pos);
    const slice = nextPos === -1 ? bodyBuf.subarray(pos) : bodyBuf.subarray(pos, nextPos);
    const trimmed = slice.subarray(Math.max(0, slice.length - 2)).equals(Buffer.from('\r\n'))
      ? slice.subarray(0, slice.length - 2)
      : (slice.subarray(Math.max(0, slice.length - 1)).equals(Buffer.from('\n')) ? slice.subarray(0, slice.length - 1) : slice);
    out.push(trimmed);
    pos = nextPos;
  }
  return out;
}

export function stripHtmlToText(html) {
  return String(html || '')
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(?:br|hr)\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|tr|h[1-6]|blockquote)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Strict sanitizer + external image blocker for HTML email rendering inside sandboxed iframe. */
export function sanitizeEmailHtml(html, { allowExternalImages = false, inlineCidMap = null } = {}) {
  let out = String(html || '');
  let blockedImages = 0;

  // Remove dangerous tags & blocks
  out = out
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!DOCTYPE[^>]*>/gi, '')
    .replace(/<\?(?:xml|php)[\s\S]*?\?>/gi, '')
    .replace(/<(script|iframe|frame|frameset|object|embed|applet|svg|math|form|input|button|textarea|select|meta|link|base|title)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<(script|iframe|frame|object|embed|applet|form|input|button|meta|link|base)\b[^>]*\/?>/gi, '');

  // Strip event handlers (onclick=, onload=, etc.)
  out = out.replace(/\s+on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  // Strip srcdoc / formaction / xlink:href / poster
  out = out.replace(/\s+(?:srcdoc|formaction|xlink:href)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');

  // Sanitize CSS inside <style> tags to prevent CSS exfiltration or UI overlays
  out = out.replace(/<style\b[^>]*>([\s\S]*?)<\/style>/gi, (_, css) => {
    const cleanCss = String(css || '')
      .replace(/@import[^;]*;?/gi, '')
      .replace(/url\s*\(\s*(['"]?)\s*(?!data:image\/(?:png|jpeg|gif|webp))[^)]+\)/gi, 'none')
      .replace(/expression\s*\([^)]*\)/gi, '')
      .replace(/position\s*:\s*fixed/gi, 'position:relative');
    return `<style>${cleanCss}</style>`;
  });

  // Sanitize inline style="..." attributes
  out = out.replace(/\sstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi, (_, d1, d2) => {
    const rawCss = d1 ?? d2 ?? '';
    const cleanCss = rawCss
      .replace(/expression\s*\([^)]*\)/gi, '')
      .replace(/url\s*\([^)]*\)/gi, 'none')
      .replace(/position\s*:\s*fixed/gi, 'position:relative');
    return ` style="${cleanCss.replace(/"/g, '&quot;')}"`;
  });

  // Sanitize <a href="...">
  out = out.replace(/<a\b([^>]*?)href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))([^>]*)>/gi, (_, pre, u1, u2, u3, post) => {
    const rawUrl = String(u1 ?? u2 ?? u3 ?? '').trim();
    let safeHref = '#';
    if (/^(?:https?:\/\/|mailto:)/i.test(rawUrl)) {
      safeHref = rawUrl;
    }
    const cleanPre = pre.replace(/\s(?:target|rel)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
    const cleanPost = post.replace(/\s(?:target|rel)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
    return `<a${cleanPre} href="${safeHref.replace(/"/g, '&quot;')}" target="_blank" rel="noopener noreferrer"${cleanPost}>`;
  });

  // Handle <img src="..."> (cid: inline vs external https: vs blocked tracking pixels)
  out = out.replace(/<img\b([^>]*?)src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))([^>]*)>/gi, (_, pre, s1, s2, s3, post) => {
    const rawSrc = String(s1 ?? s2 ?? s3 ?? '').trim();
    let finalSrc = '';
    if (rawSrc.toLowerCase().startsWith('cid:')) {
      const cid = rawSrc.slice(4).replace(/^<|>$/g, '').trim().toLowerCase();
      const inlineAtt = inlineCidMap?.get(cid);
      if (inlineAtt && SAFE_IMAGE_MIMES.has(inlineAtt.mimeType) && Buffer.isBuffer(inlineAtt.content) && inlineAtt.content.length <= 4 * 1024 * 1024) {
        finalSrc = `data:${inlineAtt.mimeType};base64,${inlineAtt.content.toString('base64')}`;
      }
    } else if (/^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/i.test(rawSrc)) {
      finalSrc = rawSrc;
    } else if (/^https?:\/\//i.test(rawSrc)) {
      if (allowExternalImages) {
        finalSrc = rawSrc;
      } else {
        blockedImages++;
        return `<span data-blocked-img="1">[IMG]</span>`;
      }
    }
    if (!finalSrc) return '';
    return `<img${pre} src="${finalSrc.replace(/"/g, '&quot;')}" loading="lazy"${post}>`;
  });

  return { html: out, blockedImages };
}

/** Parses raw RFC 5322 message headers and full MIME tree (text, html, inline CIDs, attachments). */
export function parseMimeMessage(rawInput, { allowExternalImages = false, maxDepth = 6, maxAttachments = 30 } = {}) {
  const buf = Buffer.isBuffer(rawInput) ? rawInput : Buffer.from(String(rawInput || ''), 'latin1');
  const sepCrLf = buf.indexOf(Buffer.from('\r\n\r\n'));
  const sepLf = buf.indexOf(Buffer.from('\n\n'));
  let headerEnd = -1;
  let bodyStart = 0;
  if (sepCrLf !== -1 && (sepLf === -1 || sepCrLf < sepLf)) {
    headerEnd = sepCrLf;
    bodyStart = sepCrLf + 4;
  } else if (sepLf !== -1) {
    headerEnd = sepLf;
    bodyStart = sepLf + 2;
  } else {
    headerEnd = buf.length;
    bodyStart = buf.length;
  }

  const rootHeaders = unfoldAndSplitHeaders(buf.subarray(0, headerEnd).toString('latin1'));
  const state = {
    textParts: [],
    htmlParts: [],
    attachments: [],
    inlineCidMap: new Map(),
  };

  function walkPart(partBuf, depth = 0) {
    if (depth > maxDepth) return;
    const pCr = partBuf.indexOf(Buffer.from('\r\n\r\n'));
    const pLf = partBuf.indexOf(Buffer.from('\n\n'));
    let hEnd = -1;
    let bStart = 0;
    if (pCr !== -1 && (pLf === -1 || pCr < pLf)) {
      hEnd = pCr;
      bStart = pCr + 4;
    } else if (pLf !== -1) {
      hEnd = pLf;
      bStart = pLf + 2;
    } else {
      return;
    }
    const hdrs = depth === 0 ? rootHeaders : unfoldAndSplitHeaders(partBuf.subarray(0, hEnd).toString('latin1'));
    const ct = parseContentType(hdrs.get('content-type') || 'text/plain; charset=utf-8');
    const dispRaw = hdrs.get('content-disposition') || '';
    const disp = parseContentType(dispRaw || 'inline');
    const cte = hdrs.get('content-transfer-encoding') || '';
    const cid = String(hdrs.get('content-id') || '').trim().replace(/^<|>$/g, '').toLowerCase();
    const rawBody = partBuf.subarray(bStart);

    if (ct.mimeType.startsWith('multipart/') && ct.params.boundary) {
      const children = splitMultipartBodies(rawBody, ct.params.boundary);
      for (const child of children) {
        walkPart(child, depth + 1);
      }
      return;
    }

    const decodedBuf = decodePartBody(rawBody, cte);
    const dispName = parseRfc2231Param(disp.params, 'filename') || parseRfc2231Param(ct.params, 'name');
    const isAttachment = disp.mimeType === 'attachment'
      || Boolean(dispName)
      || (ct.mimeType !== 'text/plain' && ct.mimeType !== 'text/html');

    if (!isAttachment && ct.mimeType === 'text/plain') {
      state.textParts.push(decodeBytesWithCharset(decodedBuf, ct.params.charset || 'utf-8'));
      return;
    }
    if (!isAttachment && ct.mimeType === 'text/html') {
      state.htmlParts.push(decodeBytesWithCharset(decodedBuf, ct.params.charset || 'utf-8'));
      return;
    }

    const fallbackExt = ct.mimeType.split('/')[1]?.replace(/[^a-z0-9]/gi, '').slice(0, 8) || 'bin';
    const fileName = String(dispName || (cid ? `inline-${cid}.${fallbackExt}` : `attachment-${state.attachments.length + 1}.${fallbackExt}`))
      .replace(/[\r\n\0/\\]/g, '_')
      .slice(0, 200);

    const attItem = {
      index: state.attachments.length,
      filename: fileName,
      mimeType: ct.mimeType || 'application/octet-stream',
      sizeBytes: decodedBuf.length,
      contentId: cid || '',
      inline: Boolean(cid && disp.mimeType !== 'attachment'),
      content: decodedBuf,
    };
    if (cid && !state.inlineCidMap.has(cid)) {
      state.inlineCidMap.set(cid, attItem);
    }
    if (state.attachments.length < maxAttachments) {
      state.attachments.push(attItem);
    }
  }

  walkPart(buf, 0);

  const rawHtml = state.htmlParts.join('\n');
  const sanitized = rawHtml
    ? sanitizeEmailHtml(rawHtml, { allowExternalImages, inlineCidMap: state.inlineCidMap })
    : { html: '', blockedImages: 0 };
  const text = state.textParts.join('\n\n').trim() || (rawHtml ? stripHtmlToText(rawHtml) : '');

  const fromList = parseAddressList(rootHeaders.get('from'));
  const toList = parseAddressList(rootHeaders.get('to'));
  const ccList = parseAddressList(rootHeaders.get('cc'));
  const replyToList = parseAddressList(rootHeaders.get('reply-to'));
  const subject = decodeHeaderWords(rootHeaders.get('subject') || '');
  const rawDate = rootHeaders.get('date') || '';
  const parsedMs = rawDate ? Date.parse(rawDate) : NaN;
  const dateIso = Number.isFinite(parsedMs) ? new Date(parsedMs).toISOString() : null;

  return {
    messageId: String(rootHeaders.get('message-id') || '').trim(),
    inReplyTo: String(rootHeaders.get('in-reply-to') || '').trim(),
    references: String(rootHeaders.get('references') || '').trim(),
    subject,
    from: fromList,
    to: toList,
    cc: ccList,
    replyTo: replyToList,
    date: rawDate,
    dateIso,
    text,
    html: sanitized.html,
    blockedImages: sanitized.blockedImages,
    attachments: state.attachments,
  };
}
