import { createRequire } from 'node:module';
import path from 'node:path';
import zlib from 'node:zlib';
import { HttpError } from '../core/validation.mjs';

const require = createRequire(import.meta.url);

let cachedXlsx = null;
function getSheetJs() {
  if (!cachedXlsx) {
    cachedXlsx = require('../../public/js/vendor/sheetjs.js');
  }
  return cachedXlsx;
}

const MAX_ZIP_ENTRIES = 600;
const MAX_ZIP_TOTAL_UNCOMPRESSED = 25 * 1024 * 1024;
const MAX_ZIP_ENTRY_UNCOMPRESSED = 12 * 1024 * 1024;
const MAX_ZIP_RATIO = 100;
const MAX_PDF_TOTAL_DECOMPRESSED = 24 * 1024 * 1024;
const MAX_SHEET_ROWS = 300;
const MAX_SHEET_COLS = 40;
const DEFAULT_MAX_TEXT_CHARS = 64_000;
const DEFAULT_MAX_SCAN_BYTES = 6 * 1024 * 1024;

const IMAGE_EXT_MIME = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.bmp', 'image/bmp'],
  ['.tif', 'image/tiff'],
  ['.tiff', 'image/tiff'],
]);

const MCP_DIRECT_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

const SPREADSHEET_EXTS = new Set(['.xlsx', '.xlsm', '.xlsb', '.xls', '.ods']);
const TEXT_EXTS = new Set(['.txt', '.md', '.json', '.xml', '.yaml', '.yml', '.log', '.ini', '.conf']);
const DELIMITED_EXTS = new Set(['.csv', '.tsv']);

function xmlDecode(str) {
  return String(str || '').replace(/&(#x?[0-9a-f]+|lt|gt|amp|quot|apos);/gi, (_, ent) => {
    const low = ent.toLowerCase();
    if (low === 'lt') return '<';
    if (low === 'gt') return '>';
    if (low === 'amp') return '&';
    if (low === 'quot') return '"';
    if (low === 'apos') return "'";
    if (low.startsWith('#x')) {
      const cp = parseInt(low.slice(2), 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    }
    if (low.startsWith('#')) {
      const cp = parseInt(low.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    }
    return '';
  });
}

function assertSafeXml(xml, label) {
  if (/<!(?:DOCTYPE|ENTITY)\b/i.test(xml)) {
    throw new HttpError(422, `Небезопасная XML-структура в ${label} (DOCTYPE/ENTITY запрещены)`, 'UNSAFE_DOCUMENT_XML');
  }
}

/* ================= Bounded ZIP Reader for OOXML (.docx) ================= */

function readZipEntries(buf, allowedPrefixes = []) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    throw new HttpError(422, 'Повреждённый OOXML/ZIP-документ', 'INVALID_DOCX');
  }
  const minOff = Math.max(0, buf.length - 65557);
  let eocdOff = -1;
  for (let i = buf.length - 22; i >= minOff; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOff = i;
      break;
    }
  }
  if (eocdOff < 0) {
    throw new HttpError(422, 'Не найдена таблица оглавления ZIP (.docx)', 'INVALID_DOCX');
  }
  const totalEntries = buf.readUInt16LE(eocdOff + 10);
  const cdSize = buf.readUInt32LE(eocdOff + 12);
  const cdOff = buf.readUInt32LE(eocdOff + 16);
  if (totalEntries > MAX_ZIP_ENTRIES || cdOff + cdSize > buf.length) {
    throw new HttpError(422, 'Слишком много записей или некорректный размер ZIP (.docx)', 'DOCUMENT_LIMIT_EXCEEDED');
  }

  const out = new Map();
  let ptr = cdOff;
  let totalUncompressed = 0;
  for (let idx = 0; idx < totalEntries; idx++) {
    if (ptr + 46 > buf.length || buf.readUInt32LE(ptr) !== 0x02014b50) break;
    const method = buf.readUInt16LE(ptr + 10);
    const compSize = buf.readUInt32LE(ptr + 20);
    const uncompSize = buf.readUInt32LE(ptr + 24);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localHdrOff = buf.readUInt32LE(ptr + 42);
    const rawName = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    ptr += 46 + nameLen + extraLen + commentLen;

    const cleanName = rawName.replace(/\\/g, '/');
    if (cleanName.includes('..') || cleanName.startsWith('/')) continue;
    const wanted = !allowedPrefixes.length || allowedPrefixes.some(p => cleanName === p || cleanName.startsWith(p));
    if (!wanted) continue;

    if (uncompSize > MAX_ZIP_ENTRY_UNCOMPRESSED) {
      throw new HttpError(422, `Секция ${cleanName} превышает допустимый размер распаковки`, 'DOCUMENT_LIMIT_EXCEEDED');
    }
    if (compSize > 0 && uncompSize / compSize > MAX_ZIP_RATIO && uncompSize > 1024 * 1024) {
      throw new HttpError(422, `Подозрительный коэффициент сжатия ZIP в ${cleanName}`, 'DOCUMENT_LIMIT_EXCEEDED');
    }
    totalUncompressed += uncompSize;
    if (totalUncompressed > MAX_ZIP_TOTAL_UNCOMPRESSED) {
      throw new HttpError(422, 'Суммарный распакованный размер документа превышает 25 МБ', 'DOCUMENT_LIMIT_EXCEEDED');
    }
    if (localHdrOff + 30 > buf.length || buf.readUInt32LE(localHdrOff) !== 0x04034b50) {
      throw new HttpError(422, 'Повреждённый локальный заголовок ZIP', 'INVALID_DOCX');
    }
    const lNameLen = buf.readUInt16LE(localHdrOff + 26);
    const lExtraLen = buf.readUInt16LE(localHdrOff + 28);
    const dataStart = localHdrOff + 30 + lNameLen + lExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > buf.length) {
      throw new HttpError(422, 'Обрезанные данные внутри ZIP-архива', 'INVALID_DOCX');
    }
    const slice = buf.subarray(dataStart, dataEnd);
    let entryBuf;
    if (method === 0) {
      entryBuf = Buffer.from(slice);
    } else if (method === 8) {
      entryBuf = zlib.inflateRawSync(slice, { maxOutputLength: MAX_ZIP_ENTRY_UNCOMPRESSED });
    } else {
      continue;
    }
    out.set(cleanName, entryBuf);
  }
  return out;
}

