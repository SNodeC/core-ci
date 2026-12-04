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


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dump", type=Path, required=True)
    parser.add_argument("--dump-sha256", required=True)
    options = parser.parse_args()
    print(json.dumps(dict(dump_sha256=options.dump_sha256,
                          revision_floors=revision_floors(options.dump, options.dump_sha256)), indent=2))
