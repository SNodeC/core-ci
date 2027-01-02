"""Upgrade a private dump in place and account for every projected database column."""
import gzip
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from unittest.mock import patch

sys.path[:0] = [str(Path(__file__).parent), str(Path(__file__).parent / 'dashboard')]
from database import database
from stream_rows import committed


def measure(build, dump, output):
    report = {}
    with database() as (_, cli, environment, _), patch.dict(os.environ, environment):
        def sql(statement):
            value = subprocess.check_output([*cli, 'probe', '-e', statement], text=True).strip()
            return value

        with dump.open('rb') as source:
            subprocess.run([*cli, 'probe'], stdin=source, check=True)
        initial_version = sql('SELECT version FROM control')
        assert initial_version == '25'
        epoch = sql('SELECT epoch FROM control')
        retries = sql("SELECT attempt_id,acted_at,acted_by FROM attempt_actions WHERE action='retry' ORDER BY acted_at,attempt_id").splitlines()
        with tempfile.TemporaryDirectory(prefix='payloads-', dir=output) as directory:
            work = Path(directory)
            result = subprocess.run([str(Path(build) / 'wave_payloads'), environment['CORECI_TEST_DB_SOCKET'],
                environment['CORECI_TEST_DB_USER'], 'probe', str(work)], capture_output=True, text=True, timeout=180)
            assert result.returncode == 0, result.stdout + result.stderr
            upgraded_version = sql('SELECT version FROM control')
            assert upgraded_version == '31'
            assert sql('SELECT epoch FROM control') == epoch
            assert sql("SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='requests' AND column_name='event_id'") == '0'
            after = sql("SELECT repeated_attempt_id,at,started_by FROM wave_events WHERE kind='retry' ORDER BY at,repeated_attempt_id").splitlines()
            assert after == retries, (retries, after)
            current = json.loads((work / 'current.json').read_text())
            expected = committed(cli, current['keys'])
            coverage = {table: {} for table in expected}
            files = sorted(work.glob('*.json'))
            for path in files:
                if path.name != 'largest-running.json':
                    data = json.loads(path.read_text())
                    for table, rows in data['rows'].items():
                        for parts, columns in rows:
                            key = tuple(parts)
                            stored = expected[table][key]
                            assert all(stored[name] == value for name, value in columns.items()), (path.name, table, parts)
                            coverage[table].setdefault(key, dict(zip(data['keys'][table], parts))).update(columns)
            for table, rows in expected.items():
                assert coverage[table] == rows, (table, len(coverage[table]), len(rows),
                    list(rows.keys() - coverage[table].keys())[:5])
            report = {'dump_sha256': hashlib.file_digest(dump.open('rb'), 'sha256').hexdigest(),
                      'schema_upgrade': f'{initial_version} to {upgraded_version} in place; epoch preserved',
                      'recorded_retry_roots': len(retries),
                      'coverage': {table: len(rows) for table, rows in coverage.items()}, 'snapshots': {}, 'pieces': []}
            for name in ['current.json', 'largest-running.json']:
                raw = (work / name).read_bytes()
                data = json.loads(raw)
                report['snapshots'][name] = {'raw_bytes': len(raw), 'gzip_bytes': len(gzip.compress(raw, compresslevel=6, mtime=0)), 'tables': {}}
                for table in current['keys']:
                    rows = data['rows'].get(table, [])
                    body = json.dumps({'keys': {table: current['keys'][table]}, 'rows': {table: rows}}, separators=(',', ':'), sort_keys=True).encode() if rows else b''
                    report['snapshots'][name]['tables'][table] = {'rows': len(rows), 'raw_bytes': len(body), 'gzip_bytes': len(gzip.compress(body, compresslevel=6, mtime=0)) if body else 0}
                (output / name).write_bytes(raw)
            for path in sorted(work.glob('piece-*.json')):
                raw = path.read_bytes()
                report['pieces'].append({'name': path.name, 'raw_bytes': len(raw), 'gzip_bytes': len(gzip.compress(raw, compresslevel=6, mtime=0))})
            assert report['snapshots']['current.json']['gzip_bytes'] <= 1_000_000
            assert report['snapshots']['largest-running.json']['gzip_bytes'] <= 1_000_000
            assert all(p['gzip_bytes'] <= 5_000_000 for p in report['pieces'])
            (output / 'dump-verification.json').write_text(json.dumps(report, indent=2) + '\n')
    print(json.dumps({k: v for k, v in report.items() if k not in ['coverage', 'snapshots']}, indent=2))
    for name, value in report['snapshots'].items():
        print(name, value['raw_bytes'], value['gzip_bytes'])
    print('All available row columns reconstructed; private instance and intermediate payloads removed')


if __name__ == '__main__':
    destination = Path(sys.argv[3])
    destination.mkdir(parents=True, exist_ok=True)
    measure(sys.argv[1], Path(sys.argv[2]), destination)
