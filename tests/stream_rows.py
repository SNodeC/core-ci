"""Reconstruct the daemon's committed rows with an independent SSE subscriber."""
from contextlib import ExitStack
import json
import subprocess

from checks import Stream


def apply(store, keys, tables):
    for table, edits in tables.items():
        rows = store[table]
        for pk, values in edits:
            key = tuple(pk)
            if values is None:
                del rows[key]
            else:
                assert set(keys[table]).isdisjoint(values)
                if key not in rows:
                    rows[key] = dict(zip(keys[table], pk, strict=True))
                elif table in ('publications', 'publication_items'):
                    assert set(values) == rows[key].keys() - set(keys[table])
                    assert any(rows[key][k] != v for k, v in values.items())
                else:
                    assert values and all(rows[key][k] != v for k, v in values.items())
                rows[key].update(values)


def committed(cli, keys, database="probe"):
    def sql(statement):
        return subprocess.check_output([*cli, '-B', '-N', '--raw', database, '-e', statement], text=True).splitlines()

    columns = sql("SELECT table_name,column_name,column_type FROM information_schema.columns "
                  "WHERE table_schema=DATABASE() ORDER BY table_name,ordinal_position")
    schema = {}
    for entry in columns:
        table, name, kind = entry.split('\t')
        if (table, name) != ('documents', 'body'):
            schema.setdefault(table, {})[name] = kind
    assert keys.keys() == schema.keys()
    result = {table: {} for table in schema}
    statements = ['START TRANSACTION WITH CONSISTENT SNAPSHOT']
    for table, fields in schema.items():
        # Request the stored JSON text explicitly, including JSON string scalars.
        expressions = {name: f"CAST(`{name}` AS CHAR)" if kind == "longtext" else f"`{name}`"
                       for name, kind in fields.items()}
        pairs = ','.join(f"'{name}',{expression}" for name, expression in expressions.items())
        statements.append(f"SELECT '{table}', JSON_OBJECT({pairs}) FROM `{table}`")
    for entry in sql(';'.join([*statements, 'COMMIT'])):
        table, data = entry.split('\t', 1)
        row = json.loads(data)
        for col, value in row.items():
            kind = schema[table][col]
            if kind == 'tinyint(1)' and value is not None:
                row[col] = bool(value)
            # MariaDB represents JSON as LONGTEXT with a JSON_VALID constraint.
            if kind == 'longtext' and isinstance(value, str):
                row[col] = json.loads(value)
        result[table][tuple(row[k] for k in keys[table])] = row
    return result


def compare(fx, cli, freeze, wall):
    fx.sources["owner/a"]["targets"] = ["t1"]
    assert fx.webhook("owner/a") == 200
    run, build = fx.dispatches.get(timeout=12)
    owner = dict(attempt=int(build["attempt"]), run_id=run, run_attempt=1)
    freeze()
    with ExitStack() as stack:
        def connect(token=None):
            stream = Stream(fx, {"Last-Event-ID": token} if token else {})
            stack.callback(stream.close)
            return stream

        first, second = connect(), connect()
        _, kind, snap = first.next()
        assert kind == "snapshot"
        token = first.ids.get(timeout=5)
        assert second.next()[2]["rows"] == snap["rows"]
        assert second.ids.get(timeout=5) == token
        keys = snap["keys"]
        rows = {name: {} for name in keys}
        apply(rows, keys, snap["rows"])
        setting = dict(repo="owner/b", provider="owner/a", enabled=False)
        assert fx.post("/api/downstream-rebuilds", dict(provider="owner/a", enabled=False))[0] == 200
        assert fx.post("/api/automatic-rebuild", setting)[0] == 200
        assert fx.post("/api/automatic-rebuild", dict(setting, enabled=True))[0] == 200
        assert fx.post("/api/automatic-rebuild", dict(setting, repo="owner/c"))[0] == 200
        assert fx.callback(build, "claim", **owner).status == 200
        assert fx.post("/api/dispatch-paused", {"paused": True})[0] == 200
        assert fx.callback(build, "report", **owner, status="finished", outcome="failed", reason="compiler failed",
                           timings=json.dumps({"compile": 17})).status == 200
        freeze(wall + 300_000_000)
        joined = connect()
        _, _, cutoff = joined.next()
        resumed = connect(token)
        current = snap["version"]
        while current < cutoff["version"]:
            _, kind, patch = first.next()
            assert kind == "patch" and patch["version"] == current + 1
            assert second.next()[2] == resumed.next()[2] == patch
            apply(rows, keys, patch.get("rows", {}))
            current = patch["version"]
        assert resumed.next()[1:] == ("caught-up", f'{snap["run"]}:{current}')
        expected = committed(cli, keys)
        assert connect().next()[2]["version"] == current, "database comparison crossed a commit"
        # Snapshot intentionally omits settled history: reach it through the immutable identities.
        for id, wave in cutoff["waves"].items():
            if not wave["running"]:
                piece = json.load(fx.request('/api/waves/' + id))
                for name, records in piece['rows'].items():
                    for parts, columns in records:
                        key = tuple(parts)
                        target = rows[name].setdefault(key, dict(zip(keys[name], parts, strict=True)))
                        for column, value in columns.items():
                            target.setdefault(column, value)
        for name, entries in expected.items():
            assert entries == rows[name], name
        print(f"Version {current}, {len(expected)} tables, {sum(map(len, expected.values()))} matching rows")
        assert connect("different-run:0").next()[1] == "snapshot"


def resume_limits(fx, freeze, wall):
    with ExitStack() as stack:
        def connect(token=None):
            stream = Stream(fx, {"Last-Event-ID": token} if token else {})
            stack.callback(stream.close)
            return stream

        freeze()
        watcher = connect()
        assert watcher.next()[1] == "snapshot"
        token = watcher.ids.get(timeout=5)
        for i in range(2):
            # Two separately committed declarations exceed the serialized history budget.
            fx.sources["owner/a"]["title"] = str(i) * 600_000
            fx.revisions["owner/a"] = (str(i + 1) * 40, str(i + 2) * 40)
            assert fx.post("/api/reconcile", {})[0] == 200
            freeze(wall + (i + 1) * 1_000_000_000)
            _, kind, data = watcher.next()
            assert kind == "patch" and len(json.dumps(data)) > 600_000
        expired = connect(token)
        assert expired.next()[1] == "snapshot"
        old = expired.ids.get(timeout=5)
        assert expired.next()[1:] == ("caught-up", old)
        for i in (32, 63):
            freeze(wall + i * 1_000_000_000)
            expired.comments.get(timeout=5)
        assert expired.messages.empty()
    fx.advance(63)
    fx.restart(hard=True)
    from database import eventually
    from urllib.error import URLError

    def listening():
        try:
            return fx.status()["discovery_ready"]
        except (URLError, ConnectionError):
            return False

    assert eventually(listening)
    after = Stream(fx, {"Last-Event-ID": old})
    try:
        assert after.next()[1] == "snapshot"
        assert old.split(":")[0] != after.ids.get(timeout=5).split(":")[0]
    finally:
        after.close()
