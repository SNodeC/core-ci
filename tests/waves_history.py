"""Exercise causal history at the authenticated HTTP/row boundary with GitHubSim."""
from contextlib import ExitStack
import gzip
import json
import os
from pathlib import Path
import queue
import subprocess
import sys
import zlib
from unittest.mock import patch

sys.path[:0] = [str(Path(__file__).parent), str(Path(__file__).parent / 'dashboard')]
from database import database, eventually
from fixture import fixture
from checks import Stream
from scheduler_http import finish_build, publication_fields, sse_clock
from stream_rows import committed


def decoded(response):
    body = response.read()
    encoding = response.headers.get('Content-Encoding')
    if encoding == 'gzip':
        body = gzip.decompress(body)
    elif encoding == 'deflate':
        body = zlib.decompress(body)
    return json.loads(body)


def snapshot(fx):
    stream = Stream(fx)
    try:
        value = stream.next()[2]
    finally:
        stream.close()
    return value


def validate(model, expected):
    count = 0
    for table, rows in model['rows'].items():
        for parts, columns in rows:
            row = expected[table][tuple(parts)]
            assert all(row[name] == value for name, value in columns.items()), (table, parts, columns, row)
            count += 1
    return count


def check(build):
    with database() as (_, cli, environment, _), patch.dict(os.environ, environment), \
            fixture(build, small=True, virtual_clock=True,
                    coreci_options={'queue-deadline': '86400', 'execution-deadline': '21600', 'run-poll': '900', 'batch-delay': '0'}) as fx:
        fx.registry['repositories'] = ['owner/a', 'owner/b']
        for source in fx.sources.values():
            source['targets'] = ['t1']
        fx.ready()
        assert fx.request('/').status == 200

        def sql(statement):
            result = subprocess.check_output([*cli, 'probe', '-e', statement], text=True).strip()
            return result

        def finish(run, values):
            if 'request_id' in values:
                finish_build(fx, run, values)
            else:
                assert fx.callback(values, 'report', **publication_fields(fx, values, run)).status == 200
                fx.runs[run].update(status='completed', conclusion='success')

        def drain(outputs):
            finished = False
            rounds = 0
            while not finished and rounds < 30:
                rounds += 1
                try:
                    run, values = fx.dispatches.get(timeout=.5)
                    finish(run, values)
                except queue.Empty:
                    state = fx.status()
                    finished = int(sql('SELECT COUNT(*) FROM outputs')) >= outputs and not state['slots'] and not state['ready'] and all(not w['running'] for w in snapshot(fx)['waves'].values())
            assert finished, fx.status()
            assert eventually(lambda: all(not w['running'] for w in snapshot(fx)['waves'].values()))

        assert fx.webhook('owner/a') == fx.webhook('owner/b') == 200
        drain(2)
        before = snapshot(fx)
        assert not before['rows'].get('artifact_splits') and not before['rows'].get('inventory')
        old_pieces = {int(id): fx.request('/api/waves/' + id).read() for id in before['waves']}
        assert fx.webhook('owner/a', 'v2.0.0') == 200
        run, values = fx.dispatches.get(timeout=12)
        root = int(sql("SELECT event_id FROM attempts ORDER BY id DESC LIMIT 1"))
        assert fx.request('/api/waves/' + str(root)).status == 409
        finish(run, values)
        publisher, publication = fx.dispatches.get(timeout=12)
        assert 'publication_id' in publication
        with sse_clock(fx) as (freeze, wall):
            freeze()
            mid = snapshot(fx)
            expected = committed(cli, mid['keys'])
            assert mid['waves'][str(root)]['running']
            assert len(mid['rows']['artifact_splits']) == 1
            validate(mid, expected)
            assert {tuple(pk) for pk, _ in mid['rows']['items']} == expected['items'].keys()
            current_ids = {row['attempt_id'] for row in expected['items'].values() if row['attempt_id']}
            assert current_ids.issubset({pk[0] for pk, _ in mid['rows']['attempts']})
            for id, body in old_pieces.items():
                assert fx.request('/api/waves/' + str(id)).read() == body
            # The compressed SSE snapshot must be readable before another event or EOF.
            for encoding, bits in [('gzip', 31), ('deflate', 15)]:
                response = fx.request('/events', headers={'Accept-Encoding': encoding})
                assert response.headers['Content-Encoding'] == encoding
                inflater = zlib.decompressobj(bits)
                raw = b''
                while b'\n\n' not in raw:
                    raw += inflater.decompress(response.read1(65536))
                data = json.loads(raw.split(b'\ndata: ', 1)[1].split(b'\n', 1)[0])
                assert data['rows'] == mid['rows']
                response.close()
        finish(publisher, publication)
        drain(4)
        after = snapshot(fx)
        assert any(len(t['parents']) for t in after['tries'] if root in t['waves'])
        piece = decoded(fx.request('/api/waves/' + str(root), headers={'Accept-Encoding': 'gzip'}))
        expected = committed(cli, after['keys'])
        matching = validate(piece, expected)
        # Exact membership for this known wave: a/2.0.0 and b/1.0.0 revision 2,
        # plus the writers that published those two results. No timestamp inference.
        requests = {pk[0] for pk, r in expected['requests'].items()
                    if (expected['releases'][(expected['items'][(r['item_id'],)]['release_id'],)]['version'] == '2.0.0'
                        or r['revision'] == 2)}
        builds = {pk[0] for pk, a in expected['attempts'].items() if a['document_id'] in requests}
        publications = {r['publication_id'] for r in expected['publication_items'].values() if r['attempt_id'] in builds}
        documents = requests | {expected['publications'][(id,)]['document_id'] for id in publications}
        attempts = {pk[0] for pk, a in expected['attempts'].items() if a['document_id'] in documents}
        outputs = {pk[0] for pk, o in expected['outputs'].items() if o['artifact_attempt_id'] in builds}
        exact = {'attempts': {(id,) for id in attempts}, 'documents': {(id,) for id in documents},
                 'requests': {(id,) for id in requests}, 'publications': {(id,) for id in publications},
                 'artifact_splits': {pk for pk, r in expected['artifact_splits'].items() if r['attempt_id'] in builds},
                 'inventory': {pk for pk, r in expected['inventory'].items() if r['output_id'] in outputs}}
        for table, keys in exact.items():
            assert {tuple(pk) for pk, _ in piece['rows'].get(table, [])} == keys, table
        packages = {expected['packages'][(expected['releases'][(expected['items'][(r['item_id'],)]['release_id'],)]['package_id'],)]['name']
                    for _, r in piece['rows']['requests']}
        assert packages == {'a', 'b'}, packages
        # A retry starts a new root attached to the repeated attempt, and old pieces stay fixed.
        assert fx.webhook('owner/a', 'v3.0.0') == 200
        failed_run, failed = fx.dispatches.get(timeout=12)
        owner = dict(attempt=int(failed['attempt']), run_id=failed_run, run_attempt=1)
        assert fx.callback(failed, 'claim', **owner).status == 200
        assert fx.callback(failed, 'report', **owner, status='finished', outcome='failed', reason='compiler failed').status == 200
        fx.runs[failed_run].update(status='completed', conclusion='failure')
        failed_id = int(sql('SELECT MAX(id) FROM attempts'))
        item = next(i for i in fx.status()['items'] if i.get('request') == failed['request_id'])
        assert fx.post('/api/retry', {'item': item['id'], 'request': failed['request_id'], 'attempt': int(failed['attempt'])})[0] == 200
        repeated_run, repeated = fx.dispatches.get(timeout=12)
        retry_id = int(sql("SELECT id FROM wave_events WHERE repeated_attempt_id=" + str(failed_id)))
        retry = snapshot(fx)['waves'][str(retry_id)]
        assert retry['kind'] == 'retry' and retry['started_by'] == 'owner' and retry['repeated_attempt_id'] == failed_id
        assert fx.webhook('owner/a', 'v4.0.0') == 200
        overlap = snapshot(fx)
        assert sum(w['running'] for w in overlap['waves'].values()) >= 2
        finish(repeated_run, repeated)
        drain(6)
        final = snapshot(fx)
        expected = committed(cli, final['keys'])
        for id, wave in final['waves'].items():
            assert not wave['running']
            response = fx.request('/api/waves/' + id, headers={'Accept-Encoding': 'deflate'})
            assert 'immutable' in response.headers['Cache-Control'] and response.headers['ETag']
            tag = response.headers['ETag']
            validate(decoded(response), expected)
            assert fx.request('/api/waves/' + id, headers={'Accept-Encoding': 'deflate', 'If-None-Match': tag}).status == 304
        for id, body in old_pieces.items():
            assert fx.request('/api/waves/' + str(id)).read() == body
        assert decoded(fx.request('/api/waves/' + str(root))) == piece
        assert not final['rows'].get('artifact_splits') and not final['rows'].get('inventory')
        for encoding in ['gzip', 'deflate']:
            assert decoded(fx.request('/api/v1/status.json', browser=False, headers={'Accept-Encoding': encoding}))['discovery_ready']
        print(f'Wave across two repositories, subwaves, retry and overlap; {matching} settled-piece rows match MariaDB; REST and flushed SSE gzip/deflate verified')

        # Reconstruct schema 26 in this disposable database, keeping the populated history.
        epoch = sql('SELECT epoch FROM control')
        fx.process.terminate()
        fx.process.wait(timeout=10)
        sql("ALTER TABLE releases DROP INDEX package_id, ADD UNIQUE INDEX package_id(package_id,version), DROP COLUMN check_number; "
            "ALTER TABLE restores MODIFY status ENUM('waiting','active','restored','failed') NOT NULL; DROP TABLE wave_changes; "
            "ALTER TABLE repositories DROP COLUMN propagation_paused; DROP TABLE disabled_rebuilds; ALTER TABLE wave_events MODIFY kind "
            "ENUM('admission','catalog or registration change','publication repair','retry','restore') NOT NULL; "
            "UPDATE control SET version=26")
        fx.restart()
        assert eventually(lambda: fx.status()['discovery_ready'])
        assert sql('SELECT epoch FROM control WHERE version=30') == epoch
        columns = [line.split()[0] for line in sql('SHOW COLUMNS FROM wave_changes').splitlines()]
        assert columns == ['event_id', 'sequence', 'changed_at', 'changed_by', 'dispatch', 'next_attempt']
        assert fx.request('/').status == 200
        assert sql('SELECT SUM(propagation_paused) FROM repositories') == '0'
        gate = '/api/downstream-rebuilds'
        setting = dict(provider='owner/a', enabled=False)
        assert fx.post(gate, dict(setting, provider='owner/unknown'))[0] == 400
        assert fx.post(gate, dict(setting, enabled='false'))[0] == 400
        action = '/api/automatic-rebuild'
        pair = dict(repo='owner/b', provider='owner/a', enabled=False)
        assert fx.post(action, dict(pair, enabled='false'))[0] == 400
        assert fx.post(action, dict(pair, repo='owner/a', provider='owner/b'))[0] == 400
        assert not snapshot(fx)['rows'].get('disabled_rebuilds')
        for _ in range(2):
            assert fx.post(action, pair)[0] == 200
            assert fx.post(gate, setting)[0] == 200
        fx.restart(hard=True)
        assert eventually(lambda: fx.status()['discovery_ready'])
        assert fx.request('/').status == 200
        restored = snapshot(fx)
        assert restored['keys']['rebuild_setting_changes'] == ['id']
        consumer, provider = restored['dependencies'][0]
        audit = restored['rows']['rebuild_setting_changes']
        assert len(audit) == 2
        for index, (pk, row) in enumerate(audit):
            assert pk == [index+1]
            assert row == dict(provider_id=provider,consumer_id=None if index else consumer,enabled=False,
                               changed_by='owner',changed_at=row['changed_at'],event_id=None)
            assert type(row['changed_at']) is int
        assert restored['rows']['disabled_rebuilds'] == [[restored['dependencies'][0], {}]]
        assert sql("SELECT name FROM repositories WHERE propagation_paused") == 'owner/a'
        count = int(sql('SELECT COUNT(*) FROM outputs'))
        assert fx.webhook('owner/a', 'v5.0.0') == 200
        drain(count + 1)
        assert int(sql('SELECT COUNT(*) FROM outputs')) == count + 1
        settled = snapshot(fx)['waves']
        for _ in range(2):
            assert fx.post(action, dict(pair, enabled=True))[0] == 200
        assert snapshot(fx)['waves'] == settled
        assert fx.dispatches.empty()
        for _ in range(2):
            assert fx.post(gate, dict(setting, enabled=True))[0] == 200
        run, build = fx.dispatches.get(timeout=12)
        request = fx.plan(build)
        assert request['package'] == 'b' and request['closure'][0]['version'] == '5.0.0'
        finish(run, build)
        drain(count + 2)
        refreshed = snapshot(fx)
        assert not refreshed['rows'].get('disabled_rebuilds')
        assert settled.items() <= refreshed['waves'].items()
        event, = refreshed['waves'].keys() - settled.keys()
        assert refreshed['waves'][event]['kind'] == 'automatic rebuild enabled'
        assert refreshed['waves'][event]['started_by'] == 'owner'
        audit = refreshed['rows']['rebuild_setting_changes']
        assert len(audit) == 4
        assert [(a['consumer_id'],a['enabled'],a['event_id']) for _,a in audit[2:]] == [(consumer,True,None),(None,True,int(event))]
        assert int(sql('SELECT COUNT(*) FROM outputs')) == count + 2


        # Both propagation controls are enabled. Two fixes check the same version
        # while its original release, published outputs and old tries retain their identities.
        check_tag = 'check/v5.0.0'
        checks = []
        for number, commit in enumerate(['c' * 40, 'd' * 40], 1):
            fx.tags['owner/a'][check_tag] = commit
            payload = dict(ref='refs/tags/' + check_tag, created=number == 1, deleted=False,
                           after=commit, repository=dict(full_name='owner/a'))
            assert fx.push(payload, 'check-' + str(number)) == 200
            run, values = fx.dispatches.get(timeout=12)
            plan = fx.plan(values)
            assert (plan['package'], plan['version'], plan['commit']) == ('a', '5.0.0', commit)
            checks.append((run, values, plan['revision']))
        assert checks[1][2] > checks[0][2]
        for run, values, _ in reversed(checks):
            finish(run, values)
        drain(count + 4)
        assert sql("SELECT COUNT(*) FROM outputs") == str(count + 4)
        assert sql("SELECT check_number,source_commit FROM releases WHERE version='5.0.0' ORDER BY check_number").splitlines() == [
            str(i) + '\t' + c * 40 for i, c in enumerate('bcd')]
        assert fx.post('/api/reconcile', {})[0] == 200
        fx.restart(hard=True)
        assert eventually(lambda: fx.status()['discovery_ready'])
        assert fx.request('/').status == 200
        rows = [i for i in fx.status()['items'] if i['version'] == '5.0.0']
        assert sorted((i['id'], i['state']) for i in rows) == [
            ('a/5.0.0+check.1/t1', 'published'), ('a/5.0.0+check.2/t1', 'published'), ('a/5.0.0/t1', 'published')]
        assert sql('SELECT COUNT(*) FROM outputs') == str(count + 4)
        assert fx.dispatches.empty()

        assert fx.post('/api/rebuild', {'item': 'b/1.0.0/t1'})[0] == 200
        run, values = fx.dispatches.get(timeout=12)
        bound, = fx.plan(values)['closure']
        assert (bound['version'], bound['commit'], bound['revision']) == ('5.0.0', 'd' * 40, checks[1][2])
        finish(run, values)
        drain(count + 5)


if __name__ == '__main__':
    check(sys.argv[1])
    from restore_wave_upgrade import check as check_restore_upgrade
    check_restore_upgrade(sys.argv[1])
