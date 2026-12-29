'use strict';
// Read-only Office preview worker:
// - Direct OpenXML SpreadsheetML (.xlsx) parser preserving widths, heights, merges,
//   borders, fills, theme/tint/indexed colors, fonts, alignments, wrapping, rich text,
//   hidden rows/cols, gridlines flag, tab colors, cached formula values, and safe
//   embedded raster images/logos (PNG/JPEG/WEBP/GIF/BMP only).
// - SheetJS CE 0.20.3 (Apache-2.0, local /sheetjs.js) used for SSF number/currency/date
//   formatting and legacy BIFF8 (.xls) parsing.
// - Never executes macros, formulas, scripts, ActiveX, OLE, SVG or external links.

const ROWS = 2000;
const COLS = 100;
const PAGE = 50;
const MB = 1024 * 1024;
const MAX_MEDIA_ITEMS = 24;
const MAX_MEDIA_BYTES = 8 * MB;
const MAX_IMAGE_FILE_BYTES = 4 * MB;
const MAX_IMAGE_PIXELS = 32_000_000;
const MAX_IMAGE_DIM = 8192;
const EMU_PER_PX = 9525; // 914400 EMU/inch ÷ 96 px/inch
const PT_TO_PX = 96 / 72;
const DEFAULT_COL_WIDTH_CHARS = 8.43;
const DEFAULT_ROW_HEIGHT_PT = 15;

const decoder = new TextDecoder('utf-8', { fatal: true });

let xlsxBook = null; // OpenXML parsed workbook model (.xlsx)
let legacyBook = null; // SheetJS parsed workbook (.xls)
let csvRows = null;
let sheetNames = [];
let restricted = false;

const THEME_ORDER = [
  'dk1', 'lt1', 'dk2', 'lt2',
  'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6',
  'hlink', 'folHlink',
];
// Excel maps theme="0" -> lt1, theme="1" -> dk1, theme="2" -> lt2, theme="3" -> dk2!
const THEME_INDEX_MAP = [
  'lt1', 'dk1', 'lt2', 'dk2',
  'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6',
  'hlink', 'folHlink',
];
const DEFAULT_THEME_COLORS = {
  dk1: '#000000', lt1: '#ffffff', dk2: '#1f497d', lt2: '#eeece1',
  accent1: '#4f81bd', accent2: '#c0504d', accent3: '#9bbb59',
  accent4: '#8064a2', accent5: '#4bacc6', accent6: '#f79646',
  hlink: '#0000ff', folHlink: '#800080',
};
const INDEXED_COLORS = [
  '#000000', '#ffffff', '#ff0000', '#00ff00', '#0000ff', '#ffff00', '#ff00ff', '#00ffff',
  '#000000', '#ffffff', '#ff0000', '#00ff00', '#0000ff', '#ffff00', '#ff00ff', '#00ffff',
  '#800000', '#008000', '#000080', '#808000', '#800080', '#008080', '#c0c0c0', '#808080',
  '#9999ff', '#993366', '#ffffcc', '#ccffff', '#660066', '#ff8080', '#0066cc', '#ccccff',
  '#000080', '#ff00ff', '#ffff00', '#00ffff', '#800080', '#800000', '#008080', '#0000ff',
  '#00ccff', '#ccffff', '#ccffcc', '#ffff99', '#99ccff', '#ff99cc', '#cc99ff', '#ffcc99',
  '#3366ff', '#33cccc', '#99cc00', '#ffcc00', '#ff9900', '#ff6600', '#666699', '#969696',
  '#003366', '#339966', '#003300', '#333300', '#993300', '#993366', '#333399', '#333333',
];
const BUILTIN_NUM_FMTS = {
  0: 'General', 1: '0', 2: '0.00', 3: '#,##0', 4: '#,##0.00',
  5: '"$"#,##0_);("$"#,##0)', 6: '"$"#,##0_);[Red]("$"#,##0)',
  7: '"$"#,##0.00_);("$"#,##0.00)', 8: '"$"#,##0.00_);[Red]("$"#,##0.00)',
  9: '0%', 10: '0.00%', 11: '0.00E+00', 12: '# ?/?', 13: '# ??/??',
  14: 'dd\\.mm\\.yyyy', 15: 'd-mmm-yy', 16: 'd-mmm', 17: 'mmm-yy',
  18: 'h:mm AM/PM', 19: 'h:mm:ss AM/PM', 20: 'h:mm', 21: 'h:mm:ss',
  22: 'dd\\.mm\\.yyyy h:mm', 37: '#,##0_);(#,##0)', 38: '#,##0_);[Red](#,##0)',
  39: '#,##0.00_);(#,##0.00)', 40: '#,##0.00_);[Red](#,##0.00)',
  41: '_(* #,##0_);_(* (#,##0);_(* "-"_);_(@_)',
  42: '_("$"* #,##0_);_("$"* (#,##0);_("$"* "-"_);_(@_)',
  43: '_(* #,##0.00_);_(* (#,##0.00);_(* "-"??_);_(@_)',
  44: '_("$"* #,##0.00_);_("$"* (#,##0.00);_("$"* "-"??_);_(@_)',
  45: 'mm:ss', 46: '[h]:mm:ss', 47: 'mmss.0', 48: '##0.0E+0', 49: '@',
};
const NAMED_FMT_COLORS = {
  black: '#000000', blue: '#0000ff', cyan: '#00ffff', green: '#008000',
  magenta: '#ff00ff', red: '#dc2626', white: '#ffffff', yellow: '#ca8a04',
};

function check(ok) {
  if (!ok) throw new Error('Invalid or oversized document');
}

const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let i = 0; i < 8; i++) n = (n >>> 1) ^ ((n & 1) ? 0xedb88320 : 0);
  return n;
});

function detectRasterMime(bytes) {
  if (!bytes || bytes.length < 12) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = i => String.fromCharCode(bytes[i], bytes[i + 1], bytes[i + 2], bytes[i + 3]);
  const valid = (w, h) => w > 0 && h > 0 && w <= MAX_IMAGE_DIM && h <= MAX_IMAGE_DIM && w * h <= MAX_IMAGE_PIXELS;
  if (bytes.length >= 24 && view.getUint32(0) === 0x89504e47 && tag(12) === 'IHDR') {
    return valid(view.getUint32(16), view.getUint32(20)) ? 'image/png' : null;
  }
  if (tag(0) === 'GIF8') {
    return valid(view.getUint16(6, true), view.getUint16(8, true)) ? 'image/gif' : null;
  }
  if (tag(0) === 'RIFF' && tag(8) === 'WEBP') {
    if (bytes.length >= 30 && tag(12) === 'VP8X') {
      const w = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
      const h = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
      return valid(w, h) ? 'image/webp' : null;
    }
    if (bytes.length >= 30 && tag(12) === 'VP8 ') {
      return valid(view.getUint16(26, true) & 16383, view.getUint16(28, true) & 16383) ? 'image/webp' : null;
    }
    if (bytes.length >= 25 && tag(12) === 'VP8L') {
      const bits = view.getUint32(21, true);
      return valid(1 + (bits & 16383), 1 + ((bits >>> 14) & 16383)) ? 'image/webp' : null;
    }
    return null;
  }
  if (view.getUint16(0) === 0xffd8) {
    for (let i = 2; i + 9 < bytes.length && bytes[i] === 255;) {
      const marker = bytes[++i];
      if (marker === 255) continue;
      if (marker >= 192 && marker <= 207 && ![196, 200, 204].includes(marker)) {
        return valid(view.getUint16(i + 5), view.getUint16(i + 3)) ? 'image/jpeg' : null;
      }
      if (i + 2 >= bytes.length) break;
      i += 1 + view.getUint16(i + 1);
    }
    return null;
  }
  if (bytes.length >= 26 && view.getUint16(0) === 0x424d) {
    return valid(view.getUint32(18, true), Math.abs(view.getInt32(22, true))) ? 'image/bmp' : null;
  }
  return null;
}

