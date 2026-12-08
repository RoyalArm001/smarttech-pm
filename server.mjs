// Smart Tech PM — Hardened Entrypoint (Node.js 22.13+ / 24+, SQLite, Argon2id/scrypt2, AES-256-GCM)
import { createApp } from './src/app.mjs';

const [NODE_MAJOR, NODE_MINOR] = process.versions.node.split('.').map(Number);
if (NODE_MAJOR < 22 || (NODE_MAJOR === 22 && NODE_MINOR < 13)) {
  console.error(`Нужен Node.js 22.13 или новее, установлен ${process.versions.node}`);
  process.exit(1);
}

const app = createApp(process.env);
if (typeof PhusionPassenger !== 'undefined') {
  app.server.listen('passenger');
} else {
  const addr = await app.start();
  console.log(`Smart Tech PM listening ${addr.port}`);
  console.log(`Smart Tech PM запущен: http://${addr.address === '0.0.0.0' ? 'localhost' : addr.address}:${addr.port}`);
  console.log(`Схема БД: v${app.migrationStatus.currentVersion} (применено миграций: ${app.migrationStatus.appliedCount})`);
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    await app.stop();
    process.exit(0);
  });
}
