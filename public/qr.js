// Zero-dependency ISO/IEC 18004 QR Code (EC Level M, Versions 1-14) client-side SVG generator.
// Keeps 2FA otpauth:// secrets strictly inside the browser (never transmitted to third-party services).
(function (global) {
  'use strict';

  const GF_EXP = new Uint8Array(512);
  const GF_LOG = new Uint8Array(256);
  (() => {
    let x = 1;
    for (let i = 0; i < 255; i++) {
      GF_EXP[i] = x;
      GF_EXP[i + 255] = x;
      GF_LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
  })();

  function gfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return GF_EXP[GF_LOG[a] + GF_LOG[b]];
  }

  function rsGeneratorPoly(degree) {
    let poly = [1];
    for (let i = 0; i < degree; i++) {
      const next = new Array(poly.length + 1).fill(0);
      const factor = GF_EXP[i];
      for (let j = 0; j < poly.length; j++) {
        next[j] ^= poly[j];
        next[j + 1] ^= gfMul(poly[j], factor);
      }
      poly = next;
    }
    return poly;
  }

  function rsEncode(data, ecLen) {
    const gen = rsGeneratorPoly(ecLen);
    const work = new Uint8Array(data.length + ecLen);
    work.set(data);
    for (let i = 0; i < data.length; i++) {
      const coef = work[i];
      if (coef !== 0) {
        for (let j = 1; j < gen.length; j++) {
          work[i + j] ^= gfMul(gen[j], coef);
        }
      }
    }
    return work.subarray(data.length);
  }

  // EC Level M specifications for Versions 1-14: [dataTotal, ecPerBlock, g1Count, g1Data, g2Count, g2Data, alignments]
  const VERSIONS_M = [
    null,
    [16, 10, 1, 16, 0, 0, []],
    [28, 16, 1, 28, 0, 0, [6, 18]],
    [44, 26, 1, 44, 0, 0, [6, 22]],
    [64, 18, 2, 32, 0, 0, [6, 26]],
    [86, 24, 2, 43, 0, 0, [6, 30]],
    [108, 16, 4, 27, 0, 0, [6, 34]],
    [124, 18, 4, 31, 0, 0, [6, 22, 38]],
    [154, 22, 2, 38, 2, 39, [6, 24, 42]],
    [182, 22, 3, 36, 2, 37, [6, 26, 46]],
    [216, 26, 4, 43, 1, 44, [6, 28, 50]],
    [254, 30, 1, 50, 4, 51, [6, 30, 54]],
    [290, 22, 6, 36, 2, 37, [6, 32, 58]],
    [334, 22, 8, 37, 1, 38, [6, 34, 62]],
    [365, 24, 4, 40, 5, 41, [6, 26, 46, 66]],
  ];

  function selectVersion(byteLen) {
    for (let v = 1; v < VERSIONS_M.length; v++) {
      const capBits = VERSIONS_M[v][0] * 8;
      const countBits = v <= 9 ? 8 : 16;
      const neededBits = 4 + countBits + byteLen * 8;
      if (neededBits <= capBits) return v;
    }
    throw new Error('QR payload too large for embedded encoder');
  }

  function encodeDataBytes(utf8Bytes, version) {
    const dataTotal = VERSIONS_M[version][0];
    const bits = [];
    const pushBits = (val, len) => {
      for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
    };
    pushBits(0b0100, 4); // Byte mode
    pushBits(utf8Bytes.length, version <= 9 ? 8 : 16);
    for (let i = 0; i < utf8Bytes.length; i++) pushBits(utf8Bytes[i], 8);
    const maxBits = dataTotal * 8;
    const term = Math.min(4, maxBits - bits.length);
    for (let i = 0; i < term; i++) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);

    const out = new Uint8Array(dataTotal);
    let idx = 0;
    for (let i = 0; i < bits.length; i += 8) {
      let b = 0;
      for (let k = 0; k < 8; k++) b = (b << 1) | bits[i + k];
      out[idx++] = b;
    }
    const pads = [0xec, 0x11];
    let p = 0;
    while (idx < dataTotal) {
      out[idx++] = pads[p];
      p ^= 1;
    }
    return out;
  }

  function interleaveBlocks(dataBytes, version) {
    const [, ecPerBlk, g1C, g1D, g2C, g2D] = VERSIONS_M[version];
    const dataBlocks = [];
    const ecBlocks = [];
    let offset = 0;
    for (let i = 0; i < g1C; i++) {
      const blk = dataBytes.subarray(offset, offset + g1D);
      dataBlocks.push(blk);
      ecBlocks.push(rsEncode(blk, ecPerBlk));
      offset += g1D;
    }
    for (let i = 0; i < g2C; i++) {
      const blk = dataBytes.subarray(offset, offset + g2D);
      dataBlocks.push(blk);
      ecBlocks.push(rsEncode(blk, ecPerBlk));
      offset += g2D;
    }

    const totalOut = dataBytes.length + (g1C + g2C) * ecPerBlk;
    const out = new Uint8Array(totalOut);
    let k = 0;
    const maxD = Math.max(g1D, g2D);
    for (let col = 0; col < maxD; col++) {
      for (let b = 0; b < dataBlocks.length; b++) {
        if (col < dataBlocks[b].length) out[k++] = dataBlocks[b][col];
      }
    }
    for (let col = 0; col < ecPerBlk; col++) {
      for (let b = 0; b < ecBlocks.length; b++) out[k++] = ecBlocks[b][col];
    }
    return out;
  }

  function bchFormatM(mask) {
    const data = mask & 7; // EC Level M = 00
    let d = data << 10;
    const poly = 0x537;
    for (let i = 4; i >= 0; i--) {
      if (d & (1 << (i + 10))) d ^= poly << i;
    }
    return ((data << 10) | d) ^ 0x5412;
  }

  function bchVersion(v) {
    let d = v << 12;
    const poly = 0x1f25;
    for (let i = 5; i >= 0; i--) {
      if (d & (1 << (i + 12))) d ^= poly << i;
    }
    return (v << 12) | d;
  }

  function buildBaseMatrix(version) {
    const size = version * 4 + 17;
    const mod = new Uint8Array(size * size);
    const fn = new Uint8Array(size * size);
    const setFn = (r, c, v) => {
      if (r < 0 || c < 0 || r >= size || c >= size) return;
      mod[r * size + c] = v ? 1 : 0;
      fn[r * size + c] = 1;
    };

    const drawFinder = (top, left) => {
      for (let dr = -1; dr <= 7; dr++) {
        for (let dc = -1; dc <= 7; dc++) {
          const r = top + dr;
          const c = left + dc;
          if (r < 0 || c < 0 || r >= size || c >= size) continue;
          const dark = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6 && (
            dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)
          );
          setFn(r, c, dark ? 1 : 0);
        }
      }
    };
    drawFinder(0, 0);
    drawFinder(0, size - 7);
    drawFinder(size - 7, 0);

    for (let i = 8; i < size - 8; i++) {
      setFn(6, i, i % 2 === 0 ? 1 : 0);
      setFn(i, 6, i % 2 === 0 ? 1 : 0);
    }

    const aligns = VERSIONS_M[version][6];
    for (const ar of aligns) {
      for (const ac of aligns) {
        const inFinder = (ar < 9 && ac < 9) || (ar < 9 && ac > size - 9) || (ar > size - 9 && ac < 9);
        if (inFinder) continue;
        for (let dr = -2; dr <= 2; dr++) {
          for (let dc = -2; dc <= 2; dc++) {
            const dark = Math.abs(dr) === 2 || Math.abs(dc) === 2 || (dr === 0 && dc === 0);
            setFn(ar + dr, ac + dc, dark ? 1 : 0);
          }
        }
      }
    }

    // Reserve format strips and set mandatory dark module
    for (let i = 0; i < 9; i++) {
      if (i !== 6) {
        setFn(8, i, 0);
        setFn(i, 8, 0);
      }
    }
    for (let i = 0; i < 8; i++) {
      setFn(8, size - 1 - i, 0);
      if (i < 7) setFn(size - 1 - i, 8, 0);
    }
    setFn(size - 8, 8, 1);

    if (version >= 7) {
      const vbits = bchVersion(version);
      for (let i = 0; i < 18; i++) {
        const bit = (vbits >> i) & 1;
        const r = Math.floor(i / 3);
        const c = size - 11 + (i % 3);
        setFn(r, c, bit);
        setFn(c, r, bit);
      }
    }

    return { size, mod, fn };
  }

  function applyFormat(mod, size, mask) {
    const fmt = bchFormatM(mask);
    for (let i = 0; i < 15; i++) {
      const bit = (fmt >> i) & 1;
      if (i < 6) mod[i * size + 8] = bit;
      else if (i < 8) mod[(i + 1) * size + 8] = bit;
      else mod[(size - 15 + i) * size + 8] = bit;

      if (i < 8) mod[8 * size + (size - 1 - i)] = bit;
      else if (i < 9) mod[8 * size + 7] = bit;
      else mod[8 * size + (14 - i)] = bit;
    }
  }

  const MASK_FNS = [
    (r, c) => (r + c) % 2 === 0,
    (r) => r % 2 === 0,
    (_r, c) => c % 3 === 0,
    (r, c) => (r + c) % 3 === 0,
    (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
    (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
    (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
    (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
  ];

  function penaltyScore(mod, size) {
    let score = 0;
    for (let r = 0; r < size; r++) {
      let runC = 1;
      let runR = 1;
      for (let c = 1; c < size; c++) {
        if (mod[r * size + c] === mod[r * size + c - 1]) runC++;
        else { if (runC >= 5) score += 3 + (runC - 5); runC = 1; }
        if (mod[c * size + r] === mod[(c - 1) * size + r]) runR++;
        else { if (runR >= 5) score += 3 + (runR - 5); runR = 1; }
      }
      if (runC >= 5) score += 3 + (runC - 5);
      if (runR >= 5) score += 3 + (runR - 5);
    }
    for (let r = 0; r < size - 1; r++) {
      for (let c = 0; c < size - 1; c++) {
        const v = mod[r * size + c];
        if (v === mod[r * size + c + 1] && v === mod[(r + 1) * size + c] && v === mod[(r + 1) * size + c + 1]) {
          score += 3;
        }
      }
    }
    const isPattern = (arr, start, stride) => {
      const p1 = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
      const p2 = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
      let m1 = true;
      let m2 = true;
      for (let i = 0; i < 11; i++) {
        const val = arr[start + i * stride];
        if (val !== p1[i]) m1 = false;
        if (val !== p2[i]) m2 = false;
      }
      return m1 || m2;
    };
    for (let r = 0; r < size; r++) {
      for (let c = 0; c <= size - 11; c++) {
        if (isPattern(mod, r * size + c, 1)) score += 40;
        if (isPattern(mod, c * size + r, size)) score += 40;
      }
    }
    let darkCount = 0;
    for (let i = 0; i < mod.length; i++) darkCount += mod[i];
    const pct = (darkCount * 100) / mod.length;
    score += Math.floor(Math.abs(pct - 50) / 5) * 10;
    return score;
  }

  function generateMatrix(text) {
    const utf8 = new TextEncoder().encode(String(text || ''));
    const version = selectVersion(utf8.length);
    const codewords = interleaveBlocks(encodeDataBytes(utf8, version), version);
    const { size, mod: baseMod, fn } = buildBaseMatrix(version);

    // Place codeword bits along standard upward/downward 2-column zig-zag path
    const placed = new Uint8Array(baseMod);
    let bitIdx = 0;
    const totalBits = codewords.length * 8;
    let dir = -1;
    for (let right = size - 1; right > 0; right -= 2) {
      if (right === 6) right--;
      for (let step = 0; step < size; step++) {
        const r = dir < 0 ? size - 1 - step : step;
        for (const c of [right, right - 1]) {
          if (!fn[r * size + c]) {
            let bit = 0;
            if (bitIdx < totalBits) {
              bit = (codewords[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1;
              bitIdx++;
            }
            placed[r * size + c] = bit;
          }
        }
      }
      dir = -dir;
    }

    let bestScore = Infinity;
    let bestMod = null;
    let bestMask = 0;
    for (let mask = 0; mask < 8; mask++) {
      const candidate = new Uint8Array(placed);
      const fnMask = MASK_FNS[mask];
      for (let r = 0; r < size; r++) {
        for (let c = 0; c < size; c++) {
          if (!fn[r * size + c] && fnMask(r, c)) {
            candidate[r * size + c] ^= 1;
          }
        }
      }
      applyFormat(candidate, size, mask);
      const s = penaltyScore(candidate, size);
      if (s < bestScore) {
        bestScore = s;
        bestMod = candidate;
        bestMask = mask;
      }
    }
    return { version, size, mask: bestMask, modules: bestMod };
  }

  function renderSvg(text, label = 'QR-код 2FA') {
    const { size, modules } = generateMatrix(text);
    const margin = 4;
    const full = size + margin * 2;
    const parts = [];
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (modules[r * size + c]) {
          parts.push(`M${c + margin},${r + margin}h1v1h-1z`);
        }
      }
    }
    const safeLabel = String(label).replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
    return `<svg class="mfa-qr" viewBox="0 0 ${full} ${full}" shape-rendering="crispEdges" role="img" aria-label="${safeLabel}"><rect width="${full}" height="${full}" fill="#ffffff"/><path fill="#0b1220" d="${parts.join('')}"/></svg>`;
  }

  const api = { generateMatrix, renderSvg };
  global.SmartTechQR = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : window);
