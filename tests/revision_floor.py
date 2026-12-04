"""Extract next-revision floors from a checked Contract X database backup."""

import argparse
import hashlib
import json
from pathlib import Path
import subprocess

from database import database


def revision_floors(dump, digest):
    with dump.open("rb") as source, database() as (_, cli, _, _):
        if hashlib.file_digest(source, "sha256").hexdigest() != digest:
            raise ValueError("backup hash mismatch")
        source.seek(0)
        subprocess.run([*cli, "probe"], stdin=source, check=True)
        version = subprocess.check_output([*cli, "probe", "-e", "SELECT version FROM coreci_schema"], text=True).strip()
        if version != "11":
            raise ValueError(f"expected schema 11, found {version}")
        # X advanced the high-water mark in the transaction allocating each revision.
        query = "SELECT HEX(record_key),payload FROM coreci_records WHERE section='revisions' ORDER BY record_key"
        raw = subprocess.check_output([*cli, "probe", "-e", query], text=True)
    floors = []
    for line in raw.splitlines():
        encoded, payload = line.split("\t")
        key = bytes.fromhex(encoded).decode().split("/")
        floor = json.loads(payload)
        if len(key) != 3 or not all(key) or type(floor) is not int or floor < 1:
            raise ValueError("invalid historical revision floor")
        floors.append(dict(package=key[0], version=key[1], target=key[2], next_revision=floor))
    return floors


def import_sql(floors):
    statements = ["START TRANSACTION;"]
    for row in floors:
        names = ",".join("_utf8mb4 X'" + row[k].encode().hex() + "'" for k in ("package", "version", "target"))
        statements.append(f"INSERT INTO revision_seeds (package,version,target,next_revision) VALUES ({names},{row['next_revision']}) "
                          "ON DUPLICATE KEY UPDATE next_revision=GREATEST(next_revision,VALUES(next_revision));")
    matches = ("revision_seeds s JOIN packages p ON p.name=s.package "
               "JOIN releases r ON r.package_id=p.id AND r.version=s.version JOIN targets t ON t.name=s.target "
               "JOIN items i ON i.release_id=r.id AND i.target_id=t.id")
    statements.extend([f"UPDATE {matches} SET i.next_revision=GREATEST(i.next_revision,s.next_revision);",
                       f"DELETE s FROM {matches};", "COMMIT;"])
    return "\n".join(statements)


def backup_test():
    import tempfile
    with database() as (_, cli, _, directory):
        subprocess.run([*cli, "probe", "-e",
            "CREATE TABLE coreci_schema (version INT PRIMARY KEY); INSERT INTO coreci_schema VALUES (11);"
            "CREATE TABLE coreci_records (section VARCHAR(32),record_key VARCHAR(512),payload LONGTEXT);"
            "INSERT INTO coreci_records VALUES ('revisions','lib/1.0.0/native',42),('revisions','lib/0.8.0/native',9)"], check=True)
        with tempfile.NamedTemporaryFile(dir=directory, suffix=".sql") as file:
            dump = Path(file.name)
            subprocess.run(["mariadb-dump", *cli[1:-2], "probe"], stdout=file, check=True)
            file.flush()
            digest = hashlib.sha256(dump.read_bytes()).hexdigest()
            floors = revision_floors(dump, digest)
            assert [r["next_revision"] for r in floors] == [9, 42]
    with database() as (_, cli, _, _):
        ddl = Path(__file__).resolve().parents[1] / "adapters/mariadb/Schema.sql"
        subprocess.run([*cli, "probe"], input=ddl.read_bytes(), check=True)
        for _ in range(2):
            subprocess.run([*cli, "probe"], input=import_sql(floors), text=True, check=True)
        rows = subprocess.check_output([*cli, "probe", "-e", "SELECT next_revision FROM revision_seeds ORDER BY version"], text=True)
        assert rows.splitlines() == ["9", "42"]
        assert subprocess.check_output([*cli, "probe", "-e", "SELECT count(*) FROM releases"], text=True).strip() == "0"
        subprocess.run([*cli, "probe", "-e",
            "INSERT INTO repositories (name,branch,ci_commit,ci_tree) VALUES ('owner/lib','main',REPEAT('a',40),REPEAT('b',40));"
            "INSERT INTO packages (name,repository_id) VALUES ('lib',1); INSERT INTO targets (name) VALUES ('native');"
            "INSERT INTO releases (package_id,version,source_commit) VALUES (1,'1.0.0',REPEAT('c',40));"
            "INSERT INTO items (release_id,target_id,state,reason,eligible) VALUES (1,1,'enrolled','',1)"], check=True)
        for floor in (42,43):
            subprocess.run([*cli, "probe"], input=import_sql(floors), text=True, check=True)
            selected = subprocess.check_output([*cli, "probe", "-e", "SELECT next_revision FROM items; SELECT version FROM revision_seeds"], text=True)
            assert selected.splitlines() == [str(floor), "0.8.0"]
            subprocess.run([*cli, "probe", "-e", "UPDATE items SET next_revision=43"], check=True)



if __name__ == "__main__":
    import sys
    if sys.argv[1:] == ["--test"]:
        backup_test()
        sys.exit(0)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dump", type=Path, required=True)
    parser.add_argument("--dump-sha256", required=True)
    parser.add_argument("--sql", action="store_true", help="emit the transaction for the paused Y cutover database")
    options = parser.parse_args()
    floors = revision_floors(options.dump, options.dump_sha256)
    print(import_sql(floors) if options.sql else json.dumps(dict(dump_sha256=options.dump_sha256, revision_floors=floors), indent=2))
