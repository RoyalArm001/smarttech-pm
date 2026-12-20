import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const require = createRequire(import.meta.url);
const SmartTechQR = require(path.join(root, 'public', 'js', 'core', 'qr.js'));

function checkFinder(modules, size, top, left) {
  for (let r = 0; r < 7; r++) {
    for (let c = 0; c < 7; c++) {
      const expected = (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4)) ? 1 : 0;
      assert.equal(modules[(top + r) * size + (left + c)], expected, `finder(${top},${left}) @ ${r},${c}`);
    }
  }
}

test('SmartTechQR renders valid offline SVG QR codes with finders, timing and Version 7 alignment on timing lines', () => {
  const shortUri = 'otpauth://totp/SmartTech%20PM:user@bebest.am?secret=PPW5GHDTDTIDXUPLOH2P4MM4NZYTLWY&issuer=SmartTech';
  const m = SmartTechQR.generateMatrix(shortUri);
  assert.ok(m.version >= 5 && m.version <= 9);
  assert.equal(m.size, m.version * 4 + 17);

  checkFinder(m.modules, m.size, 0, 0);
  checkFinder(m.modules, m.size, 0, m.size - 7);
  checkFinder(m.modules, m.size, m.size - 7, 0);
  assert.equal(m.modules[(m.size - 8) * m.size + 8], 1, 'mandatory dark module');

  // Verify timing patterns and Version >= 7 alignment pattern center at (6, 22)
  const v7Uri = 'otpauth://totp/SmartTech%20PM:superadmin.very.long.email@bebest.am?secret=PPW5GHDTDTIDXUPLOH2P4MM4NZYTLWYY&issuer=SmartTech%20PM&algorithm=SHA1&digits=6&period=30';
  const m7 = SmartTechQR.generateMatrix(v7Uri);
  assert.ok(m7.version >= 7);
  assert.equal(m7.modules[6 * m7.size + 22], 1, 'alignment center on top timing line must be dark');
  assert.equal(m7.modules[22 * m7.size + 6], 1, 'alignment center on left timing line must be dark');
  assert.equal(m7.modules[6 * m7.size + 21], 0, 'alignment inner white ring @ (6,21)');

  const svg = SmartTechQR.renderSvg(shortUri, 'QR-код 2FA');
  assert.match(svg, /^<svg class="mfa-qr" viewBox="0 0 \d+ \d+"/);
  assert.ok(!svg.includes('style='), 'must comply with strict style-src self CSP');
  assert.match(svg, /<path fill="#0b1220" d="M/);

  const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
  assert.match(html, /<script src="\/qr\.js"><\/script>/);
});