/* ================= DOCX Extraction (Paragraphs & Tables) ================= */

function extractParagraphText(pXml) {
  const cleaned = pXml
    .replace(/<w:delText\b[^>]*>[\s\S]*?<\/w:delText>/gi, '')
    .replace(/<w:instrText\b[^>]*>[\s\S]*?<\/w:instrText>/gi, '');
  let out = '';
  const tokenRe = /<w:tab\s*\/>|<w:(?:br|cr)(?:\s+[^>]*)?\/>|<w:t(?:\s+[^>]*)?>([\s\S]*?)<\/w:t>/gi;
  let m;
  while ((m = tokenRe.exec(cleaned)) !== null) {
    if (m[1] !== undefined) out += xmlDecode(m[1]);
    else if (/^<w:tab/i.test(m[0])) out += '\t';
    else out += '\n';
  }
  return out.trim();
}

function parseWordTable(tblXml) {
  const rows = [];
  const rowRe = /<w:tr(?:\s+[^>]*)?>([\s\S]*?)<\/w:tr>/gi;
  let rm;
  while ((rm = rowRe.exec(tblXml)) !== null) {
    const cells = [];
    const cellRe = /<w:tc(?:\s+[^>]*)?>([\s\S]*?)<\/w:tc>/gi;
    let cm;
    while ((cm = cellRe.exec(rm[1])) !== null) {
      const cellParagraphs = [];
      const pRe = /<w:p(?:\s+[^>]*)?>([\s\S]*?)<\/w:p>/gi;
      let pm;
      while ((pm = pRe.exec(cm[1])) !== null) {
        const t = extractParagraphText(pm[1]);
        if (t) cellParagraphs.push(t);
      }
      cells.push(cellParagraphs.join('\n').trim());
    }
    if (cells.length > 0 && cells.some(c => c !== '')) rows.push(cells);
  }
  return rows;
}

