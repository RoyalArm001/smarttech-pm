// Test-only in-process SMTP server: plaintext, implicit TLS or STARTTLS; records delivered messages.
import net from 'node:net';
import tls from 'node:tls';
import { once } from 'node:events';

export async function startFakeSmtp({ implicitTls = null, starttls = null, requireAuth = false } = {}) {
  const messages = [];
  const authAttempts = [];
  const sockets = new Set();

  function handle(socket, secure, greet = true) {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    socket.setEncoding('utf8');
    let buf = '';
    let inData = false;
    let data = '';
    let authed = !requireAuth;
    let envelope = { from: '', to: [] };
    const send = line => socket.write(line + '\r\n');
    if (greet) send('220 fake.smtp.test ESMTP');
    const onData = chunk => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\r\n')) !== -1) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            messages.push({ ...envelope, data, secure });
            envelope = { from: '', to: [] };
            data = '';
            send('250 2.0.0 queued');
          } else {
            data += (line.startsWith('..') ? line.slice(1) : line) + '\r\n';
          }
          continue;
        }
        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
          const ext = ['250-fake.smtp.test', '250-AUTH PLAIN LOGIN', '250-8BITMIME'];
          if (starttls && !secure) ext.push('250-STARTTLS');
          ext.push('250 SIZE 10485760');
          socket.write(ext.join('\r\n') + '\r\n');
        } else if (upper === 'STARTTLS' && starttls && !secure) {
          send('220 2.0.0 Ready to start TLS');
          socket.removeListener('data', onData);
          const secureSocket = new tls.TLSSocket(socket, { isServer: true, key: starttls.key, cert: starttls.cert });
          handle(secureSocket, true, false);
          return;
        } else if (upper.startsWith('AUTH PLAIN ')) {
          const decoded = Buffer.from(line.slice(11), 'base64').toString('utf8').split('\0');
          authAttempts.push({ user: decoded[1], secure });
          authed = true;
          send('235 2.7.0 Authentication successful');
        } else if (upper.startsWith('MAIL FROM:')) {
          if (!authed) { send('530 5.7.0 Authentication required'); continue; }
          envelope.from = line.slice(10).trim();
          send('250 OK');
        } else if (upper.startsWith('RCPT TO:')) {
          envelope.to.push(line.slice(8).trim());
          send('250 OK');
        } else if (upper === 'DATA') {
          inData = true;
          send('354 End data with <CR><LF>.<CR><LF>');
        } else if (upper === 'NOOP' || upper === 'RSET') {
          send('250 2.0.0 OK');
        } else if (upper === 'QUIT') {
          send('221 Bye');
          socket.end();
        } else {
          send('502 5.5.2 Command not recognized');
        }
      }
    };
    socket.on('data', onData);
  }

  const server = implicitTls
    ? tls.createServer({ key: implicitTls.key, cert: implicitTls.cert }, s => handle(s, true))
    : net.createServer(s => handle(s, false));
  server.on('tlsClientError', () => {});
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: server.address().port,
    messages,
    authAttempts,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise(r => server.close(r));
    },
  };
}

/** Decodes the base64 text/plain body produced by src/mail.mjs. */
export function decodeBody(raw) {
  const [, body = ''] = raw.split('\r\n\r\n');
  return Buffer.from(body.replace(/\r\n/g, ''), 'base64').toString('utf8');
}

export async function waitFor(fn, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = fn();
    if (v) return v;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for condition');
}
