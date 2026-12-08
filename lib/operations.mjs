import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const manifest = JSON.parse(fs.readFileSync(new URL('../version.json', import.meta.url)));
export const version = manifest.version;
export const stable = /^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/;
export function compare(a, b) {
  if (!stable.test(a) || !stable.test(b)) throw new Error('Invalid stable version');
  const parts = b.split('.').map(Number);
  for (const [i, n] of a.split('.').map(Number).entries()) if (n !== parts[i]) return Math.sign(n - parts[i]);
  return 0;
}
export function mobilePolicy(platform) {
  const policy = manifest.mobile[platform];
  const raw = process.env[platform.toUpperCase() + '_STORE_URL'];
  const allowed = platform === 'android' ? 'play.google.com' : 'apps.apple.com';
  const url = raw ? new URL(raw) : null;
  if (url && (url.protocol !== 'https:' || url.hostname !== allowed || url.username || url.password)) throw new Error('Invalid store URL');
  return {...policy, storeUrl:url?.href || null};
}
export function openOperations(shared) {
  fs.mkdirSync(shared, {recursive:true, mode:0o700});
  const db = new DatabaseSync(path.join(shared, 'operations.db'));
  db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS jobs (
      id INTEGER PRIMARY KEY, action TEXT NOT NULL, actor TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'queued', step TEXT NOT NULL DEFAULT 'Queued', progress INTEGER NOT NULL DEFAULT 0,
      created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, finished TEXT, prior TEXT);
    CREATE UNIQUE INDEX IF NOT EXISTS one_job ON jobs ((1)) WHERE state IN ('queued','running');
    CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, job INTEGER, at TEXT DEFAULT CURRENT_TIMESTAMP, message TEXT);
    CREATE INDEX IF NOT EXISTS event_job ON events(job,id);
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
  return db;
}
export function enqueue(db, action, actor) {
  if (!['check','install','backup','rollback'].includes(action)) throw new Error('Unknown deployment action');
  try { return Number(db.prepare('INSERT INTO jobs(action,actor) VALUES(?,?)').run(action,actor).lastInsertRowid); }
  catch (error) { if (error.errcode === 2067) throw Object.assign(new Error('Another deployment action is pending'),{code:'BUSY'}); throw error; }
}
export function setting(db,key) {
  return JSON.parse(db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value ?? 'null');
}
export function save(db,key,value) {
  db.prepare('INSERT OR REPLACE INTO settings VALUES(?,?)').run(key, JSON.stringify(value));
}
export function statusOf(db) {
  const latest = setting(db,'latest');
  return {current:version, latest, available:!!latest && compare(latest.version,version)>0, backup:setting(db,'backup'),
    previous:setting(db,'previous'), history:db.prepare('SELECT id,action,actor,state,progress,step,created,finished FROM jobs ORDER BY id DESC LIMIT 30').all(),
    logs:db.prepare('SELECT job,at,message FROM events ORDER BY id DESC LIMIT 100').all()};
}
