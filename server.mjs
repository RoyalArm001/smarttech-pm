// Smart Tech PM — Hardened Entrypoint (Node.js 22.13+ / 24+, MySQL/MariaDB live DB, Argon2id/scrypt2, AES-256-GCM)
import { createApp } from './src/core/app.mjs';

const [NODE_MAJOR, NODE_MINOR] = process.versions.node.split('.').map(Number);
if (NODE_MAJOR < 22 || (NODE_MAJOR === 22 && NODE_MINOR < 13)) {
  console.error(`Нужен Node.js 22.13 или новее, установлен ${process.versions.node}`);
  process.exit(1);
}

const allowSetupMode = process.env.SMARTTECH_ALLOW_SETUP === '1' || process.env.SMARTTECH_SETUP_MODE === '1';
const app = createApp(process.env, { allowSetupMode });
if (typeof PhusionPassenger !== 'undefined') {
  app.server.listen('passenger');
  globalThis.__smarttechOnBootHealthy?.();
} else {
  const addr = await app.start();
  globalThis.__smarttechOnBootHealthy?.();
  console.log(`Smart Tech PM listening ${addr.port}`);
  console.log(`Smart Tech PM запущен: http://${addr.address === '0.0.0.0' ? 'localhost' : addr.address}:${addr.port}`);
  const ver = app.migrationStatus?.currentVersion ?? (app.cfg.setupMode ? 0 : 12);
  console.log(app.cfg.setupMode ? 'Режим: Setup Mode (/setup)' : `БД MySQL/MariaDB · Схема: v${ver}`);
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    await app.stop();
    process.exit(0);
  });
}