function bytesToBase64(bytes) {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

// Extract strictly allow-listed read-only Office XML parts + validated raster media.
// Macros (vbaProject.bin), OLE/embeddings, ActiveX, SVG, WMF/EMF and external links are skipped.
async function extractOfficeArchive(bytes, wordOnly) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = i => view.getUint16(i, true);
  const u32 = i => view.getUint32(i, true);
  check(bytes.length >= 22 && u32(0) === 0x04034b50);
  let end = bytes.length - 22;
  while (end >= 0 && end >= bytes.length - 65557 && u32(end) !== 0x06054b50) end--;
  check(end >= 0 && u32(end) === 0x06054b50 && end + 22 + u16(end + 20) === bytes.length);
  const entries = u16(end + 10);
  let pos = u32(end + 16), total = 0, cells = 0, strings = 0, mediaCount = 0, mediaBytes = 0;
  check(entries <= 512 && pos + u32(end + 12) === end);
  const xmlParts = Object.create(null);
  const mediaParts = Object.create(null);
  const seen = new Set();

  const isAllowedXml = p => /^(?:\[Content_Types\]\.xml|_rels\/\.rels|xl\/(?:_rels\/workbook\.xml\.rels|(?:workbook|metadata|styles|sharedStrings|theme\/theme\d+|worksheets\/sheet\d+|worksheets\/_rels\/sheet\d+\.xml\.rels|drawings\/drawing\d+|drawings\/_rels\/drawing\d+\.xml\.rels)(?:\.xml)?))$/.test(p)
    && (p.endsWith('.xml') || p.endsWith('.rels'));
  const isAllowedMedia = p => /^xl\/media\/[A-Za-z0-9_.-]+\.(?:png|jpe?g|webp|gif|bmp)$/i.test(p);

  for (let i = 0; i < entries; i++) {
    check(pos + 46 <= end && u32(pos) === 0x02014b50 && !(u16(pos + 8) & 1));
    const method = u16(pos + 10), crc = u32(pos + 16);
    const compressed = u32(pos + 20), size = u32(pos + 24), offset = u32(pos + 42);
    const len = u16(pos + 28);
    const entryPath = decoder.decode(bytes.subarray(pos + 46, pos + 46 + len));
    pos += 46 + len + u16(pos + 30) + u16(pos + 32);
    check(pos <= end && !seen.has(entryPath));
    seen.add(entryPath);
    if (entryPath.includes('..') || entryPath.startsWith('/') || entryPath.includes('\\')) continue;

    if (wordOnly) {
      if (entryPath !== 'word/document.xml') continue;
    } else if (!isAllowedXml(entryPath) && !isAllowedMedia(entryPath)) {
      continue;
    }

    const isMedia = !wordOnly && isAllowedMedia(entryPath);
    if (isMedia) {
      if (mediaCount >= MAX_MEDIA_ITEMS || size > MAX_IMAGE_FILE_BYTES || mediaBytes + size > MAX_MEDIA_BYTES) {
        restricted = true;
        continue;
      }
    }
    total += size;
    check(total <= 24 * MB && size <= (wordOnly ? 1 : 12) * MB && (method === 0 || method === 8));
    check(offset + 30 <= bytes.length && u32(offset) === 0x04034b50 && u16(offset + 8) === method);
    const start = offset + 30 + u16(offset + 26) + u16(offset + 28);
    check(start + compressed <= u32(end + 16));
    let stream = new Blob([bytes.subarray(start, start + compressed)]).stream();
    if (method === 8) stream = stream.pipeThrough(new DecompressionStream('deflate-raw'));
    const part = new Uint8Array(size);
    let used = 0, hash = -1;
    for await (const chunk of stream) {
      check(used + chunk.length <= size);
      part.set(chunk, used);
      used += chunk.length;
      for (const byte of chunk) hash = crcTable[(hash ^ byte) & 255] ^ (hash >>> 8);
    }
    check(used === size && (~hash >>> 0) === crc);

    if (isMedia) {
      const mime = detectRasterMime(part);
      if (mime) {
        mediaParts[entryPath] = `data:${mime};base64,${bytesToBase64(part)}`;
        mediaCount++;
        mediaBytes += size;
      }
      continue;
    }

    const xml = decoder.decode(part);
    check(!/<!DOCTYPE|<!ENTITY|\0/i.test(xml));
    if (wordOnly) {
      check((xml.match(/</g) || []).length <= 40000);
      xmlParts[entryPath] = xml;
    } else {
      cells += (xml.match(/<(?:\w+:)?c\b/g) || []).length;
      strings += (xml.match(/<(?:\w+:)?si\b/g) || []).length;
      check(cells <= 200000 && strings <= 100000);
      xmlParts[entryPath] = xml;
    }
  }
  check(pos === end && (wordOnly ? Boolean(xmlParts['word/document.xml']) : Boolean(xmlParts['xl/workbook.xml'])));
  return { xmlParts, mediaParts };
}

/* ==================== Strict Zero-Dependency XML Parser ==================== */
function decodeXmlText(raw) {
  if (!raw) return '';
  let out = raw;
  if (out.includes('&')) {
    out = out.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (m, ent) => {
      if (ent === 'amp') return '&';
      if (ent === 'lt') return '<';
      if (ent === 'gt') return '>';
      if (ent === 'quot') return '"';
      if (ent === 'apos') return "'";
      const code = ent[1] === 'x' ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return '';
      if (code >= 0xd800 && code <= 0xdfff) return '';
      return String.fromCodePoint(code);
    });
  }
  if (out.includes('_x')) {
    out = out.replace(/_x([0-9A-Fa-f]{4})_/g, (m, hex) => {
      const code = parseInt(hex, 16);
      if (code === 0 || (code >= 0xd800 && code <= 0xdfff)) return '';
      return String.fromCharCode(code);
    });
  }
  return out;
}

const stripNs = name => {
  const idx = name.indexOf(':');
  return idx >= 0 ? name.slice(idx + 1) : name;
};

function parseAttrs(str) {
  const attrs = Object.create(null);
  if (!str) return attrs;
  let i = 0, len = str.length;
  while (i < len) {
    while (i < len && str.charCodeAt(i) <= 32) i++;
    if (i >= len) break;
    const kStart = i;
    while (i < len && str[i] !== '=' && str.charCodeAt(i) > 32 && str[i] !== '/') i++;
    const key = stripNs(str.slice(kStart, i));
    while (i < len && str.charCodeAt(i) <= 32) i++;
    if (str[i] !== '=') { attrs[key] = '1'; continue; }
    i++;
    while (i < len && str.charCodeAt(i) <= 32) i++;
    const q = str[i];
    if (q !== '"' && q !== "'") continue;
    i++;
    const vStart = i;
    while (i < len && str[i] !== q) i++;
    attrs[key] = decodeXmlText(str.slice(vStart, i));
    i++;
  }
  return attrs;
}