function parseDocxBuffer(buf, maxTextChars) {
  const entries = readZipEntries(buf, ['word/document.xml', 'word/header', 'word/footer', 'word/media/']);
  const docBuf = entries.get('word/document.xml');
  if (!docBuf) {
    throw new HttpError(422, 'Отсутствует word/document.xml внутри .docx', 'INVALID_DOCX');
  }
  const docXml = docBuf.toString('utf8');
  assertSafeXml(docXml, 'word/document.xml');

  const bodyMatch = /<w:body(?:\s+[^>]*)?>([\s\S]*?)<\/w:body>/i.exec(docXml);
  const bodyXml = bodyMatch ? bodyMatch[1] : docXml;

  // Walk top-level paragraphs and tables in document order without duplicating nested table paragraphs
  const blocks = [];
  const tables = [];
  const chunkRe = /<w:tbl(?:\s+[^>]*)?>[\s\S]*?<\/w:tbl>|<w:p(?:\s+[^>]*)?>[\s\S]*?<\/w:p>/gi;
  let m;
  let tableIdx = 0;
  while ((m = chunkRe.exec(bodyXml)) !== null) {
    const frag = m[0];
    if (/^<w:tbl/i.test(frag)) {
      const rows = parseWordTable(frag);
      if (rows.length) {
        tableIdx += 1;
        const headers = rows[0];
        tables.push({ tableIndex: tableIdx, headers, rows });
        blocks.push(
          `[Таблица ${tableIdx}]\n` +
          rows.map(r => '| ' + r.map(c => c.replace(/\|/g, '\\|').replace(/\n+/g, ' ')).join(' | ') + ' |').join('\n')
        );
      }
    } else {
      const txt = extractParagraphText(frag);
      if (txt) blocks.push(txt);
    }
  }

  // Append non-empty headers/footers for contract/act metadata often stored there
  const extraKeys = [...entries.keys()]
    .filter(k => /^word\/(?:header|footer)\d*\.xml$/i.test(k))
    .sort();
  const headerLines = [];
  for (const k of extraKeys) {
    const xml = entries.get(k).toString('utf8');
    assertSafeXml(xml, k);
    const pRe = /<w:p(?:\s+[^>]*)?>([\s\S]*?)<\/w:p>/gi;
    let pm;
    while ((pm = pRe.exec(xml)) !== null) {
      const t = extractParagraphText(pm[1]);
      if (t) headerLines.push(t);
    }
  }

  const fullTextParts = [];
  if (headerLines.length) fullTextParts.push(`[Колонтитулы]\n${headerLines.join('\n')}`);
  if (blocks.length) fullTextParts.push(blocks.join('\n\n'));
  const combined = fullTextParts.join('\n\n').trim();
  const mediaCount = [...entries.keys()].filter(k => k.startsWith('word/media/')).length;
  const alnumCount = combined.replace(/[^0-9A-Za-z\u0400-\u04FF\u0530-\u058F]/g, '').length;
  const isScan = alnumCount < 20 && mediaCount > 0;

  return {
    kind: 'docx',
    isScan,
    mediaCount,
    text: combined.slice(0, maxTextChars),
    textTruncated: combined.length > maxTextChars,
    tables,
  };
}

/* ================= Spreadsheet Extraction (XLSX/XLS/ODS via SheetJS) ================= */

