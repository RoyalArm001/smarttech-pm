import os
import sqlite3
import subprocess
import sys
import tempfile
from pathlib import Path

# This job runs against an isolated MySQL service with a disposable database.
with tempfile.TemporaryDirectory() as temp:
    file = Path(temp) / "fixture.db"
    env = {**os.environ, "NODE_ENV": "test", "DB_PATH": str(file), "SMARTTECH_DATA_DIR": temp}
    seed_script = (
        "import { loadConfig } from './src/core/config.mjs';"
        "import { openDatabase } from './src/db/db.mjs';"
        "import { runMigrations } from './src/db/migrate.mjs';"
        "const cfg = loadConfig(process.env, { allowSetupMode: true });"
        "const db = openDatabase(process.env.DB_PATH);"
        "runMigrations(db, cfg, { skipBackup: true });"
        "db.close();"
    )
    subprocess.run(["node", "--input-type=module", "-e", seed_script], env=env, check=True)
    with sqlite3.connect(file) as db:
        db.execute("CREATE TABLE transfer_probe (i INTEGER, r REAL, t TEXT, b BLOB)")
        db.execute("INSERT INTO transfer_probe VALUES (?,?,?,?)", (2**61+1,-1.25,"Ստուգում\nΩ",b"\x00\xff"))
        db.execute("INSERT INTO transfer_probe VALUES (NULL,NULL,NULL,NULL)")
    db.close()
    command = [sys.executable,"scripts/sqlite-to-mysql.py",str(file)]
    subprocess.run(command,check=True)
    if subprocess.run(command).returncode == 0:
        raise RuntimeError("Importer accepted a populated target")
