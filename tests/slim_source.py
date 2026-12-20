from pathlib import Path
import re
import runpy
import subprocess
import sys

root = Path(__file__).resolve().parents[1]
production = [p for directory in ('core', 'persistence', 'adapters', 'app')
              for p in (root / directory).rglob('*') if p.is_file()]
forbidden = ('CORECI_' + 'GITHUB_TOKEN', 'CORECI_' + 'ADMIN_TOKEN', 'Environment' + 'TokenProvider',
             'Job' + 'Cache', 'presentation' + 'Body', 'status' + 'Interval',
             'Dispatch' + 'Build', 'Dispatch' + 'Publish', 'Feed' + 'State', 'maxConcurrent' + 'Builds',
             'build-' + 'timeout', 'publish-' + 'timeout', 'max-concurrent-' + 'builds', 'coreci_graph_' + 'feeds',
             'Event' + 'Store', 'Event' + 'Row', 'Event' + 'Sql', 'Event' + 'Queue', 'load' + 'All', 're' + 'play',
             'get' + 'env', 'CORECI_' + 'WEBHOOK_SECRET', 'CORECI_' + 'CALLBACK_SECRET', 'CORECI_' + 'DB_PASSWORD')
for path in production:
    content = path.read_bytes()
    assert all(word.encode() not in content for word in forbidden), str(path)
    if path.suffix in ('.h', '.cpp'):
        assert not re.search(rb'\"Bearer [^\"]+\"', content), str(path)
assert not any('InMemory' in p.name for p in (root / 'persistence').iterdir())
assert not any('Jobs' in p.name for p in (root / 'adapters/github').iterdir())
symbols = subprocess.check_output(['nm', '-C', sys.argv[1]], text=True)
assert not any(word in symbols for word in ('coreci::legacy', 'EventRow', 'EventSql', 'EventQueue', 'EventStore', 'loadAll'))
assert not re.search(r'SELECT[^;]*coreci_log', (root / 'adapters/mariadb/MariaDBStateStore.cpp').read_text())
unit = (root / 'packaging/core-ci.service.in').read_text()
assert 'EnvironmentFile' not in unit and 'CORECI_' not in unit
assert all(name in unit for name in ('XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR'))
source_suffixes = {'.cpp', '.h', '.js', '.html', '.css', '.py'}
lines = sum(len(path.read_text().splitlines()) for path in production if path.suffix in source_suffixes)
schema = (root / 'adapters/mariadb/Schema.sql').read_text()
ddl = len(schema.splitlines())
ceiling = 11_614
assert f"generator and DDL ceiling is {ceiling:,}" in (root / "SPEC.md").read_text()
# The only non-source dashboard assets are the existing font and its licence.
for path in production:
    if (root / "app/dashboard") in path.parents and path.suffix not in source_suffixes:
        assert path.relative_to(root / "app/dashboard").as_posix() in ("geist-latin.woff2", "Geist-OFL.txt"), path
generate = runpy.run_path(str(root / 'adapters/mariadb/rows.py'))['generate']
print(f'Daemon source {lines} (including generator) + DDL {ddl} = {lines + ddl} (Gate 1 ceiling {ceiling}, target 5000)')
print(f'Generated bindings {len(generate(schema).splitlines())} lines (reported separately)')
if '--gate-1' in sys.argv:
    assert lines + ddl <= ceiling, ('Gate 1 daemon source and DDL ceiling exceeded', lines, ddl)
print('Daemon source and linked binary contain no replay, legacy persistence or configuration environment lookup')