function parseSpreadsheetBuffer(buf, ext, maxTextChars) {
  const XLSX = getSheetJs();
  const wb = ext === '.csv' || ext === '.tsv'
    ? XLSX.read(buf.toString('utf8'), { type: 'string', raw: false })
    : XLSX.read(buf, { type: 'buffer', cellDates: true, cellFormula: false });

  const sheets = [];
  const tables = [];
  const textSections = [];

  for (const name of wb.SheetNames || []) {
    const ws = wb.Sheets[name];
    if (!ws) continue;
    const rawRows = XLSX.utils.sheet_to_json(ws, {
      header: 1,
      defval: '',
      blankrows: false,
      raw: false,
    });

    // Trim completely empty rows and empty trailing columns
    const cleaned = [];
    let maxColSeen = 0;
    for (const r of rawRows) {
      if (!Array.isArray(r)) continue;
      const sliced = r.slice(0, MAX_SHEET_COLS).map(cell => {
        if (cell === null || cell === undefined) return '';
        return String(cell).trim();
      });
      while (sliced.length && sliced[sliced.length - 1] === '') sliced.pop();
      if (sliced.length === 0) continue;
      maxColSeen = Math.max(maxColSeen, sliced.length);
      cleaned.push(sliced);
      if (cleaned.length >= MAX_SHEET_ROWS) break;
    }
    const normalizedRows = cleaned.map(r => {
      const padded = r.slice();
      while (padded.length < maxColSeen) padded.push('');
      return padded;
    });
    const truncated = rawRows.length > MAX_SHEET_ROWS;
    const headers = normalizedRows.length ? normalizedRows[0] : [];
    sheets.push({
      name,
      totalRows: rawRows.length,
      returnedRows: normalizedRows.length,
      columns: maxColSeen,
      truncated,
      rows: normalizedRows,
    });
    tables.push({
      sheet: name,
      headers,
      rows: normalizedRows,
    });

    const mdLines = normalizedRows.map(r => '| ' + r.map(c => c.replace(/\|/g, '\\|').replace(/\n+/g, ' ')).join(' | ') + ' |');
    textSections.push(`## Лист: ${name} (${normalizedRows.length}/${rawRows.length} строк)\n${mdLines.join('\n')}`);
  }

  const combined = textSections.join('\n\n').trim();
  return {
    kind: ext === '.csv' || ext === '.tsv' ? 'delimited' : 'spreadsheet',
    isScan: false,
    sheets,
    tables,
    text: combined.slice(0, maxTextChars),
    textTruncated: combined.length > maxTextChars,
  };
}

/* ================= Pure-Node PDF Parser & Scan Detector ================= */

const WIN_ANSI_EXTRA = new Map([
  [0x80, 0x20ac], [0x82, 0x201a], [0x83, 0x0192], [0x84, 0x201e], [0x85, 0x2026],
  [0x86, 0x2020], [0x87, 0x2021], [0x88, 0x02c6], [0x89, 0x2030], [0x8a, 0x0160],
  [0x8b, 0x2039], [0x8c, 0x0152], [0x8e, 0x017d], [0x91, 0x2018], [0x92, 0x2019],
  [0x93, 0x201c], [0x94, 0x201d], [0x95, 0x2022], [0x96, 0x2013], [0x97, 0x2014],
  [0x98, 0x02dc], [0x99, 0x2122], [0x9a, 0x0161], [0x9b, 0x203a], [0x9c, 0x0153],
  [0x9e, 0x017e], [0x9f, 0x0178],
]);

function decodeWinAnsiBytes(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    const mapped = WIN_ANSI_EXTRA.get(b);
    out += mapped ? String.fromCodePoint(mapped) : String.fromCharCode(b);
  }
  return out;
}

function decodeHexToCodePoints(hexStr) {
  const clean = hexStr.replace(/\s+/g, '');
  if (!clean) return '';
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  const buf = Buffer.from(padded, 'hex');
  if (buf.length >= 2 && ((buf[0] === 0xfe && buf[1] === 0xff) || (buf.length % 2 === 0 && buf[0] === 0x00 && buf.some((v, idx) => idx % 2 === 0 && v === 0x04 || v === 0x05)))) {
    let s = '';
    const start = buf[0] === 0xfe && buf[1] === 0xff ? 2 : 0;
    for (let i = start; i + 1 < buf.length; i += 2) {
      const cp = (buf[i] << 8) | buf[i + 1];
      if (cp > 0) s += String.fromCodePoint(cp);
    }
    return s;
  }
  return decodeWinAnsiBytes(buf);
}

