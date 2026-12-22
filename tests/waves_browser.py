"""Verify native browser input, cache transfers and live scroll anchoring with GitHubSim."""
import base64
import hashlib
import json
import os
from pathlib import Path
import queue
import subprocess
import sys
import time
from unittest.mock import patch

sys.path[:0] = [str(Path(__file__).parent), str(Path(__file__).parent / 'dashboard')]
from cryptography import x509
from cryptography.hazmat.primitives import serialization
from database import database, eventually
from fixture import daemon_log, fixture
from checks import Stream
from scheduler_http import finish_build, publication_fields, native_inventory


def check(build, screenshots):
    with database() as (_, cli, environment, _), patch.dict(os.environ, environment), \
            fixture(build, small=True, virtual_clock="wall", coreci_options={'github_slots': '8', 'batch-delay': '0',
                'queue-deadline': '600', 'execution-deadline': '600', 'reconcile-interval': '86400', 'run-poll': '86400'}) as fx:
        # Advance writer deadlines only after the browser drains HTTP work. Keep
        # periodic discovery, polling and token expiry outside the live Retry interval.
        # Reconciliation, failed discovery and expiry have independent coverage.
        fx.token_lifetime = 86_400
        targets = fx.catalog['targets']
        targets.extend(dict(targets[0], id=f't{index}') for index in range(3, 41))
        for target in targets:
            target['arch'] = target['id']
            if target['id'] != 't1':
                target['family'] = 'rpm'
        for source in fx.sources.values():
            source['targets'] = [t['id'] for t in targets]
            source['build'] = {'deb': 'ci/deb.sh'}
        for name in 'fghz':
            repo = 'owner/' + name
            fx.registry['repositories'].append(repo)
            fx.sources[repo] = dict(fx.sources['owner/a'], package=name, title=name, depends_on=['f'] if name in 'gh' else [],
                                    targets=['t2'] if name == 'z' else ['t1'])
        fx.ready()
        assert fx.request('/').status == 200

        def sql(statement):
            return subprocess.check_output([*cli, 'probe', '-e', statement], text=True).strip()

        def snapshot():
            stream = Stream(fx)
            try:
                value = stream.next()[2]
            finally:
                stream.close()
            return value

        def drain(count):
            end = time.monotonic() + 120
            done = False
            while not done and time.monotonic() < end:
                try:
                    run, values = fx.dispatches.get(timeout=.25)
                    if 'request_id' in values:
                        # Real dispatch, claim and completion at distinct instants.
                        facts = dict(attempt=int(values['attempt']), run_id=run, run_attempt=1)
                        fx.advance(3)
                        assert fx.callback(values, 'claim', **facts).status == 200
                        fx.advance(7)
                        assert fx.callback(values, 'report', **facts, status='finished', outcome='built', artifact_id=5,
                                           artifact_digest='a' * 64, inventory=native_inventory(fx, values)).status == 200
                        fx.runs[run].update(status='completed', conclusion='success')
                    else:
                        fx.advance(2)
                        report = publication_fields(fx, values, run)
                        fx.advance(4)
                        assert fx.callback(values, 'report', **report).status == 200
                        fx.runs[run].update(status='completed', conclusion='success')
                    fx.advance(5)
                except queue.Empty:
                    state = fx.status()
                    done = int(sql('SELECT COUNT(*) FROM outputs')) >= count and not state['slots'] and not state['ready'] and all(not w['running'] for w in snapshot()['waves'].values())
            assert done, {'output_count': sql('SELECT COUNT(*) FROM outputs'), 'pending': fx.status()['ready'], 'slots': fx.status()['slots']}

        for repo in fx.registry['repositories'][:5]:
            assert fx.webhook(repo) == 200
        drain(5)
        assert fx.webhook('owner/a', 'v2.0.0') == 200
        drain(10)
        wave = sql("SELECT id FROM wave_events WHERE release_id=(SELECT r.id FROM releases r JOIN packages p ON p.id=r.package_id WHERE p.name='a' AND r.version='2.0.0')")
        assert fx.post('/api/rebuild', {'item': 'e/1.0.0/t1'})[0] == 200
        run, failed = fx.dispatches.get(timeout=12)
        facts = dict(attempt=int(failed['attempt']), run_id=run, run_attempt=1)
        assert fx.callback(failed, 'claim', **facts).status == 200
        assert fx.callback(failed, 'report', **facts, status='finished', outcome='failed', reason='seed compilation failed').status == 200
        fx.runs[run].update(status='completed', conclusion='failure')
        assert eventually(lambda: next(i for i in fx.status()['items'] if i['id']=='e/1.0.0/t1')['state']=='failed')
        assert fx.post('/api/retry', {'item': 'e/1.0.0/t1'})[0] == 200
        drain(11)
        assert fx.post('/api/rebuild', {'item': 'e/1.0.0/t1'})[0] == 200
        drain(12)
        point = sql('SELECT name FROM rollback_points ORDER BY publication_id DESC LIMIT 1')
        fx.advance(10)
        assert fx.post('/api/restore', {'target': point})[0] == 200
        run, restore = fx.dispatches.get(timeout=12)
        facts = dict(attempt=int(restore['attempt']), run_id=run, run_attempt=1)
        assert fx.callback(restore, 'claim', **facts).status == 200
        assert fx.callback(restore, 'report', **facts, status='finished', outcome='restored', **fx.plan(restore)).status == 200
        fx.runs[run].update(status='completed', conclusion='success')
        assert fx.post('/api/dispatch-paused', {'paused': False})[0] == 200
        fx.advance(10)
        # Keep a real frozen publication active so its page also grows and shrinks
        # as writer failures and operator retries change its attention section.
        assert fx.post('/api/rebuild', {'item': 'b/1.0.0/t1'})[0] == 200
        run, writing_build = fx.dispatches.get(timeout=12)
        finish_build(fx, run, writing_build)
        run, writing = fx.dispatches.get(timeout=12)
        live_wave = sql("SELECT event_id FROM attempts a JOIN documents d ON d.id=a.document_id WHERE d.operation=X'" + writing_build['request_id'].encode().hex() + "' ORDER BY a.number DESC LIMIT 1")
        publication = sql("SELECT p.id FROM publications p JOIN documents d ON d.id=p.document_id WHERE d.operation=X'" + writing['publication_id'].encode().hex() + "'")
        for name in 'fghz':
            assert fx.webhook('owner/' + name) == 200
        run, failed = fx.dispatches.get(timeout=12)
        assert fx.plan(failed)['package'] == 'f'
        facts = dict(attempt=int(failed['attempt']), run_id=run, run_attempt=1)
        assert fx.callback(failed, 'claim', **facts).status == 200
        fx.advance(5)
        assert fx.callback(failed, 'report', **facts, status='finished', outcome='failed', reason='Compiler failed in the package tests').status == 200
        fx.runs[run].update(status='completed', conclusion='failure')
        assert eventually(lambda: sum(i['stage'] == 'blocked' for i in fx.status()['items']) >= 2)
        process = subprocess.Popen(['node', str(Path(__file__).parent / 'dashboard/browser.mjs'),
            fx.app, str(fx.work / 'chrome'), str(screenshots), 'e/1.0.0/t1', publication, wave, base64.b64encode(hashlib.sha256(x509.load_pem_x509_certificate(fx.cert.read_bytes()).public_key().public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)).digest()).decode(), 'live', live_wave, str(fx.clock_path)],
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        for line in process.stdout:
            print(line, end='', flush=True)
            if line.startswith('SIM_CHECK_TAG'):
                assert fx.webhook('owner/a', 'check/v2.0.0') == 200
            elif line.startswith('SIM_DISCOVERY_FAILURE'):
                source = fx.sources['owner/a']
                version = source['releases']
                source['releases'] = 'BAD'
                try:
                    assert fx.post('/api/reconcile', {})[0] == 503
                finally:
                    source['releases'] = version
            elif line.startswith('SIM_DISCOVERY_RECOVERY'):
                assert fx.post('/api/reconcile', {})[0] == 200
            elif line.startswith('SIM_RUN_STARTED '):
                fx.runs[int(line.split()[1])].update(status='in_progress')
            elif line.startswith('SIM_ADVANCE '):
                fx.advance(int(line.split()[1]))
                # Changing the fixture clock alone cannot interrupt an idle event loop.
                fx.status()
            elif line.startswith('SIM_RUN_COMPLETED '):
                fx.runs[int(line.split()[1])].update(status='completed', conclusion='failure')
        status = process.wait(timeout=10)
        log = daemon_log(fx.work / 'daemon.log')
        print('Fixture before shutdown', dict(daemon=fx.process.poll(), simulator=fx.thread.is_alive(),
              offset=fx.offset, timeouts=log.count('timeout'), epoll=log.count('epoll_ctl MOD failed'),
              status=status, wall=time.time()))
        assert fx.process.poll() is None and fx.thread.is_alive()
        assert status == 0


if __name__ == '__main__':
    target = Path(sys.argv[2]) if len(sys.argv) > 2 else Path(sys.argv[1]) / 'dashboard-screenshots'
    target.mkdir(parents=True, exist_ok=True)
    check(sys.argv[1], target)
