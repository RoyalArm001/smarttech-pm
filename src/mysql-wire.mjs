import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';

const CLIENT_LONG_PASSWORD = 0x00000001;
const CLIENT_LONG_FLAG = 0x00000004;
const CLIENT_CONNECT_WITH_DB = 0x00000008;
const CLIENT_PROTOCOL_41 = 0x00000200;
const CLIENT_SSL = 0x00000800;
const CLIENT_TRANSACTIONS = 0x00002000;
const CLIENT_SECURE_CONNECTION = 0x00008000;
const CLIENT_PLUGIN_AUTH = 0x00080000;

const INTEGER_TYPES = new Set([0x01, 0x02, 0x03, 0x08, 0x09, 0x0d]);
const FLOAT_TYPES = new Set([0x00, 0x04, 0x05, 0xf6]);
const BLOB_TYPES = new Set([0xf9, 0xfa, 0xfb, 0xfc]);
const BINARY_FLAG = 0x0080;

function xorBuffers(a, b) {
  const out = Buffer.allocUnsafe(a.length);
  for (let i = 0; i < a.length; i++) out[i] = a[i] ^ b[i % b.length];
  return out;
}

const sha1 = buf => crypto.createHash('sha1').update(buf).digest();
const sha256 = buf => crypto.createHash('sha256').update(buf).digest();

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
  if (payload.length <= 0xffffff) {
    const header = Buffer.allocUnsafe(4);
    header.writeUIntLE(payload.length, 0, 3);
    header[3] = seq & 0xff;
    return Buffer.concat([header, payload]);
  }
  const parts = [];
  let offset = 0;
  let curSeq = seq;
  while (offset < payload.length) {
    const chunkLen = Math.min(0xffffff, payload.length - offset);
    const header = Buffer.allocUnsafe(4);
    header.writeUIntLE(chunkLen, 0, 3);
    header[3] = curSeq++ & 0xff;
    parts.push(header, payload.subarray(offset, offset + chunkLen));
    offset += chunkLen;
  }
  if (payload.length % 0xffffff === 0) {
    const emptyHdr = Buffer.alloc(4);
    emptyHdr[3] = curSeq & 0xff;
    parts.push(emptyHdr);
  }
  return Buffer.concat(parts);
}

function readLenEncInt(buf, off) {
  if (off >= buf.length) throw new Error('Unexpected end of MySQL packet');
  const first = buf[off];
  if (first < 0xfb) return { value: first, next: off + 1 };
  if (first === 0xfb) return { value: null, next: off + 1 };
  if (first === 0xfc) return { value: buf.readUInt16LE(off + 1), next: off + 3 };
  if (first === 0xfd) return { value: buf.readUIntLE(off + 1, 3), next: off + 4 };
  if (first === 0xfe) return { value: Number(buf.readBigUInt64LE(off + 1)), next: off + 9 };
  throw new Error(`Invalid MySQL lenenc marker 0x${first.toString(16)}`);
}

function readLenEncStr(buf, off) {
  const { value: len, next } = readLenEncInt(buf, off);
  if (len === null) return { value: null, next };
  return { value: buf.subarray(next, next + len), next: next + len };
}

function parseErrPacket(payload) {
  const errno = payload.length >= 3 ? payload.readUInt16LE(1) : 0;
  let offset = 3;
  let sqlState = '';
  if (payload[3] === 0x23 && payload.length >= 9) {
    sqlState = payload.subarray(4, 9).toString('utf8');
    offset = 9;
  }
  const msg = payload.subarray(offset).toString('utf8');
  const err = new Error(`MySQL error ${errno}: ${msg || 'connection rejected'}`);
  err.code = errno === 1045 ? 'ER_ACCESS_DENIED_ERROR' : errno === 1049 ? 'ER_BAD_DB_ERROR' : `MYSQL_${errno}`;
  err.errno = errno;
  err.sqlState = sqlState;
  return err;
}

export const MAX_WIRE_RESPONSE_BYTES = 256 * 1024 * 1024;