function parseToUnicodeCmap(text) {
  const map = new Map();
  let codeLenBytes = 1;
  const codeRange = /begincodespacerange\s*<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/i.exec(text);
  if (codeRange) codeLenBytes = Math.max(1, Math.round(codeRange[1].length / 2));

  const bfCharRe = /beginbfchar([\s\S]*?)endbfchar/gi;
  let m;
  while ((m = bfCharRe.exec(text)) !== null) {
    const pairRe = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g;
    let pm;
    while ((pm = pairRe.exec(m[1])) !== null) {
      const dst = Buffer.from(pm[2], 'hex');
      let unicode = '';
      for (let i = 0; i + 1 < dst.length; i += 2) {
        unicode += String.fromCodePoint((dst[i] << 8) | dst[i + 1]);
      }
      if (unicode) map.set(pm[1].toUpperCase(), unicode);
    }
  }

  const bfRangeRe = /beginbfrange([\s\S]*?)endbfrange/gi;
  while ((m = bfRangeRe.exec(text)) !== null) {
    const lines = m[1].split(/[\r\n]+/);
    for (const line of lines) {
      const rm = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/.exec(line);
      if (rm) {
        const start = parseInt(rm[1], 16);
        const end = parseInt(rm[2], 16);
        let target = parseInt(rm[3], 16);
        const hexWidth = rm[1].length;
        for (let code = start; code <= end && code - start <= 512; code++) {
          map.set(code.toString(16).toUpperCase().padStart(hexWidth, '0'), String.fromCodePoint(target));
          target += 1;
        }
      }
    }
  }
  return map.size ? { map, codeLenBytes } : null;
}

function decodePdfLiteralBytes(raw) {
  const bytes = [];
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch !== '\\') {
      bytes.push(ch.charCodeAt(0) & 0xff);
      continue;
    }
    i += 1;
    if (i >= raw.length) break;
    const esc = raw[i];
    if (esc === 'n') bytes.push(10);
    else if (esc === 'r') bytes.push(13);
    else if (esc === 't') bytes.push(9);
    else if (esc === 'b') bytes.push(8);
    else if (esc === 'f') bytes.push(12);
    else if (esc === '(' || esc === ')' || esc === '\\') bytes.push(esc.charCodeAt(0));
    else if (esc >= '0' && esc <= '7') {
      let oct = esc;
      for (let k = 0; k < 2 && i + 1 < raw.length && raw[i + 1] >= '0' && raw[i + 1] <= '7'; k++) {
        i += 1;
        oct += raw[i];
      }
      bytes.push(parseInt(oct, 8) & 0xff);
    } else {
      bytes.push(esc.charCodeAt(0) & 0xff);
    }
  }
  return Buffer.from(bytes);
}

function decodePdfToken(rawToken, cmap) {
  if (!rawToken) return '';
  if (rawToken.startsWith('<')) {
    const hex = rawToken.slice(1, -1).replace(/\s+/g, '');
    if (cmap && cmap.map.size) {
      const width = cmap.codeLenBytes * 2;
      let out = '';
      for (let i = 0; i + width <= hex.length; i += width) {
        const key = hex.slice(i, i + width).toUpperCase();
        out += cmap.map.get(key) ?? String.fromCodePoint(parseInt(key, 16) || 32);
      }
      if (out) return out;
    }
    return decodeHexToCodePoints(hex);
  }
  if (rawToken.startsWith('(')) {
    const rawBuf = decodePdfLiteralBytes(rawToken.slice(1, -1));
    if (rawBuf.length >= 2 && rawBuf[0] === 0xfe && rawBuf[1] === 0xff) {
      return rawBuf.subarray(2).swap16().toString('utf16le');
    }
    return decodeWinAnsiBytes(rawBuf);
  }
  return '';
}

