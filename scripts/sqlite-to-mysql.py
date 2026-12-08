"""Transfer a verified standalone SQLite snapshot into an empty, dedicated MySQL staging schema."""
import argparse
import hashlib
import math
import os
import re
import sqlite3
import struct
from pathlib import Path


def identifier(name):
    if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,63}", name):
        raise ValueError("Unsupported SQL identifier")
    return chr(96) + name + chr(96)


def sql_type(declaration):
    kind = declaration.upper()
    if "INT" in kind:
        return "BIGINT"
    if any(word in kind for word in ("CHAR", "CLOB", "TEXT")):
        return "LONGTEXT"
    if any(word in kind for word in ("REAL", "FLOA", "DOUB")):
        return "DOUBLE"
    if kind == "BLOB":
        return "LONGBLOB"
    raise ValueError("SQLite affinity requires a reviewed MySQL type mapping")


def feed(digest, row):
    for value in row:
        if value is None:
            kind, data = b"n", b""
        elif isinstance(value, int):
            kind, data = b"i", str(value).encode()
        elif isinstance(value, float) and math.isfinite(value):
            kind, data = b"f", struct.pack(">d", value)
        elif isinstance(value, str):
            kind, data = b"s", value.encode("utf-8")
        elif isinstance(value, bytes):
            kind, data = b"b", value
        else:
            raise ValueError("Unsupported value in snapshot")
        digest.update(kind + len(data).to_bytes(8, "big") + data)


def transfer(source, target):
    import pymysql
    with target.cursor() as cursor:
        cursor.execute("SHOW TABLES")
        if cursor.fetchone():
            raise ValueError("Target staging database must be empty")
        if source.execute("PRAGMA integrity_check").fetchall() != [("ok",)] or source.execute("PRAGMA foreign_key_check").fetchone():
            raise ValueError("Snapshot failed SQLite integrity or foreign key checks")
        tables = source.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*' ORDER BY name")
        for (table,) in tables:
            name = identifier(table)
            columns = source.execute("PRAGMA table_info(" + name + ")").fetchall()
            names = ", ".join(identifier(c[1]) for c in columns)
            ddl = ", ".join(identifier(c[1]) + " " + sql_type(c[2]) for c in columns)
            cursor.execute("CREATE TABLE " + name + " (__st_order BIGINT PRIMARY KEY," + ddl + ") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4")
            expected = hashlib.sha256()
            rows = source.execute("SELECT " + names + " FROM " + name)
            count = 0
            while batch := rows.fetchmany(128):
                values = []
                for row in batch:
                    count += 1
                    feed(expected, row)
                    values.append((count, *row))
                cursor.executemany("INSERT INTO " + name + " VALUES (" + ",".join(["%s"] * (len(columns) + 1)) + ")", values)
            actual = hashlib.sha256()
            checked = 0
            with target.cursor(pymysql.cursors.SSCursor) as reader:
                reader.execute("SELECT " + names + " FROM " + name + " ORDER BY __st_order")
                for row in reader:
                    checked += 1
                    feed(actual, row)
            if count != checked or actual.digest() != expected.digest():
                raise ValueError("MySQL readback differs for " + table)
            target.commit()
            print("PASS", table, count, "rows, typed SHA-256 readback")


def main():
    import pymysql
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("snapshot", type=Path)
    args = parser.parse_args()
    snapshot = args.snapshot.resolve(strict=True)
    if any(Path(str(snapshot) + s).exists() for s in ("-wal", "-shm", "-journal")):
        raise ValueError("Use an independent verified snapshot, including committed WAL transactions")
    database = os.environ["DB_NAME"]
    if not re.fullmatch(r"[A-Za-z0-9_]+_staging", database):
        raise ValueError("Use a separate database ending in _staging")
    host = os.environ["DB_HOST"]
    tls = {}
    if host not in ("localhost", "127.0.0.1", "::1"):
        tls = dict(ssl_ca=os.environ["MYSQL_SSL_CA"], ssl_verify_cert=True, ssl_verify_identity=True)
    source = sqlite3.connect(snapshot.as_uri() + "?mode=ro&immutable=1", uri=True)
    try:
        with pymysql.connect(host=host, port=int(os.getenv("DB_PORT", "3306")), database=database,
                             user=os.environ["DB_USER"], password=os.environ["DB_PASSWORD"],
                             charset="utf8mb4", **tls) as target:
            transfer(source, target)
    finally:
        source.close()


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        # Driver messages may quote data from a failed row. Never include them in a CI or hosting log.
        print("FAIL", type(error).__name__, "Check the snapshot, empty staging schema, credentials, TLS and column types.")
        raise SystemExit(1) from None
