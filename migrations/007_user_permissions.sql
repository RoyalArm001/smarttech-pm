-- 007: Per-user customizable module & action permissions (stored in SQLite Control DB and synced to MySQL)
ALTER TABLE users ADD COLUMN permissions_json TEXT DEFAULT NULL;