function parsePdfContentStream(contentStr, combinedCmap) {
  const fragments = [];
  const btRe = /BT\b([\s\S]*?)ET\b/g;
  let bt;
  while ((bt = btRe.exec(contentStr)) !== null) {
    const body = bt[1];
    let x = 0;
    let y = 0;
    // Tokenize literals (...), hex <...>, arrays [...], and operators
    let i = 0;
    const args = [];
    while (i < body.length) {
      const c = body[i];
      if (/\s/.test(c)) { i++; continue; }
      if (c === '%') {
        const nl = body.indexOf('\n', i);
        i = nl < 0 ? body.length : nl + 1;
        continue;
      }
      if (c === '(') {
        let depth = 1;
        let j = i + 1;
        while (j < body.length && depth > 0) {
          if (body[j] === '\\') { j += 2; continue; }
          if (body[j] === '(') depth += 1;
          else if (body[j] === ')') depth -= 1;
          j += 1;
        }
        args.push(body.slice(i, j));
        i = j;
        continue;
      }
      if (c === '<' && body[i + 1] !== '<') {
        const end = body.indexOf('>', i + 1);
        if (end < 0) break;
        args.push(body.slice(i, end + 1));
        i = end + 1;
        continue;
      }
      if (c === '[') {
        let j = i + 1;
        const inner = [];
        while (j < body.length && body[j] !== ']') {
          if (/\s/.test(body[j])) { j++; continue; }
          if (body[j] === '(') {
            let depth = 1;
            let k = j + 1;
            while (k < body.length && depth > 0) {
              if (body[k] === '\\') { k += 2; continue; }
              if (body[k] === '(') depth += 1;
              else if (body[k] === ')') depth -= 1;
              k += 1;
            }
            inner.push(body.slice(j, k));
            j = k;
            continue;
          }
          if (body[j] === '<') {
            const end = body.indexOf('>', j + 1);
            if (end < 0) break;
            inner.push(body.slice(j, end + 1));
            j = end + 1;
            continue;
          }
          j++;
        }
        args.push(inner);
        i = j + 1;
        continue;
      }
      // Number or keyword/name
      let j = i + 1;
      while (j < body.length && !/[\s()<>[\]{}/%]/.test(body[j])) j++;
      const word = body.slice(i, j);
      i = j;
      if (word === 'Tm' && args.length >= 6) {
        const nums = args.slice(-6).map(Number);
        if (nums.every(Number.isFinite)) { x = nums[4]; y = nums[5]; }
        args.length = 0;
      } else if ((word === 'Td' || word === 'TD') && args.length >= 2) {
        const dx = Number(args[args.length - 2]);
        const dy = Number(args[args.length - 1]);
        if (Number.isFinite(dx) && Number.isFinite(dy)) { x += dx; y += dy; }
        args.length = 0;
      } else if (word === 'T*') {
        y -= 12;
        args.length = 0;
      } else if ((word === 'Tj' || word === "'" || word === '"') && args.length >= 1) {
        if (word !== 'Tj') y -= 12;
        const tok = args[args.length - 1];
        const txt = typeof tok === 'string' ? decodePdfToken(tok, combinedCmap) : '';
        if (txt.trim()) fragments.push({ x, y, text: txt });
        args.length = 0;
      } else if (word === 'TJ' && args.length >= 1) {
        const arr = args[args.length - 1];
        if (Array.isArray(arr)) {
          const joined = arr.map(t => decodePdfToken(t, combinedCmap)).join('');
          if (joined.trim()) fragments.push({ x, y, text: joined });
        }
        args.length = 0;
      } else if (/^[-+]?\d*\.?\d+$/.test(word)) {
        args.push(word);
      } else {
        args.length = 0;
      }
    }
  }
  return fragments;
}

function inflatePdfStreamBounded(rawBytes) {
  try {
    return zlib.inflateSync(rawBytes, { maxOutputLength: MAX_ZIP_ENTRY_UNCOMPRESSED });
  } catch {
    try {
      return zlib.inflateRawSync(rawBytes, { maxOutputLength: MAX_ZIP_ENTRY_UNCOMPRESSED });
    } catch {
      return null;
    }
  }
}