function createPacketReader(getSocket) {
  let buf = Buffer.alloc(0);
  const incomingChunks = [];
  let incomingBytes = 0;
  const readyPackets = [];
  let queuedBytes = 0;
  const waiters = [];
  let closedErr = null;
  let attached = null;

  const compactIncoming = () => {
    if (!incomingChunks.length) return;
    buf = buf.length ? Buffer.concat([buf, ...incomingChunks]) : Buffer.concat(incomingChunks);
    incomingChunks.length = 0;
    incomingBytes = 0;
  };

  const tryDrain = () => {
    compactIncoming();
    let scan = 0;
    while (buf.length - scan >= 4) {
      let localScan = scan;
      const chunks = [];
      let complete = false;
      let lastSeq = 0;
      while (buf.length - localScan >= 4) {
        const len = buf.readUIntLE(localScan, 3);
        if (len > 16 * 1024 * 1024) {
          closedErr = new Error('Unexpected packet size from host (not a MySQL server)');
          getSocket().destroy(closedErr);
          return;
        }
        if (buf.length - localScan < 4 + len) break;
        lastSeq = buf[localScan + 3];
        chunks.push(buf.subarray(localScan + 4, localScan + 4 + len));
        localScan += 4 + len;
        if (len < 0xffffff) {
          complete = true;
          break;
        }
      }
      if (!complete) break;
      scan = localScan;
      const payload = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
      if (waiters.length) {
        waiters.shift().resolve({ seq: lastSeq, payload });
      } else {
        queuedBytes += payload.length;
        readyPackets.push({ seq: lastSeq, payload });
      }
    }
    if (scan > 0) {
      // Copy remaining tail so sliced views don't pin giant network buffers
      buf = scan >= buf.length ? Buffer.alloc(0) : Buffer.from(buf.subarray(scan));
    }
  };

  const onData = chunk => {
    incomingChunks.push(chunk);
    incomingBytes += chunk.length;
    if (buf.length + incomingBytes + queuedBytes > MAX_WIRE_RESPONSE_BYTES) {
      getSocket().destroy(new Error('MySQL response buffer limit exceeded'));
      return;
    }
    tryDrain();
  };
  const onErr = err => {
    closedErr = err;
    while (waiters.length) waiters.shift().reject(err);
  };
  const onClose = () => {
    const err = closedErr || new Error('MySQL server closed connection unexpectedly');
    err.code = err.code || 'PROTOCOL_CONNECTION_LOST';
    closedErr = err;
    while (waiters.length) waiters.shift().reject(err);
  };

  const detachSocket = () => {
    if (attached) {
      attached.off('data', onData);
      attached.off('error', onErr);
      attached.off('close', onClose);
      attached = null;
    }
    buf = Buffer.alloc(0);
    incomingChunks.length = 0;
    incomingBytes = 0;
    readyPackets.length = 0;
    queuedBytes = 0;
  };

  const attachSocket = sock => {
    if (attached === sock) return;
    if (attached) {
      attached.off('data', onData);
      attached.off('error', onErr);
      attached.off('close', onClose);
    }
    attached = sock;
    sock.on('data', onData);
    sock.on('error', onErr);
    sock.on('close', onClose);
  };

  attachSocket(getSocket());

  return {
    attachSocket,
    detachSocket,
    nextPacket(timeoutMs = 15000) {
      if (readyPackets.length) {
        const pkt = readyPackets.shift();
        queuedBytes = Math.max(0, queuedBytes - pkt.payload.length);
        return Promise.resolve(pkt);
      }
      return new Promise((resolve, reject) => {
        if (closedErr) return reject(closedErr);
        let timer = null;
        const wrapResolve = val => { if (timer) clearTimeout(timer); resolve(val); };
        const wrapReject = err => { if (timer) clearTimeout(timer); reject(err); };
        if (timeoutMs > 0) {
          timer = setTimeout(() => {
            const idx = waiters.indexOf(entry);
            if (idx >= 0) waiters.splice(idx, 1);
            const tErr = new Error('MySQL query timed out');
            tErr.code = 'ETIMEDOUT';
            reject(tErr);
            // The server may still answer the abandoned request, and that late reply would then be read as the
            // response to the next query on this socket. A timed-out connection is out of sync: close it, so the
            // caller reconnects instead of receiving another query's rows.
            closedErr = tErr;
            try { getSocket().destroy(); } catch { /* ignore */ }
          }, timeoutMs);
        }
        const entry = { resolve: wrapResolve, reject: wrapReject };
        waiters.push(entry);
        tryDrain();
      });
    },
  };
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
  const serverCaps = ((capHigh << 16) | capLow) >>> 0;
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
  return { serverVersion, serverCaps, scramble: Buffer.concat([part1, part2]).subarray(0, 20), plugin };
}

function baseClientCaps({ database = '', ssl = false } = {}) {
  let caps = CLIENT_LONG_PASSWORD | CLIENT_LONG_FLAG | CLIENT_PROTOCOL_41 | CLIENT_TRANSACTIONS | CLIENT_SECURE_CONNECTION | CLIENT_PLUGIN_AUTH;
  if (database) caps |= CLIENT_CONNECT_WITH_DB;
  if (ssl) caps |= CLIENT_SSL;
  return caps >>> 0;
}