function parseXml(xml, maxTags = 80000) {
  const root = { tag: '#root', attrs: Object.create(null), children: [], text: '' };
  const stack = [root];
  let i = 0, len = xml.length, tags = 0;
  while (i < len) {
    const lt = xml.indexOf('<', i);
    if (lt < 0) {
      if (stack.length > 1) stack[stack.length - 1].text += decodeXmlText(xml.slice(i));
      break;
    }
    if (lt > i && stack.length > 1) {
      stack[stack.length - 1].text += decodeXmlText(xml.slice(i, lt));
    }
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      check(end >= 0);
      i = end + 3;
      continue;
    }
    if (xml.startsWith('<?', lt)) {
      const end = xml.indexOf('?>', lt + 2);
      check(end >= 0);
      i = end + 2;
      continue;
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      check(end >= 0);
      if (stack.length > 1) stack[stack.length - 1].text += xml.slice(lt + 9, end);
      i = end + 3;
      continue;
    }
    const gt = xml.indexOf('>', lt + 1);
    check(gt >= 0);
    tags++;
    check(tags <= maxTags);
    const body = xml.slice(lt + 1, gt);
    i = gt + 1;
    if (body[0] === '/') {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const selfClose = body[body.length - 1] === '/';
    const clean = selfClose ? body.slice(0, -1) : body;
    let sp = 0;
    while (sp < clean.length && clean.charCodeAt(sp) > 32) sp++;
    const tag = stripNs(clean.slice(0, sp));
    const attrs = sp < clean.length ? parseAttrs(clean.slice(sp)) : Object.create(null);
    const node = { tag, attrs, children: [], text: '' };
    stack[stack.length - 1].children.push(node);
    if (!selfClose) {
      check(stack.length < 64);
      stack.push(node);
    }
  }
  return root.children[0] || root;
}

const child = (node, name) => node?.children?.find(c => c.tag === name) || null;
const children = (node, name) => (node?.children || []).filter(c => c.tag === name);

/* ==================== Color & Theme Math (ECMA-376) ==================== */
function normalizeHex6(raw) {
  const s = String(raw || '').trim().replace(/^#/, '');
  if (/^[0-9a-f]{8}$/i.test(s)) return s.slice(2).toLowerCase();
  if (/^[0-9a-f]{6}$/i.test(s)) return s.toLowerCase();
  return null;
}

function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  let h = 0, s = 0;
  const l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case r: h = (g - b) / d + (g < b ? 6 : 0); break;
      case g: h = (b - r) / d + 2; break;
      case b: h = (r - g) / d + 4; break;
    }
    h /= 6;
  }
  return [h, s, l];
}