function parsePdfBuffer(buf, maxTextChars) {
  const latin = buf.toString('latin1');
  if (!latin.startsWith('%PDF-')) {
    throw new HttpError(422, 'Файл не является корректным PDF-документом', 'INVALID_PDF');
  }

  const pageMatches = latin.match(/\/Type\s*\/Page\b(?!s)/g);
  const pageCount = Math.max(1, pageMatches ? pageMatches.length : 1);
  const imageMatches = latin.match(/\/Subtype\s*\/Image\b/g);
  const inlineImageMatches = latin.match(/\bBI[\s\r\n]/g);
  const imageCount = (imageMatches ? imageMatches.length : 0) + (inlineImageMatches ? inlineImageMatches.length : 0);

  // Extract all streams (bounded total decompressed bytes)
  const decompressedStreams = [];
  let totalDecompressed = 0;
  let idx = 0;
  while (idx < latin.length) {
    const stStart = latin.indexOf('stream', idx);
    if (stStart < 0) break;
    const dictBack = latin.slice(Math.max(0, stStart - 512), stStart);
    let bodyStart = stStart + 6;
    if (latin[bodyStart] === '\r' && latin[bodyStart + 1] === '\n') bodyStart += 2;
    else if (latin[bodyStart] === '\n' || latin[bodyStart] === '\r') bodyStart += 1;
    const stEnd = latin.indexOf('endstream', bodyStart);
    if (stEnd < 0) break;
    let bodyEnd = stEnd;
    if (bodyEnd > bodyStart && latin[bodyEnd - 1] === '\n') bodyEnd -= 1;
    if (bodyEnd > bodyStart && latin[bodyEnd - 1] === '\r') bodyEnd -= 1;
    idx = stEnd + 9;

    const isImage = /\/Subtype\s*\/Image\b/.test(dictBack);
    if (isImage) continue;

    const rawSlice = buf.subarray(bodyStart, bodyEnd);
    const isFlate = /\/FlateDecode\b/.test(dictBack);
    let decoded = rawSlice;
    if (isFlate) {
      decoded = inflatePdfStreamBounded(rawSlice);
      if (!decoded) continue;
    }
    totalDecompressed += decoded.length;
    if (totalDecompressed > MAX_PDF_TOTAL_DECOMPRESSED) break;
    decompressedStreams.push(decoded.toString('latin1'));
  }

  // First collect any ToUnicode CMaps across streams
  const mergedCmap = new Map();
  let codeLenBytes = 1;
  for (const s of decompressedStreams) {
    if (s.includes('beginbfchar') || s.includes('beginbfrange')) {
      const parsed = parseToUnicodeCmap(s);
      if (parsed) {
        codeLenBytes = Math.max(codeLenBytes, parsed.codeLenBytes);
        for (const [k, v] of parsed.map.entries()) mergedCmap.set(k, v);
      }
    }
  }
  const cmapObj = mergedCmap.size ? { map: mergedCmap, codeLenBytes } : null;

  const allFragments = [];
  for (const s of decompressedStreams) {
    if (!s.includes('BT') || !s.includes('ET')) continue;
    allFragments.push(...parsePdfContentStream(s, cmapObj));
  }

  // Fallback directly inside uncompressed latin text if streams weren't used
  if (!allFragments.length && latin.includes('BT') && latin.includes('ET')) {
    allFragments.push(...parsePdfContentStream(latin, cmapObj));
  }

  // Group fragments by Y coordinate into visual rows and detect tables
  const rowGroups = [];
  for (const frag of allFragments) {
    let target = rowGroups.find(g => Math.abs(g.y - frag.y) <= 2.5);
    if (!target) {
      target = { y: frag.y, cells: [] };
      rowGroups.push(target);
    }
    target.cells.push({ x: frag.x, text: frag.text.trim() });
  }
  const lines = [];
  const multiColumnRows = [];
  for (const row of rowGroups) {
    row.cells.sort((a, b) => a.x - b.x);
    const nonEmpty = row.cells.map(c => c.text).filter(Boolean);
    if (!nonEmpty.length) continue;
    lines.push(nonEmpty.join('  '));
    if (nonEmpty.length >= 2) multiColumnRows.push(nonEmpty);
  }

  const combined = lines.join('\n').trim();
  const tables = multiColumnRows.length >= 2
    ? [{ tableIndex: 1, headers: multiColumnRows[0], rows: multiColumnRows }]
    : [];
  const alnumChars = combined.replace(/[^0-9A-Za-z\u0400-\u04FF\u0530-\u058F]/g, '').length;
  const isScan = alnumChars < 25 && (imageCount > 0 || allFragments.length === 0);

  return {
    kind: isScan ? 'pdf_scan' : 'pdf',
    isScan,
    pageCount,
    imageCount,
    text: combined.slice(0, maxTextChars),
    textTruncated: combined.length > maxTextChars,
    tables,
  };
}

