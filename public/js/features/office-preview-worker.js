'use strict';
// SheetJS CE 0.20.3, Apache-2.0. Loaded locally only for Excel files.
// https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js
const ROWS = 2000, COLS = 100, PAGE = 50, MB = 1024 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true });
let book, csv, names, restricted;

function check(ok) {
  if (!ok) throw new Error('Invalid or oversized document');
}

const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let i = 0; i < 8; i++) n = (n >>> 1) ^ ((n & 1) ? 0xedb88320 : 0);
  return n;
});

// Build a virtual archive from bounded XML parts only. Never pass compressed
// input, embedded files, macros or external connection parts to the reader.
async function officeParts(bytes, word) {
  const view = new DataView(bytes.buffer);
  const u16 = i => view.getUint16(i, true);
  const u32 = i => view.getUint32(i, true);
  check(u32(0) === 0x04034b50);
  let end = bytes.length - 22;
  while (end >= 0 && end >= bytes.length - 65557 && u32(end) !== 0x06054b50) end--;
  check(end >= 0 && u32(end) === 0x06054b50 && end + 22 + u16(end + 20) === bytes.length);
  const entries = u16(end + 10);
  let pos = u32(end + 16), total = 0, cells = 0, strings = 0;
  check(entries <= 512 && pos + u32(end + 12) === end);
  const archive = word ? null : XLSX.CFB.utils.cfb_new();
  const seen = new Set();
  let documentXml;
  for (let i = 0; i < entries; i++) {
    check(u32(pos) === 0x02014b50 && !(u16(pos + 8) & 1));
    const method = u16(pos + 10), crc = u32(pos + 16);
    const compressed = u32(pos + 20), size = u32(pos + 24), offset = u32(pos + 42);
    const len = u16(pos + 28);
    const path = decoder.decode(bytes.subarray(pos + 46, pos + 46 + len));
    pos += 46 + len + u16(pos + 30) + u16(pos + 32);
    total += size;
    check(pos <= end && total <= 24 * MB && !seen.has(path));
    seen.add(path);
    if (word ? path !== 'word/document.xml' :
      !/^(?:\[Content_Types\]\.xml|_rels\/\.rels|xl\/(?:_rels\/workbook\.xml\.rels|(?:workbook|metadata|styles|sharedStrings|theme\/theme\d+|worksheets\/sheet\d+)\.xml))$/.test(path)) continue;
    check(size <= (word ? 1 : 12) * MB && (method === 0 || method === 8));
    check(u32(offset) === 0x04034b50 && u16(offset + 8) === method);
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
    const xml = decoder.decode(part);
    check(!/<!DOCTYPE|<!ENTITY|\0/i.test(xml));
    if (word) {
      check((xml.match(/</g) || []).length <= 40000);
      documentXml = xml;
    } else {
      cells += (xml.match(/<(?:\w+:)?c\b/g) || []).length;
      strings += (xml.match(/<(?:\w+:)?si\b/g) || []).length;
      check(cells <= 200000 && strings <= 100000);
      XLSX.CFB.utils.cfb_add(archive, path, part);
    }
  }
  check(pos === end && (word ? documentXml : seen.has('xl/workbook.xml')));
  return word ? documentXml : archive;
}

// Retain literal CSV fields (including leading zeros and formula-like text).
function readCsv(bytes) {
  check(bytes.length <= 4 * MB);
  const text = decoder.decode(bytes);
  check(!text.includes('\0'));
  const first = text.slice(0,8192).split(/\r?\n/, 1)[0].replace(/"(?:[^"]|"")*"/g, '');
  const sep = [',', ';', '\t'].sort((a,b) => first.split(b).length - first.split(a).length)[0];
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i <= text.length; i++) {
    const ch = text[i];
    if (ch === '"' && (quoted || !field)) {
      if (quoted && text[i+1] === '"') { field += '"'; i++; }
      else quoted = !quoted;
    } else if (!quoted && (ch === sep || ch === '\n' || ch === '\r' || ch === undefined)) {
      if (ch === undefined && !field && !row.length && rows.length) break;
      if (row.length < COLS) row.push(field);
      else restricted = true;
      field = '';
      if (ch === sep) continue;
      if (ch === '\r' && text[i+1] === '\n') i++;
      rows.push(row);
      row = [];
      if (rows.length === ROWS) { restricted ||= i + 1 < text.length; break; }
    } else if (field.length < 2048) field += ch;
    else restricted = true;
  }
  check(!quoted);
  return rows;
}

async function load(kind, bytes) {
  if (kind === 'docx') return postMessage({ xml: await officeParts(bytes, true) });
  if (kind === 'csv') {
    csv = readCsv(bytes);
    names = ['CSV'];
  } else {
    importScripts('/sheetjs.js');
    const options = { sheetRows: ROWS + 1, cellFormula: false, cellHTML: false, cellText: true, bookVBA: false };
    if (kind === 'xlsx') book = XLSX.parse_zip(await officeParts(bytes, false), options);
    else {
      check(kind === 'xls' && bytes.length <= 4 * MB &&
        [208,207,17,224,161,177,26,225].every((v,i) => bytes[i] === v));
      book = XLSX.read(bytes, { ...options, type: 'array' });
    }
    check(book.SheetNames.length <= 100);
    names = book.SheetNames.filter((name,i) => !book.Workbook?.Sheets?.[i]?.Hidden && Object.hasOwn(book.Sheets, name));
    check(names.length);
  }
  showPage(0, 0);
}

function showPage(index, start) {
  const sheet = book?.Sheets[names[index]];
  const last = csv ? { r: csv.length - 1, c: Math.max(...csv.map(row => row.length)) - 1 }
    : XLSX.utils.decode_range(sheet['!fullref'] || sheet['!ref'] || 'A1').e;
  const count = Math.min(ROWS, last.r + 1), width = Math.min(COLS, last.c + 1);
  const rows = [];
  let limited = restricted || last.r >= ROWS || last.c >= COLS;
  let budget = 256 * 1024;
  for (let r = start; r < Math.min(start + PAGE, count); r++) {
    const row = [];
    for (let c = 0; c < width; c++) {
      const cell = sheet?.[XLSX.utils.encode_cell({ r, c })];
      const value = String(csv ? csv[r][c] ?? '' : cell?.w ?? cell?.v ?? '');
      const shown = value.slice(0, Math.min(2048, budget));
      budget -= shown.length;
      if (shown.length < value.length) limited = true;
      row.push(shown.length < value.length ? shown + '…' : shown);
    }
    rows.push(row);
  }
  postMessage({ names, index, rows, count, start, width, limited, pageSize: PAGE });
}

self.onmessage = async ({ data }) => {
  try {
    if (data.buffer) await load(data.kind, new Uint8Array(data.buffer));
    else showPage(data.index, data.start);
  } catch {
    postMessage({ error: true });
  }
};
