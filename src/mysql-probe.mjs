import crypto from 'node:crypto';
import net from 'node:net';

const CLIENT_LONG_PASSWORD = 0x00000001;
const CLIENT_LONG_FLAG = 0x00000004;
const CLIENT_CONNECT_WITH_DB = 0x00000008;
const CLIENT_PROTOCOL_41 = 0x00000200;
const CLIENT_TRANSACTIONS = 0x00002000;
const CLIENT_SECURE_CONNECTION = 0x00008000;
const CLIENT_PLUGIN_AUTH = 0x00080000;

function xorBuffers(a, b) {
  const out = Buffer.allocUnsafe(a.length);
  for (let i = 0; i < a.length; i++) out[i] = a[i] ^ b[i % b.length];
  return out;
}

function sha1(buf) {
  return crypto.createHash('sha1').update(buf).digest();
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest();
}

function nativePasswordToken(password, scramble) {
  if (!password) return Buffer.alloc(0);
  const stage1 = sha1(Buffer.from(password, 'utf8'));
  const stage2 = sha1(stage1);
  return xorBuffers(stage1, sha1(Buffer.concat([scramble, stage2])));
}

function cachingSha2Token(password, scramble) {
  if (!password) return Buffer.alloc(0);
  const p = Buffer.from(password, 'utf8');
  const stage1 = sha256(p);
  const stage2 = sha256(stage1);
  const stage3 = sha256(Buffer.concat([stage2, scramble]));
  return xorBuffers(stage1, stage3);
}

function authTokenFor(plugin, password, scramble) {
  if (plugin === 'caching_sha2_password') return cachingSha2Token(password, scramble);
  return nativePasswordToken(password, scramble);
}

function buildPacket(seq, payload) {
  const header = Buffer.allocUnsafe(4);
  header.writeUIntLE(payload.length, 0, 3);
  header[3] = seq & 0xff;
  return Buffer.concat([header, payload]);
}

function parseErrPacket(payload) {
  const code = payload.length >= 3 ? payload.readUInt16LE(1) : 0;
  let offset = 3;
  if (payload[3] === 0x23 && payload.length >= 9) offset = 9; // '#HY000' SQLSTATE marker
  const msg = payload.subarray(offset).toString('utf8');
  return new Error(`MySQL error ${code}: ${msg || 'connection rejected'}`);
}

function createPacketReader(socket) {
  let buf = Buffer.alloc(0);
  const waiters = [];
  let closedErr = null;

  const tryDrain = () => {
    while (waiters.length && buf.length >= 4) {
      const len = buf.readUIntLE(0, 3);
      if (len > 1024 * 1024) {
        closedErr = new Error('Unexpected packet size from host (not a MySQL server)');
        socket.destroy(closedErr);
        return;
      }
      if (buf.length < 4 + len) return;
      const seq = buf[3];
      const payload = buf.subarray(4, 4 + len);
      buf = buf.subarray(4 + len);
      waiters.shift().resolve({ seq, payload });
    }
  };

  socket.on('data', chunk => {
    buf = Buffer.concat([buf, chunk]);
    if (buf.length > 2 * 1024 * 1024) {
      socket.destroy(new Error('MySQL probe buffer limit exceeded'));
      return;
    }
    tryDrain();
  });
  socket.on('error', err => {
    closedErr = err;
    while (waiters.length) waiters.shift().reject(err);
  });
  socket.on('close', () => {
    const err = closedErr || new Error('MySQL server closed connection unexpectedly');
    while (waiters.length) waiters.shift().reject(err);
  });

  return () => new Promise((resolve, reject) => {
    if (buf.length >= 4) {
      const len = buf.readUIntLE(0, 3);
      if (buf.length >= 4 + len) {
        const seq = buf[3];
        const payload = buf.subarray(4, 4 + len);
        buf = buf.subarray(4 + len);
        return resolve({ seq, payload });
      }
    }
    if (closedErr) return reject(closedErr);
    waiters.push({ resolve, reject });
  });
}

function parseInitialHandshake(payload) {
  if (!payload.length || payload[0] === 0xff) {
    throw payload[0] === 0xff ? parseErrPacket(payload) : new Error('Invalid MySQL greeting packet');
  }
  if (payload[0] !== 10) {
    throw new Error(`Unsupported MySQL protocol version ${payload[0]}`);
  }
  const verEnd = payload.indexOf(0x00, 1);
  if (verEnd < 0 || verEnd + 16 > payload.length) {
    throw new Error('Malformed MySQL greeting packet');
  }
  const serverVersion = payload.subarray(1, verEnd).toString('utf8');
  let off = verEnd + 1;
  off += 4; // connection id
  const part1 = payload.subarray(off, off + 8);
  off += 9; // + 1 byte filler
  const capLow = payload.readUInt16LE(off);
  off += 5; // capLow (2) + charset (1) + status (2)
  const capHigh = payload.readUInt16LE(off);
  off += 2;
  const serverCaps = (capHigh << 16) | capLow;
  const authLen = payload[off];
  off += 11; // authLen (1) + reserved (10)
  let part2 = Buffer.alloc(0);
  if (serverCaps & CLIENT_SECURE_CONNECTION) {
    const part2Len = Math.max(13, authLen - 8);
    const rawPart2 = payload.subarray(off, off + part2Len);
    part2 = rawPart2.subarray(0, Math.min(12, rawPart2.length));
    off += part2Len;
  }
  let plugin = 'mysql_native_password';
  if (serverCaps & CLIENT_PLUGIN_AUTH) {
    const pEnd = payload.indexOf(0x00, off);
    if (pEnd >= off) plugin = payload.subarray(off, pEnd).toString('utf8') || plugin;
  }
  return { serverVersion, scramble: Buffer.concat([part1, part2]).subarray(0, 20), plugin };
}