/* ================= Unified Public API ================= */

function detectMimeFromMagic(buf, ext, fallbackMime) {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'GIF8') return 'image/gif';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (buf.length >= 5 && buf.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (ext && IMAGE_EXT_MIME.has(ext)) return IMAGE_EXT_MIME.get(ext);
  return fallbackMime || 'application/octet-stream';
}

export function extractDocumentForMcp({
  buffer,
  fileName = 'document',
  mimeType = '',
  maxTextChars = DEFAULT_MAX_TEXT_CHARS,
  maxScanBytes = DEFAULT_MAX_SCAN_BYTES,
}) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || '');
  const ext = path.extname(String(fileName || '')).toLowerCase();
  const detectedMime = detectMimeFromMagic(buf, ext, mimeType);

  if (IMAGE_EXT_MIME.has(ext) || IMAGE_EXT_MIME.has(`.${detectedMime.split('/')[1] || ''}`) || detectedMime.startsWith('image/')) {
    const tooLargeForInline = buf.length > maxScanBytes;
    return {
      kind: 'image_scan',
      isScan: true,
      mimeType: detectedMime,
      sizeBytes: buf.length,
      text: '',
      tables: [],
      returnRawFile: !tooLargeForInline,
      rawTooLarge: tooLargeForInline,
      rawBase64: !tooLargeForInline ? buf.toString('base64') : null,
      supportsMcpImageBlock: !tooLargeForInline && MCP_DIRECT_IMAGE_MIMES.has(detectedMime),
    };
  }

  if (ext === '.pdf' || detectedMime === 'application/pdf') {
    const pdfRes = parsePdfBuffer(buf, maxTextChars);
    const tooLargeForInline = buf.length > maxScanBytes;
    return {
      ...pdfRes,
      mimeType: 'application/pdf',
      sizeBytes: buf.length,
      returnRawFile: pdfRes.isScan && !tooLargeForInline,
      rawTooLarge: pdfRes.isScan && tooLargeForInline,
      rawBase64: pdfRes.isScan && !tooLargeForInline ? buf.toString('base64') : null,
      supportsMcpImageBlock: false,
    };
  }

  if (SPREADSHEET_EXTS.has(ext) || DELIMITED_EXTS.has(ext)
    || detectedMime.includes('spreadsheetml') || detectedMime === 'application/vnd.ms-excel' || detectedMime === 'text/csv') {
    const res = parseSpreadsheetBuffer(buf, ext || (detectedMime === 'text/csv' ? '.csv' : '.xlsx'), maxTextChars);
    return {
      ...res,
      mimeType: detectedMime,
      sizeBytes: buf.length,
      returnRawFile: false,
      supportsMcpImageBlock: false,
    };
  }

  if (ext === '.docx' || detectedMime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
    const res = parseDocxBuffer(buf, maxTextChars);
    const tooLargeForInline = buf.length > maxScanBytes;
    return {
      ...res,
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      sizeBytes: buf.length,
      returnRawFile: res.isScan && !tooLargeForInline,
      rawTooLarge: res.isScan && tooLargeForInline,
      rawBase64: res.isScan && !tooLargeForInline ? buf.toString('base64') : null,
      supportsMcpImageBlock: false,
    };
  }

  if (TEXT_EXTS.has(ext) || detectedMime.startsWith('text/') || detectedMime === 'application/json' || detectedMime === 'application/xml') {
    const rawText = buf.toString('utf8');
    return {
      kind: 'text',
      isScan: false,
      mimeType: detectedMime,
      sizeBytes: buf.length,
      text: rawText.slice(0, maxTextChars),
      textTruncated: rawText.length > maxTextChars,
      tables: [],
      returnRawFile: false,
      supportsMcpImageBlock: false,
    };
  }

  throw new HttpError(
    415,
    `Формат файла «${fileName}» (${detectedMime}) не поддерживается для чтения текста. Поддерживаются: xlsx, xls, csv, docx, pdf, сканы (png/jpg/webp/pdf), txt/json/md.`,
    'UNSUPPORTED_DOCUMENT_FORMAT'
  );
}