function buildHandshakeResponse({ user, authToken, database, plugin, ssl = false }) {
  const fixed = Buffer.alloc(32);
  fixed.writeUInt32LE(baseClientCaps({ database, ssl }), 0);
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

function buildSslRequest({ database }) {
  const fixed = Buffer.alloc(32);
  fixed.writeUInt32LE(baseClientCaps({ database, ssl: true }), 0);
  fixed.writeUInt32LE(0x01000000, 4);
  fixed[8] = 45;
  return fixed;
}

function parseColumnDefinition(payload) {
  let off = 0;
  off = readLenEncStr(payload, off).next; // catalog
  off = readLenEncStr(payload, off).next; // schema
  off = readLenEncStr(payload, off).next; // table
  off = readLenEncStr(payload, off).next; // org_table
  const nameRes = readLenEncStr(payload, off);
  const name = nameRes.value ? nameRes.value.toString('utf8') : '';
  off = readLenEncStr(payload, nameRes.next).next; // org_name
  const charset = payload.readUInt16LE(off + 1);
  const colType = payload[off + 7];
  const flags = payload.readUInt16LE(off + 8);
  return { name, charset, colType, flags };
}

function decodeTextValue(col, rawBuf) {
  if (rawBuf === null) return null;
  if (col.charset === 63 && BLOB_TYPES.has(col.colType) && (col.flags & BINARY_FLAG)) {
    return Buffer.from(rawBuf);
  }
  const str = rawBuf.toString('utf8');
  if (INTEGER_TYPES.has(col.colType)) {
    const num = Number(str);
    return Number.isSafeInteger(num) ? num : str;
  }
  if (FLOAT_TYPES.has(col.colType)) {
    const num = Number(str);
    return Number.isFinite(num) ? num : str;
  }
  return str;
}

/**
 * Pure-Node zero-dependency MySQL 8.x/9.x and MariaDB 10.x/11.x wire client.
 */
export async function connectMysqlWire({
  host = '127.0.0.1',
  port = 3306,
  user,
  password = '',
  database,
  caFile = '',
  sslCaPem = '',
  timeoutMs = 8000,
}) {
  const cleanHost = String(host || '').trim();
  if (!cleanHost || cleanHost.length > 255 || (/[\s/\\@:]/.test(cleanHost.replace(/^\[|\]$/g, '')) && !net.isIPv6(cleanHost))) {
    throw new Error('Некорректный MySQL/MariaDB Host');
  }
  const portNum = Number(port);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    throw new Error('Некорректный MySQL/MariaDB Port');
  }
  const cleanUser = String(user || '').trim();
  const cleanDb = String(database || '').trim();
  if (!cleanUser) throw new Error('Укажите пользователя MySQL/MariaDB (DB_USER)');
  if (!cleanDb) throw new Error('Укажите имя базы данных MySQL/MariaDB (DB_NAME)');

  let caPem = sslCaPem ? String(sslCaPem) : '';
  if (!caPem && caFile) caPem = fs.readFileSync(caFile, 'utf8');
  const isLocal = ['localhost', '127.0.0.1', '::1'].includes(cleanHost.toLowerCase());
  if (!isLocal && !caPem) {
    throw new Error('Для удалённого MySQL/MariaDB требуется CA-сертификат (DB_SSL_CA_FILE)');
  }

  let socket = net.createConnection({ host: cleanHost, port: portNum });
  let usingTls = false;
  const reader = createPacketReader(() => socket);
  let destroyed = false;

  try {
    await Promise.race([
      new Promise((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('error', reject);
      }),
      new Promise((_, reject) => setTimeout(() => {
        const err = new Error('Таймаут TCP-подключения к MySQL/MariaDB');
        err.code = 'ETIMEDOUT';
        reject(err);
      }, timeoutMs)),
    ]);

    const greet = await reader.nextPacket(timeoutMs);
    socket.setKeepAlive?.(true, 10000);
    const hs = parseInitialHandshake(greet.payload);
    let seq = greet.seq + 1;

    if (caPem) {
      if (!(hs.serverCaps & CLIENT_SSL)) {
        throw new Error('Сервер MySQL/MariaDB не поддерживает TLS/SSL');
      }
      socket.write(buildPacket(seq++, buildSslRequest({ database: cleanDb })));
      reader.detachSocket();
      const tlsSock = tls.connect({
        socket,
        ca: caPem,
        rejectUnauthorized: true,
        servername: cleanHost,
      });
      await new Promise((resolve, reject) => {
        tlsSock.once('secureConnect', resolve);
        tlsSock.once('error', reject);
      });
      socket = tlsSock;
      usingTls = true;
      reader.attachSocket(socket);
    }

    let activePlugin = hs.plugin;
    let scramble = hs.scramble;
    const token = authTokenFor(activePlugin, password, scramble);
    socket.write(buildPacket(seq++, buildHandshakeResponse({
      user: cleanUser,
      authToken: token,
      database: cleanDb,
      plugin: activePlugin,
      ssl: usingTls,
    })));

    while (true) {
      const pkt = await reader.nextPacket(timeoutMs);
      seq = pkt.seq + 1;
      const tag = pkt.payload[0];
      if (tag === 0x00) break;
      if (tag === 0xff) throw parseErrPacket(pkt.payload);
      if (tag === 0xfe) {
        const end = pkt.payload.indexOf(0x00, 1);
        activePlugin = end > 1 ? pkt.payload.subarray(1, end).toString('utf8') : 'mysql_native_password';
        scramble = pkt.payload.subarray(end + 1, end + 21);
        socket.write(buildPacket(seq++, authTokenFor(activePlugin, password, scramble)));
        continue;
      }
      if (tag === 0x01) {
        const sub = pkt.payload[1];
        if (sub === 0x03) continue; // fast_auth_success
        if (sub === 0x04) {
          if (usingTls) {
            socket.write(buildPacket(seq++, Buffer.concat([Buffer.from(password, 'utf8'), Buffer.from([0x00])])));
          } else {
            socket.write(buildPacket(seq++, Buffer.from([0x02])));
            const keyPkt = await reader.nextPacket(timeoutMs);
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
          }
          continue;
        }
      }
      throw new Error(`Unexpected MySQL auth packet 0x${tag.toString(16)}`);
    }

    async function rawQuery(sql, qTimeoutMs = 15000) {
      if (destroyed || socket.destroyed || !socket.writable) {
        const e = new Error('MySQL/MariaDB socket is not connected');
        e.code = 'PROTOCOL_CONNECTION_LOST';
        throw e;
      }
      const payload = Buffer.concat([Buffer.from([0x03]), Buffer.from(sql, 'utf8')]);
      socket.write(buildPacket(0, payload));
      const first = await reader.nextPacket(qTimeoutMs);
      const tag = first.payload[0];
      if (tag === 0xff) throw parseErrPacket(first.payload);
      if (tag === 0xfb) throw new Error('LOCAL INFILE is disabled for security');
      if (tag === 0x00) {
        const aff = readLenEncInt(first.payload, 1);
        const ins = readLenEncInt(first.payload, aff.next);
        const rows = [];
        rows.affectedRows = aff.value ?? 0;
        rows.insertId = ins.value ?? 0;
        return rows;
      }
      const { value: colCount } = readLenEncInt(first.payload, 0);
      const columns = [];
      for (let i = 0; i < colCount; i++) {
        const colPkt = await reader.nextPacket(qTimeoutMs);
        if (colPkt.payload[0] === 0xff) throw parseErrPacket(colPkt.payload);
        columns.push(parseColumnDefinition(colPkt.payload));
      }
      const eof1 = await reader.nextPacket(qTimeoutMs);
      if (eof1.payload[0] === 0xff) throw parseErrPacket(eof1.payload);
      const rows = [];
      while (true) {
        const rowPkt = await reader.nextPacket(qTimeoutMs);
        if (rowPkt.payload[0] === 0xff) throw parseErrPacket(rowPkt.payload);
        if (rowPkt.payload[0] === 0xfe && rowPkt.payload.length < 9) break;
        const row = Object.create(null);
        let off = 0;
        for (let i = 0; i < columns.length; i++) {
          const valRes = readLenEncStr(rowPkt.payload, off);
          off = valRes.next;
          row[columns[i].name] = decodeTextValue(columns[i], valRes.value);
        }
        rows.push(row);
      }
      rows.affectedRows = 0;
      rows.insertId = 0;
      return rows;
    }

    await rawQuery('SET NAMES utf8mb4', timeoutMs);
    await rawQuery("SET time_zone = '+00:00'", timeoutMs);
    await rawQuery("SET SESSION sql_mode = 'STRICT_ALL_TABLES,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION'", timeoutMs);

    return {
      serverVersion: hs.serverVersion,
      database: cleanDb,
      tls: usingTls,
      isAlive: () => !destroyed && !socket.destroyed && socket.writable,
      query: rawQuery,
      async close() {
        if (destroyed) return;
        destroyed = true;
        try { socket.write(buildPacket(0, Buffer.from([0x01]))); } catch { /* ignore */ }
        socket.end();
        socket.destroy();
      },
    };
  } catch (err) {
    destroyed = true;
    socket.destroy();
    throw err;
  }
}
