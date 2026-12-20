// Test-only helper: creates a throw-away self-signed certificate with the OpenSSL CLI.
// Node.js can generate key pairs but has no API to issue X.509 certificates, so TLS tests need OpenSSL.
// The application itself never calls OpenSSL at runtime (TLS, AES-GCM, scrypt/Argon2 use node:crypto).
// Lookup order: OPENSSL_BIN, `openssl` on PATH, then the copy bundled with Git for Windows.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';

function works(bin) {
  try {
    const r = spawnSync(bin, ['version'], { stdio: 'pipe', timeout: 10000 });
    return r.status === 0;
  } catch {
    return false;
  }
}

export function findOpenssl() {
  const candidates = [];
  if (process.env.OPENSSL_BIN) candidates.push(process.env.OPENSSL_BIN);
  candidates.push('openssl');
  if (process.platform === 'win32') {
    for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
      if (!dir || !fs.existsSync(path.join(dir, 'git.exe'))) continue;
      const gitRoot = path.resolve(dir, '..');
      candidates.push(path.join(gitRoot, 'usr', 'bin', 'openssl.exe'), path.join(gitRoot, 'mingw64', 'bin', 'openssl.exe'));
    }
    for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs')]) {
      if (base) candidates.push(path.join(base, 'Git', 'usr', 'bin', 'openssl.exe'));
    }
  }
  for (const c of candidates) {
    if ((c === 'openssl' || fs.existsSync(c)) && works(c)) return c;
  }
  throw new Error(
    'OpenSSL CLI not found (needed only by TLS tests to issue a temporary certificate). '
    + 'Install OpenSSL (Linux: package "openssl"; Windows: Git for Windows) or set OPENSSL_BIN to its full path.'
  );
}

/** Writes key.pem + cert.pem (valid 1 day) into dir and returns their paths. */
export function makeSelfSignedCert(dir, { cn = 'localhost', san = 'IP:127.0.0.1,DNS:localhost' } = {}) {
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  execFileSync(findOpenssl(), [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', `/CN=${cn}`, '-addext', `subjectAltName=${san}`,
    '-keyout', key, '-out', cert,
  ], { stdio: 'pipe', env: { ...process.env, MSYS_NO_PATHCONV: '1', MSYS2_ARG_CONV_EXCL: '*' } });
  return { key, cert };
}