function hslToRgb(h, s, l) {
  if (s === 0) { const v = Math.round(l * 255); return [v, v, v]; }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hue = t => {
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  return [Math.round(hue(h + 1 / 3) * 255), Math.round(hue(h) * 255), Math.round(hue(h - 1 / 3) * 255)];
}

function applyTint(hex6, tint) {
  const t = Number(tint);
  if (!hex6 || !Number.isFinite(t) || t === 0) return `#${hex6}`;
  const r = parseInt(hex6.slice(0, 2), 16);
  const g = parseInt(hex6.slice(2, 4), 16);
  const b = parseInt(hex6.slice(4, 6), 16);
  let [h, s, l] = rgbToHsl(r, g, b);
  if (t < 0) l = l * (1 + t);
  else l = l * (1 - t) + t;
  l = Math.max(0, Math.min(1, l));
  const [nr, ng, nb] = hslToRgb(h, s, l);
  return `#${[nr, ng, nb].map(v => v.toString(16).padStart(2, '0')).join('')}`;
}

function parseTheme(xml) {
  const palette = { ...DEFAULT_THEME_COLORS };
  if (!xml) return palette;
  const root = parseXml(xml, 20000);
  const clrScheme = child(child(root, 'themeElements'), 'clrScheme');
  if (!clrScheme) return palette;
  for (const name of THEME_ORDER) {
    const node = child(clrScheme, name);
    if (!node) continue;
    const srgb = child(node, 'srgbClr');
    const sys = child(node, 'sysClr');
    const h = normalizeHex6(srgb?.attrs?.val || sys?.attrs?.lastClr);
    if (h) palette[name] = `#${h}`;
  }
  return palette;
}

function resolveColor(node, theme, indexedPalette, fallback = null) {
  if (!node) return fallback;
  const a = node.attrs || {};
  let hex = null;
  let alpha = 1;
  if (a.rgb) {
    const s = String(a.rgb).trim().replace(/^#/, '');
    if (/^[0-9a-f]{8}$/i.test(s)) {
      const aa = parseInt(s.slice(0, 2), 16);
      if (aa === 0) return null; // transparent
      alpha = aa / 255;
      hex = s.slice(2).toLowerCase();
    } else {
      hex = normalizeHex6(s);
    }
  } else if (a.theme !== undefined) {
    const key = THEME_INDEX_MAP[Number(a.theme)];
    hex = normalizeHex6(theme[key] || DEFAULT_THEME_COLORS[key]);
  } else if (a.indexed !== undefined) {
    const idx = Number(a.indexed);
    if (idx === 64 || idx === 65) return fallback;
    hex = normalizeHex6(indexedPalette[idx]);
  } else if (a.auto === '1' || a.auto === 'true') {
    return fallback;
  }
  if (!hex) return fallback;
  const out = a.tint !== undefined ? applyTint(hex, a.tint) : `#${hex}`;
  if (alpha < 0.99 && out.startsWith('#')) {
    const r = parseInt(out.slice(1, 3), 16);
    const g = parseInt(out.slice(3, 5), 16);
    const b = parseInt(out.slice(5, 7), 16);
    return `rgba(${r},${g},${b},${alpha.toFixed(2)})`;
  }
  return out;
}

/* ==================== Styles, Fonts, Fills, Borders ==================== */
function mapFontStack(name) {
  const clean = String(name || 'Calibri').replace(/['"]/g, '').trim();
  const low = clean.toLowerCase();
  const fallbacks = "'Noto Sans Armenian','Segoe UI','Liberation Sans','DejaVu Sans',Arial,sans-serif";
  if (low.includes('times') || low.includes('georgia') || low.includes('sylfaen')) {
    return `'${clean}',Sylfaen,'Noto Serif Armenian',Georgia,'Times New Roman',serif`;
  }
  if (low.includes('consolas') || low.includes('courier') || low.includes('mono')) {
    return `'${clean}',Consolas,'DejaVu Sans Mono',monospace`;
  }
  return `'${clean}',${fallbacks}`;
}

function parseBoolTag(parent, tag) {
  const n = child(parent, tag);
  if (!n) return false;
  const v = n.attrs?.val;
  return v !== '0' && v !== 'false';
}

function parseBorderSide(node, theme, indexedPalette) {
  if (!node) return null;
  const style = node.attrs?.style || '';
  if (!style || style === 'none') return null;
  const color = resolveColor(child(node, 'color'), theme, indexedPalette, '#000000');
  let css = '1px solid';
  switch (style) {
    case 'hair': css = '0.75px solid'; break;
    case 'thin': css = '1px solid'; break;
    case 'dotted': css = '1px dotted'; break;
    case 'dashed': case 'dashDot': case 'dashDotDot': case 'slantDashDot': css = '1px dashed'; break;
    case 'medium': css = '2px solid'; break;
    case 'mediumDashed': case 'mediumDashDot': case 'mediumDashDotDot': css = '2px dashed'; break;
    case 'thick': css = '3px solid'; break;
    case 'double': css = '3px double'; break;
    default: css = '1px solid';
  }
  return `${css} ${color}`;
}

function parseStyles(xml, theme) {
  const indexed = [...INDEXED_COLORS];
  const numFmts = { ...BUILTIN_NUM_FMTS };
  const fonts = [];
  const fills = [];
  const borders = [];
  const cellXfs = [];
  if (!xml) return { numFmts, fonts, fills, borders, cellXfs, indexed };

  const root = parseXml(xml, 80000);
  const customIdx = children(child(child(root, 'colors'), 'indexedColors'), 'rgbColor');
  customIdx.forEach((n, idx) => {
    const h = normalizeHex6(n.attrs?.rgb);
    if (h && idx < 64) indexed[idx] = `#${h}`;
  });

  for (const nf of children(child(root, 'numFmts'), 'numFmt')) {
    const id = Number(nf.attrs?.numFmtId);
    if (Number.isFinite(id) && nf.attrs?.formatCode !== undefined) numFmts[id] = nf.attrs.formatCode;
  }

  for (const f of children(child(root, 'fonts'), 'font')) {
    const uNode = child(f, 'u');
    const uVal = uNode ? (uNode.attrs?.val || 'single') : '';
    const vert = child(f, 'vertAlign')?.attrs?.val || '';
    fonts.push({
      name: mapFontStack(child(f, 'name')?.attrs?.val),
      sz: Math.max(6, Math.min(72, Number(child(f, 'sz')?.attrs?.val || 11))),
      b: parseBoolTag(f, 'b'),
      i: parseBoolTag(f, 'i'),
      u: Boolean(uNode && uVal !== 'none'),
      strike: parseBoolTag(f, 'strike'),
      color: resolveColor(child(f, 'color'), theme, indexed, '#111827'),
      vert,
    });
  }

  for (const fl of children(child(root, 'fills'), 'fill')) {
    const pf = child(fl, 'patternFill');
    if (!pf) { fills.push(null); continue; }
    const pt = pf.attrs?.patternType || 'none';
    if (pt === 'none') { fills.push(null); continue; }
    if (pt === 'solid') {
      fills.push(resolveColor(child(pf, 'fgColor'), theme, indexed, null));
    } else if (pt === 'gray125' || pt === 'lightGray' || pt === 'mediumGray' || pt === 'darkGray') {
      fills.push(resolveColor(child(pf, 'fgColor'), theme, indexed, pt === 'darkGray' ? '#6b7280' : '#f3f4f6'));
    } else {
      fills.push(resolveColor(child(pf, 'bgColor'), theme, indexed, resolveColor(child(pf, 'fgColor'), theme, indexed, null)));
    }
  }

  for (const bd of children(child(root, 'borders'), 'border')) {
    borders.push({
      l: parseBorderSide(child(bd, 'left'), theme, indexed),
      r: parseBorderSide(child(bd, 'right'), theme, indexed),
      t: parseBorderSide(child(bd, 'top'), theme, indexed),
      b: parseBorderSide(child(bd, 'bottom'), theme, indexed),
    });
  }

  for (const xf of children(child(root, 'cellXfs'), 'xf')) {
    const al = child(xf, 'alignment')?.attrs || {};
    const fontId = Number(xf.attrs?.fontId || 0);
    const fillId = Number(xf.attrs?.fillId || 0);
    const borderId = Number(xf.attrs?.borderId || 0);
    const numFmtId = Number(xf.attrs?.numFmtId || 0);
    cellXfs.push({
      numFmt: numFmts[numFmtId] || 'General',
      numFmtId,
      font: fonts[fontId] || fonts[0] || null,
      bg: fills[fillId] || null,
      border: borders[borderId] || null,
      hAlign: al.horizontal || '',
      vAlign: al.vertical || 'bottom',
      wrap: al.wrapText === '1' || al.wrapText === 'true',
      indent: Math.max(0, Math.min(12, Number(al.indent || 0))),
      rotation: Number(al.textRotation || 0),
    });
  }

  return { numFmts, fonts, fills, borders, cellXfs, indexed };
}

function parseSharedStrings(xml, theme, indexed) {
  const list = [];
  if (!xml) return list;
  const root = parseXml(xml, 250000);
  for (const si of children(root, 'si')) {
    const tDirect = child(si, 't');
    if (tDirect) {
      list.push({ text: tDirect.text || '', runs: null });
      continue;
    }
    const runs = [];
    let full = '';
    for (const r of children(si, 'r')) {
      const t = child(r, 't')?.text || '';
      const rPr = child(r, 'rPr');
      const run = { t };
      if (rPr) {
        if (parseBoolTag(rPr, 'b')) run.b = true;
        if (parseBoolTag(rPr, 'i')) run.i = true;
        if (child(rPr, 'u') && child(rPr, 'u').attrs?.val !== 'none') run.u = true;
        if (parseBoolTag(rPr, 'strike')) run.strike = true;
        const c = resolveColor(child(rPr, 'color'), theme, indexed, null);
        if (c) run.color = c;
        const sz = Number(child(rPr, 'sz')?.attrs?.val || 0);
        if (sz >= 6 && sz <= 72) run.sz = sz;
        const fn = child(rPr, 'rFont')?.attrs?.val;
        if (fn) run.font = mapFontStack(fn);
      }
      runs.push(run);
      full += t;
    }
    list.push({ text: full, runs: runs.length ? runs : null });
  }
  return list;
}

function parseRels(xml) {
  const map = Object.create(null);
  if (!xml) return map;
  const root = parseXml(xml, 20000);
  for (const rel of children(root, 'Relationship')) {
    if (rel.attrs?.TargetMode === 'External') continue;
    if (rel.attrs?.Id && rel.attrs?.Target) map[rel.attrs.Id] = rel.attrs.Target;
  }
  return map;
}

function resolveZipTarget(baseDir, target) {
  const clean = String(target || '').replace(/\\/g, '/');
  if (!clean || /^[a-z]+:/i.test(clean)) return '';
  if (clean.startsWith('/')) return clean.slice(1);
  const stack = baseDir ? baseDir.split('/').filter(Boolean) : [];
  for (const seg of clean.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') { if (!stack.length) return ''; stack.pop(); }
    else stack.push(seg);
  }
  return stack.join('/');
}

/* ==================== Cell Address Helpers ==================== */
function colLettersToIndex(letters) {
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return idx - 1;
}

function parseRef(ref) {
  const m = /^([A-Z]{1,3})(\d+)$/.exec(String(ref || '').toUpperCase());
  if (!m) return null;
  return { r: parseInt(m[2], 10) - 1, c: colLettersToIndex(m[1]) };
}

function parseRange(ref) {
  const parts = String(ref || '').split(':');
  const s = parseRef(parts[0]);
  if (!s) return null;
  const e = parts[1] ? parseRef(parts[1]) : s;
  if (!e) return null;
  return { s, e };
}

/* ==================== Number / Currency / Date Formatting ==================== */
function cleanFormatCode(fmt) {
  let code = String(fmt || 'General');
  let fmtColor = null;
  // Detect optional Excel section color token e.g. [Red], [Blue] (for single-section format)
  const sections = code.split(';');
  const extractSection = s => {
    let color = null;
    const cleaned = s
      .replace(/\[\$([^\]-]+)(?:-[0-9A-Fa-f]+)?\]/g, (_, sym) => (sym ? `"${sym}"` : ''))
      .replace(/\[-(?:[0-9A-Fa-f]+)\]/g, '')
      .replace(/\[([A-Za-z]+)\]/g, (m, name) => {
        const key = name.toLowerCase();
        if (key in NAMED_FMT_COLORS) { color = NAMED_FMT_COLORS[key]; return ''; }
        return m;
      })
      .replace(/\\\s/g, ' ')
      .replace(/_\(.|_\s|_.?/g, '')
      .replace(/\*./g, '')
      // SheetJS SSF throws "bad second format: ." on unescaped dots inside European/Russian/Armenian date codes (e.g. dd.mm.yyyy).
      .replace(/([dmyDMY])\.([dmyDMY])/g, '$1\\.$2')
      .replace(/([dmyDMY])\.([dmyDMY])/g, '$1\\.$2');
    return { cleaned, color };
  };
  const first = extractSection(sections[0]);
  fmtColor = first.color;
  return {
    cleaned: sections.map(s => extractSection(s).cleaned).join(';'),
    sectionColors: sections.map(s => extractSection(s).color),
    fmtColor,
  };
}

function formatExcelValue(raw, type, style, date1904) {
  if (raw === null || raw === undefined || raw === '') return { text: '', color: null };
  if (type === 'b') return { text: raw === '1' || raw === 'true' ? 'TRUE' : 'FALSE', color: null };
  if (type === 'e' || type === 'str' || type === 'inlineStr' || type === 's') {
    return { text: String(raw), color: null };
  }
  const num = Number(raw);
  if (!Number.isFinite(num)) return { text: String(raw), color: null };
  const fmt = style?.numFmt || 'General';
  if (fmt === 'General' || fmt === '@') return { text: String(num), color: null };
  try {
    const { cleaned, sectionColors } = cleanFormatCode(fmt);
    const secIdx = num < 0 && sectionColors.length >= 2 ? 1 : (num === 0 && sectionColors.length >= 3 ? 2 : 0);
    const formatted = XLSX.SSF.format(cleaned, num, { date1904: Boolean(date1904) });
    return { text: String(formatted).trim(), color: sectionColors[secIdx] || null };
  } catch {
    return { text: String(num), color: null };
  }
}

/* ==================== Drawing / Embedded Image Anchor Parser ==================== */
function parseDrawingsForSheet(sheetNode, sheetRelsPath, xmlParts, mediaParts) {
  const images = [];
  const drawingEl = child(sheetNode, 'drawing');
  const drId = drawingEl?.attrs?.id;
  if (!drId || !xmlParts[sheetRelsPath]) return images;
  const sheetRels = parseRels(xmlParts[sheetRelsPath]);
  const drawingPath = resolveZipTarget('xl/worksheets', sheetRels[drId]);
  if (!drawingPath || !xmlParts[drawingPath]) return images;

  const drawingDir = drawingPath.slice(0, drawingPath.lastIndexOf('/'));
  const drawingName = drawingPath.slice(drawingPath.lastIndexOf('/') + 1);
  const drawingRelsPath = `${drawingDir}/_rels/${drawingName}.rels`;
  const drawingRels = parseRels(xmlParts[drawingRelsPath]);
  const root = parseXml(xmlParts[drawingPath], 40000);

  const readAnchorPt = n => n ? {
    col: Number(child(n, 'col')?.text || 0),
    colOffPx: Number(child(n, 'colOff')?.text || 0) / EMU_PER_PX,
    row: Number(child(n, 'row')?.text || 0),
    rowOffPx: Number(child(n, 'rowOff')?.text || 0) / EMU_PER_PX,
  } : null;

  for (const anchor of root.children) {
    if (!['twoCellAnchor', 'oneCellAnchor', 'absoluteAnchor'].includes(anchor.tag)) continue;
    const pic = child(anchor, 'pic');
    if (!pic) continue;
    const blip = child(child(pic, 'blipFill'), 'blip');
    const embedId = blip?.attrs?.embed;
    if (!embedId || !drawingRels[embedId]) continue;
    const mediaPath = resolveZipTarget(drawingDir, drawingRels[embedId]);
    const src = mediaParts[mediaPath];
    if (!src) continue;
    const cNvPr = child(child(pic, 'nvPicPr'), 'cNvPr');
    const alt = String(cNvPr?.attrs?.descr || cNvPr?.attrs?.name || '').slice(0, 120);
    const ext = child(anchor, 'ext') || child(child(child(pic, 'spPr'), 'xfrm'), 'ext');
    const extWPx = ext?.attrs?.cx ? Math.max(1, Number(ext.attrs.cx) / EMU_PER_PX) : 0;
    const extHPx = ext?.attrs?.cy ? Math.max(1, Number(ext.attrs.cy) / EMU_PER_PX) : 0;
    const pos = child(anchor, 'pos');
    const from = readAnchorPt(child(anchor, 'from'));
    const to = readAnchorPt(child(anchor, 'to'));
    if (anchor.tag === 'twoCellAnchor' && from && to) {
      images.push({ type: 'two', from, to, alt, src });
    } else if (anchor.tag === 'oneCellAnchor' && from && extWPx > 0 && extHPx > 0) {
      images.push({ type: 'one', from, w: extWPx, h: extHPx, alt, src });
    } else if (anchor.tag === 'absoluteAnchor' && pos && extWPx > 0 && extHPx > 0) {
      images.push({
        type: 'abs',
        x: Number(pos.attrs?.x || 0) / EMU_PER_PX,
        y: Number(pos.attrs?.y || 0) / EMU_PER_PX,
        w: extWPx,
        h: extHPx,
        alt,
        src,
      });
    }
  }
  return images;
}

/* ==================== Column Width Math (Excel MDW at 96 DPI) ==================== */
function excelColCharsToPx(chars) {
  const w = Number(chars);
  if (!Number.isFinite(w) || w <= 0) return 0;
  return Math.max(14, Math.min(900, Math.round(Math.trunc(((256 * w + Math.trunc(128 / 7)) / 256) * 7))));
}

function parseOpenXmlWorkbook({ xmlParts, mediaParts }) {
  const wbNode = parseXml(xmlParts['xl/workbook.xml'], 20000);
  const wbRels = parseRels(xmlParts['xl/_rels/workbook.xml.rels']);
  const wbPr = child(wbNode, 'workbookPr')?.attrs || {};
  const date1904 = wbPr.date1904 === '1' || wbPr.date1904 === 'true';

  const themeKey = xmlParts['xl/theme/theme1.xml']
    ? 'xl/theme/theme1.xml'
    : Object.keys(xmlParts).find(k => /^xl\/theme\/theme\d+\.xml$/.test(k));
  const theme = parseTheme(themeKey ? xmlParts[themeKey] : null);
  const styles = parseStyles(xmlParts['xl/styles.xml'], theme);
  const sharedStrings = parseSharedStrings(xmlParts['xl/sharedStrings.xml'], theme, styles.indexed);

  const sheetsNode = child(wbNode, 'sheets');
  const rawSheets = children(sheetsNode, 'sheet');
  check(rawSheets.length > 0 && rawSheets.length <= 100);

  const sheets = [];
  for (const sh of rawSheets) {
    const state = sh.attrs?.state || 'visible';
    if (state === 'hidden' || state === 'veryHidden') continue;
    const target = resolveZipTarget('xl', wbRels[sh.attrs?.id]);
    if (!target || !xmlParts[target]) continue;
    sheets.push({ name: sh.attrs?.name || `Sheet ${sheets.length + 1}`, path: target });
  }
  check(sheets.length > 0);
  return { date1904, theme, styles, sharedStrings, sheets, xmlParts, mediaParts };
}

function buildOpenXmlPage(wb, sheetIndex, start) {
  const meta = wb.sheets[sheetIndex];
  const xml = wb.xmlParts[meta.path];
  const root = parseXml(xml, 350000);
  const { styles, sharedStrings, date1904, theme } = wb;

  const sheetPr = child(root, 'sheetPr');
  const tabColor = resolveColor(child(sheetPr, 'tabColor'), theme, styles.indexed, null);
  const sheetView = child(child(root, 'sheetViews'), 'sheetView');
  const showGridLines = sheetView?.attrs?.showGridLines !== '0' && sheetView?.attrs?.showGridLines !== 'false';

  const fmtPr = child(root, 'sheetFormatPr')?.attrs || {};
  const defaultColPx = excelColCharsToPx(Number(fmtPr.defaultColWidth || DEFAULT_COL_WIDTH_CHARS));
  const defaultRowPx = Math.max(16, Math.round(Number(fmtPr.defaultRowHeight || DEFAULT_ROW_HEIGHT_PT) * PT_TO_PX));

  // Column widths & hidden columns
  const colWidths = [];
  const colHidden = [];
  const setCol = (c, w, hid) => {
    if (c < 0 || c >= COLS) return;
    colWidths[c] = hid ? 0 : w;
    colHidden[c] = Boolean(hid);
  };
  let maxCol = 0;
  for (const col of children(child(root, 'cols'), 'col')) {
    const cMin = Math.max(0, Number(col.attrs?.min || 1) - 1);
    const cMax = Math.min(COLS - 1, Number(col.attrs?.max || cMin + 1) - 1);
    const hid = col.attrs?.hidden === '1' || col.attrs?.hidden === 'true';
    const w = col.attrs?.width !== undefined ? excelColCharsToPx(col.attrs.width) : defaultColPx;
    for (let c = cMin; c <= cMax; c++) setCol(c, w, hid);
  }

  // Merges (track spans starting before page `start` so page boundaries never break table layout)
  const merges = [];
  const mergeStart = Object.create(null);
  const mergeCovered = new Set();
  for (const mc of children(child(root, 'mergeCells'), 'mergeCell')) {
    const rng = parseRange(mc.attrs?.ref);
    if (!rng) continue;
    const r0 = rng.s.r, c0 = rng.s.c, r1 = Math.min(ROWS - 1, rng.e.r), c1 = Math.min(COLS - 1, rng.e.c);
    if (r0 >= ROWS || c0 >= COLS) continue;
    merges.push({ r0, c0, r1, c1 });
    if (r0 < start && r1 >= start) {
      mergeStart[`${start}:${c0}`] = { r1, c1 };
      for (let r = start; r <= r1; r++) {
        for (let c = c0; c <= c1; c++) {
          if (r !== start || c !== c0) mergeCovered.add(`${r}:${c}`);
        }
      }
    } else {
      mergeStart[`${r0}:${c0}`] = { r1, c1 };
      for (let r = r0; r <= r1; r++) {
        for (let c = c0; c <= c1; c++) {
          if (r !== r0 || c !== c0) mergeCovered.add(`${r}:${c}`);
        }
      }
    }
    maxCol = Math.max(maxCol, c1);
  }

  // Rows & cells (scan bounded range)
  const sheetData = child(root, 'sheetData');
  const rowMap = new Map();
  let maxRow = 0;
  let limited = restricted;
  for (const rowNode of children(sheetData, 'row')) {
    const r = Number(rowNode.attrs?.r || 0) - 1;
    if (!Number.isFinite(r) || r < 0) continue;
    if (r >= ROWS) { limited = true; continue; }
    const hid = rowNode.attrs?.hidden === '1' || rowNode.attrs?.hidden === 'true';
    const hasCustomHt = rowNode.attrs?.ht !== undefined;
    const htPx = hid ? 0 : (hasCustomHt ? Math.max(4, Math.min(600, Math.round(Number(rowNode.attrs.ht) * PT_TO_PX))) : defaultRowPx);
    const cellNodes = children(rowNode, 'c');
    const cells = [];
    for (const cn of cellNodes) {
      const addr = parseRef(cn.attrs?.r);
      if (!addr) continue;
      if (addr.c >= COLS) { limited = true; continue; }
      maxCol = Math.max(maxCol, addr.c);
      cells.push({ c: addr.c, node: cn });
    }
    rowMap.set(r, { htPx, hasCustomHt, hid, cells });
    maxRow = Math.max(maxRow, r);
  }

  // Drawings / embedded logos
  const sheetNameFile = meta.path.slice(meta.path.lastIndexOf('/') + 1);
  const sheetDir = meta.path.slice(0, meta.path.lastIndexOf('/'));
  const sheetRelsPath = `${sheetDir}/_rels/${sheetNameFile}.rels`;
  const allDrawings = parseDrawingsForSheet(root, sheetRelsPath, wb.xmlParts, wb.mediaParts);
  for (const im of allDrawings) {
    if (im.from) maxRow = Math.max(maxRow, Math.min(ROWS - 1, im.from.row));
    if (im.to) {
      maxRow = Math.max(maxRow, Math.min(ROWS - 1, im.to.row));
      maxCol = Math.max(maxCol, Math.min(COLS - 1, im.to.col));
    }
  }

  const count = Math.min(ROWS, maxRow + 1);
  const width = Math.min(COLS, maxCol + 1);
  const finalColWidths = [];
  for (let c = 0; c < width; c++) {
    finalColWidths.push(colWidths[c] !== undefined ? colWidths[c] : defaultColPx);
  }

  // Style deduplication palette for compact IPC payload
  const stylePalette = [];
  const styleIndexMap = new Map();
  const internStyle = (xf, overrideColor = null) => {
    if (!xf && !overrideColor) return -1;
    const f = xf?.font;
    const obj = {
      ...(xf?.bg ? { bg: xf.bg } : {}),
      ...(xf?.border?.l ? { bl: xf.border.l } : {}),
      ...(xf?.border?.r ? { br: xf.border.r } : {}),
      ...(xf?.border?.t ? { bt: xf.border.t } : {}),
      ...(xf?.border?.b ? { bb: xf.border.b } : {}),
      ...(xf?.hAlign ? { ha: xf.hAlign } : {}),
      ...(xf?.vAlign ? { va: xf.vAlign } : {}),
      ...(xf?.wrap ? { wr: 1 } : {}),
      ...(xf?.indent ? { ind: xf.indent } : {}),
      ...(xf?.rotation ? { rot: xf.rotation } : {}),
      ...(f?.name ? { fn: f.name } : {}),
      ...(f?.sz ? { fs: f.sz } : {}),
      ...(f?.b ? { b: 1 } : {}),
      ...(f?.i ? { i: 1 } : {}),
      ...(f?.u ? { u: 1 } : {}),
      ...(f?.strike ? { st: 1 } : {}),
      ...((overrideColor || f?.color) ? { fc: overrideColor || f.color } : {}),
      ...(f?.vert ? { vPos: f.vert } : {}),
    };
    const key = JSON.stringify(obj);
    if (styleIndexMap.has(key)) return styleIndexMap.get(key);
    const id = stylePalette.length;
    stylePalette.push(obj);
    styleIndexMap.set(key, id);
    return id;
  };

  // Build visible page rows
  const endRow = Math.min(start + PAGE, count);
  const rowsOut = [];
  let budget = 256 * 1024;
  for (let r = start; r < endRow; r++) {
    const rm = rowMap.get(r);
    const rowCells = new Map();
    if (rm) for (const item of rm.cells) rowCells.set(item.c, item.node);
    const outCells = [];
    for (let c = 0; c < width; c++) {
      if (colHidden[c]) continue;
      if (mergeCovered.has(`${r}:${c}`)) continue;
      const cn = rowCells.get(c);
      const merge = mergeStart[`${r}:${c}`];
      let rs = 1, cs = 1;
      if (merge) {
        rs = Math.min(merge.r1, endRow - 1) - r + 1;
        // Count visible columns inside merge span
        cs = 0;
        for (let mc = c; mc <= merge.c1 && mc < width; mc++) {
          if (!colHidden[mc]) cs++;
        }
        if (cs < 1) cs = 1;
        // Also collapse hidden rows inside merge span
        let visRs = 0;
        for (let mr = r; mr <= Math.min(merge.r1, endRow - 1); mr++) {
          if (!rowMap.get(mr)?.hid) visRs++;
        }
        rs = Math.max(1, visRs);
      }

      const styleIdx = cn?.attrs?.s !== undefined ? Number(cn.attrs.s) : 0;
      const xf = styles.cellXfs[styleIdx] || null;
      const t = cn?.attrs?.t || '';
      let value = '';
      let runs = null;
      let fmtColor = null;
      let isNum = false;

      if (cn) {
        if (t === 's') {
          const vStr = child(cn, 'v')?.text;
          const si = vStr !== undefined && vStr !== '' ? sharedStrings[Number(vStr)] : null;
          if (si) {
            value = si.text;
            runs = si.runs;
          }
        } else if (t === 'inlineStr') {
          const isNode = child(cn, 'is');
          const tDirect = child(isNode, 't');
          if (tDirect) value = tDirect.text || '';
          else {
            runs = children(isNode, 'r').map(rn => ({ t: child(rn, 't')?.text || '' }));
            value = runs.map(x => x.t).join('');
          }
        } else if (t === 'str' || t === 'e' || t === 'b') {
          const vRaw = child(cn, 'v')?.text ?? '';
          const fmtRes = formatExcelValue(vRaw, t, xf, date1904);
          value = fmtRes.text;
        } else {
          // Numeric/date/currency/percentage — cached <v> only, never evaluate <f>!
          const vRaw = child(cn, 'v')?.text ?? '';
          if (vRaw !== '') {
            isNum = true;
            const fmtRes = formatExcelValue(vRaw, 'n', xf, date1904);
            value = fmtRes.text;
            fmtColor = fmtRes.color;
          }
        }
      }

      const shown = String(value).slice(0, Math.min(2048, budget));
      budget -= shown.length;
      if (shown.length < String(value).length) {
        limited = true;
        runs = null;
      }
      const sRef = internStyle(xf, fmtColor);
      outCells.push({
        c,
        t: shown.length < String(value).length ? shown + '…' : shown,
        ...(sRef >= 0 ? { s: sRef } : {}),
        ...(rs > 1 ? { rs } : {}),
        ...(cs > 1 ? { cs } : {}),
        ...(runs && runs.length ? { runs } : {}),
        ...(isNum && (!xf || !xf.hAlign) ? { num: 1 } : {}),
      });
    }
    rowsOut.push({
      r,
      h: rm ? rm.htPx : defaultRowPx,
      customH: Boolean(rm?.hasCustomHt),
      hid: Boolean(rm?.hid),
      cells: outCells,
    });
  }

  // Filter drawings overlapping the active page slice
  const drawings = allDrawings.filter(im => {
    if (im.type === 'abs') return start === 0;
    const r0 = im.from?.row ?? 0;
    const r1 = im.to?.row ?? r0;
    return r1 >= start && r0 < endRow;
  });

  // Also include simple flat fallback sheet metadata
  return {
    rich: true,
    names: wb.sheets.map(s => s.name),
    tabColors: wb.sheets.map(s => {
      const n = parseXml(wb.xmlParts[s.path], 40000);
      return resolveColor(child(child(n, 'sheetPr'), 'tabColor'), theme, styles.indexed, null);
    }),
    index: sheetIndex,
    start,
    count,
    width,
    pageSize: PAGE,
    limited,
    showGridLines,
    tabColor,
    colWidths: finalColWidths,
    colHidden: Array.from({ length: width }, (_, c) => Boolean(colHidden[c])),
    styles: stylePalette,
    rows: rowsOut,
    drawings,
    totalWidthPx: finalColWidths.reduce((a, b) => a + b, 0),
    totalHeightPx: rowsOut.reduce((a, r) => a + (r.hid ? 0 : r.h), 0),
  };
}

/* ==================== CSV Reader (plain literal values, unchanged safety) ==================== */
function readCsv(bytes) {
  check(bytes.length <= 4 * MB);
  const text = decoder.decode(bytes);
  check(!text.includes('\0'));
  const first = text.slice(0, 8192).split(/\r?\n/, 1)[0].replace(/"(?:[^"]|"")*"/g, '');
  const sep = [',', ';', '\t'].sort((a, b) => first.split(b).length - first.split(a).length)[0];
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i <= text.length; i++) {
    const ch = text[i];
    if (ch === '"' && (quoted || !field)) {
      if (quoted && text[i + 1] === '"') { field += '"'; i++; }
      else quoted = !quoted;
    } else if (!quoted && (ch === sep || ch === '\n' || ch === '\r' || ch === undefined)) {
      if (ch === undefined && !field && !row.length && rows.length) break;
      if (row.length < COLS) row.push(field);
      else restricted = true;
      field = '';
      if (ch === sep) continue;
      if (ch === '\r' && text[i + 1] === '\n') i++;
      rows.push(row);
      row = [];
      if (rows.length === ROWS) { restricted ||= i + 1 < text.length; break; }
    } else if (field.length < 2048) field += ch;
    else restricted = true;
  }
  check(!quoted);
  return rows;
}

/* ==================== Legacy BIFF8 (.xls) Page Builder ==================== */
function buildLegacyXlsPage(book, sheetIndex, start) {
  const sheet = book.Sheets[sheetNames[sheetIndex]];
  const last = XLSX.utils.decode_range(sheet['!fullref'] || sheet['!ref'] || 'A1').e;
  const count = Math.min(ROWS, last.r + 1);
  const width = Math.min(COLS, last.c + 1);
  const colsMeta = sheet['!cols'] || [];
  const rowsMeta = sheet['!rows'] || [];
  const colWidths = [];
  const colHidden = [];
  for (let c = 0; c < width; c++) {
    const cm = colsMeta[c];
    const hid = Boolean(cm?.hidden);
    colHidden.push(hid);
    colWidths.push(hid ? 0 : (cm?.wpx ? Math.max(14, Math.min(900, Math.round(cm.wpx))) : (cm?.wch ? excelColCharsToPx(cm.wch) : excelColCharsToPx(DEFAULT_COL_WIDTH_CHARS))));
  }
  const mergeStart = Object.create(null);
  const mergeCovered = new Set();
  for (const m of (sheet['!merges'] || [])) {
    mergeStart[`${m.s.r}:${m.s.c}`] = { r1: Math.min(ROWS - 1, m.e.r), c1: Math.min(COLS - 1, m.e.c) };
    for (let r = m.s.r; r <= m.e.r; r++) {
      for (let c = m.s.c; c <= m.e.c; c++) {
        if (r !== m.s.r || c !== m.s.c) mergeCovered.add(`${r}:${c}`);
      }
    }
  }
  const endRow = Math.min(start + PAGE, count);
  const rowsOut = [];
  let limited = restricted || last.r >= ROWS || last.c >= COLS;
  let budget = 256 * 1024;
  for (let r = start; r < endRow; r++) {
    const rm = rowsMeta[r];
    const hid = Boolean(rm?.hidden);
    const h = hid ? 0 : (rm?.hpx ? Math.max(14, Math.round(rm.hpx)) : (rm?.hpt ? Math.max(14, Math.round(rm.hpt * PT_TO_PX)) : Math.round(DEFAULT_ROW_HEIGHT_PT * PT_TO_PX)));
    const outCells = [];
    for (let c = 0; c < width; c++) {
      if (colHidden[c] || mergeCovered.has(`${r}:${c}`)) continue;
      const cell = sheet[XLSX.utils.encode_cell({ r, c })];
      const merge = mergeStart[`${r}:${c}`];
      let rs = 1, cs = 1;
      if (merge) {
        rs = Math.min(merge.r1, endRow - 1) - r + 1;
        cs = Math.min(merge.c1, width - 1) - c + 1;
      }
      const value = String(cell?.w ?? cell?.v ?? '');
      const shown = value.slice(0, Math.min(2048, budget));
      budget -= shown.length;
      if (shown.length < value.length) limited = true;
      outCells.push({
        c,
        t: shown.length < value.length ? shown + '…' : shown,
        ...(rs > 1 ? { rs } : {}),
        ...(cs > 1 ? { cs } : {}),
        ...(cell?.t === 'n' ? { num: 1 } : {}),
      });
    }
    rowsOut.push({ r, h, customH: Boolean(rm?.hpx || rm?.hpt), hid, cells: outCells });
  }
  return {
    rich: true,
    legacyXls: true,
    names: sheetNames,
    tabColors: sheetNames.map(() => null),
    index: sheetIndex,
    start,
    count,
    width,
    pageSize: PAGE,
    limited,
    showGridLines: true,
    colWidths,
    colHidden,
    styles: [],
    rows: rowsOut,
    drawings: [],
    totalWidthPx: colWidths.reduce((a, b) => a + b, 0),
    totalHeightPx: rowsOut.reduce((a, r) => a + (r.hid ? 0 : r.h), 0),
  };
}

async function load(kind, bytes) {
  xlsxBook = null;
  legacyBook = null;
  csvRows = null;
  restricted = false;

  if (kind === 'docx') {
    const { xmlParts } = await extractOfficeArchive(bytes, true);
    return postMessage({ xml: xmlParts['word/document.xml'] });
  }
  if (kind === 'csv') {
    csvRows = readCsv(bytes);
    sheetNames = ['CSV'];
    return showPage(0, 0);
  }

  importScripts('/sheetjs.js');
  if (kind === 'xlsx') {
    const extracted = await extractOfficeArchive(bytes, false);
    xlsxBook = parseOpenXmlWorkbook(extracted);
    sheetNames = xlsxBook.sheets.map(s => s.name);
    return showPage(0, 0);
  }

  // Legacy BIFF8 (.xls)
  check(kind === 'xls' && bytes.length <= 4 * MB &&
    [208, 207, 17, 224, 161, 177, 26, 225].every((v, i) => bytes[i] === v));
  legacyBook = XLSX.read(bytes, {
    sheetRows: ROWS + 1,
    cellFormula: false,
    cellHTML: false,
    cellText: true,
    cellStyles: true,
    cellNF: true,
    bookVBA: false,
    type: 'array',
  });
  check(legacyBook.SheetNames.length <= 100);
  sheetNames = legacyBook.SheetNames.filter((name, i) => !legacyBook.Workbook?.Sheets?.[i]?.Hidden && Object.hasOwn(legacyBook.Sheets, name));
  check(sheetNames.length > 0);
  showPage(0, 0);
}

function showPage(index, start) {
  if (xlsxBook) {
    const safeIdx = Math.max(0, Math.min(xlsxBook.sheets.length - 1, Number(index || 0)));
    return postMessage(buildOpenXmlPage(xlsxBook, safeIdx, Math.max(0, Number(start || 0))));
  }
  if (legacyBook) {
    const safeIdx = Math.max(0, Math.min(sheetNames.length - 1, Number(index || 0)));
    return postMessage(buildLegacyXlsPage(legacyBook, safeIdx, Math.max(0, Number(start || 0))));
  }
  // Plain CSV output (keeps exact natural scrollable grid expected by mobile CSV test).
  const count = Math.min(ROWS, csvRows.length);
  const width = Math.min(COLS, Math.max(0, ...csvRows.map(row => row.length)));
  const rows = [];
  let limited = restricted || csvRows.length > ROWS;
  let budget = 256 * 1024;
  for (let r = start; r < Math.min(start + PAGE, count); r++) {
    const row = [];
    for (let c = 0; c < width; c++) {
      const value = String(csvRows[r][c] ?? '');
      const shown = value.slice(0, Math.min(2048, budget));
      budget -= shown.length;
      if (shown.length < value.length) limited = true;
      row.push(shown.length < value.length ? shown + '…' : shown);
    }
    rows.push(row);
  }
  postMessage({ names: sheetNames, index: 0, rows, count, start, width, limited, pageSize: PAGE });
}

self.onmessage = async ({ data }) => {
  try {
    if (data.buffer) await load(data.kind, new Uint8Array(data.buffer));
    else showPage(data.index, data.start);
  } catch {
    postMessage({ error: true });
  }
};