function buildHandshakeResponse({ user, authToken, database, plugin }) {
  let caps = CLIENT_LONG_PASSWORD | CLIENT_LONG_FLAG | CLIENT_PROTOCOL_41 | CLIENT_TRANSACTIONS | CLIENT_SECURE_CONNECTION | CLIENT_PLUGIN_AUTH;
  if (database) caps |= CLIENT_CONNECT_WITH_DB;
  const fixed = Buffer.alloc(32);
  fixed.writeUInt32LE(caps >>> 0, 0);
  fixed.writeUInt32LE(0x01000000, 4); // max packet 16MB
  fixed[8] = 45; // utf8mb4_general_ci

  const parts = [
    fixed,
    Buffer.from(user, 'utf8'), Buffer.from([0x00]),
    Buffer.from([authToken.length]), authToken,
  ];
  if (database) parts.push(Buffer.from(database, 'utf8'), Buffer.from([0x00]));
  parts.push(Buffer.from(plugin, 'utf8'), Buffer.from([0x00]));
  return Buffer.concat(parts);
}

/**
 * Connect directly to a MySQL/MariaDB host using the MySQL v10 wire protocol, authenticate,
 * verify access to `database`, and run `SHOW TABLES` cleanly with zero external npm dependencies.
 */
export async function probeMysqlConnection({ host = '127.0.0.1', port = 3306, user, password = '', database, timeoutMs = 5000 }) {
  const cleanHost = String(host || '').trim();
  if (!cleanHost || cleanHost.length > 255 || /[\s/\\@:]/.test(cleanHost.replace(/^\[|\]$/g, '')) && !net.isIPv6(cleanHost)) {
    throw new Error('Некорректный MySQL Host');
  }
  const portNum = Number(port);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    throw new Error('Некорректный MySQL Port');
  }
  const cleanUser = String(user || '').trim();
  const cleanDb = String(database || '').trim();
  if (!cleanUser) throw new Error('Укажите пользователя MySQL (DB_USER)');
  if (!cleanDb) throw new Error('Укажите имя базы данных MySQL (DB_NAME)');

  const socket = net.createConnection({ host: cleanHost, port: portNum });
  const timer = setTimeout(() => socket.destroy(new Error('Таймаут подключения к MySQL')), timeoutMs);

  try {
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });

    const nextPacket = createPacketReader(socket);
    const greet = await nextPacket();
    const hs = parseInitialHandshake(greet.payload);

    let seq = greet.seq + 1;
    let activePlugin = hs.plugin;
    let scramble = hs.scramble;
    const token = authTokenFor(activePlugin, password, scramble);
    socket.write(buildPacket(seq++, buildHandshakeResponse({ user: cleanUser, authToken: token, database: cleanDb, plugin: activePlugin })));

    while (true) {
      const pkt = await nextPacket();
      seq = pkt.seq + 1;
      const tag = pkt.payload[0];
      if (tag === 0x00) break; // OK
      if (tag === 0xff) throw parseErrPacket(pkt.payload);
      if (tag === 0xfe) {
        // AuthSwitchRequest
        const end = pkt.payload.indexOf(0x00, 1);
        activePlugin = end > 1 ? pkt.payload.subarray(1, end).toString('utf8') : 'mysql_native_password';
        scramble = pkt.payload.subarray(end + 1, end + 21);
        const switchToken = authTokenFor(activePlugin, password, scramble);
        socket.write(buildPacket(seq++, switchToken));
        continue;
      }
      if (tag === 0x01) {
        const sub = pkt.payload[1];
        if (sub === 0x03) continue; // fast_auth_success; OK follows
        if (sub === 0x04) {
          // perform_full_authentication: request RSA public key
          socket.write(buildPacket(seq++, Buffer.from([0x02])));
          const keyPkt = await nextPacket();
          if (keyPkt.payload[0] === 0xff) throw parseErrPacket(keyPkt.payload);
          seq = keyPkt.seq + 1;
          const pem = keyPkt.payload.subarray(1).toString('utf8');
          const plain = Buffer.concat([Buffer.from(password, 'utf8'), Buffer.from([0x00])]);
          const xored = xorBuffers(plain, scramble);
          const encrypted = crypto.publicEncrypt(
            { key: pem, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' },
            xored
          );
          socket.write(buildPacket(seq++, encrypted));
          continue;
        }
      }
      throw new Error(`Unexpected MySQL auth packet 0x${tag.toString(16)}`);
    }

    // Run lightweight query SHOW TABLES to confirm database query privilege
    socket.write(buildPacket(0, Buffer.concat([Buffer.from([0x03]), Buffer.from('SHOW TABLES', 'utf8')])));
    const qRes = await nextPacket();
    if (qRes.payload[0] === 0xff) throw parseErrPacket(qRes.payload);
    let tableCount = 0;
    if (qRes.payload[0] !== 0x00) {
      let eofs = 0;
      while (true) {
        const row = await nextPacket();
        if (row.payload[0] === 0xff) throw parseErrPacket(row.payload);
        if (row.payload[0] === 0xfe && row.payload.length < 9) {
          eofs++;
          if (eofs >= 2) break;
          continue;
        }
        if (eofs === 1) tableCount++;
      }
    }

    try { socket.write(buildPacket(0, Buffer.from([0x01]))); } catch { /* ignore */ }
    return { ok: true, engine: 'mysql', serverVersion: hs.serverVersion, database: cleanDb, tableCount };
  } finally {
    clearTimeout(timer);
    socket.destroy();
  }
}
