"""Public Wave actions with one build already on GitHub and an independent active repository."""
from itertools import product
import os
import subprocess
from pathlib import Path
import sys
from unittest.mock import patch

source = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(source / 'tests'), str(source / 'tests/dashboard')]
from database import database, eventually
from fixture import fixture
from scheduler_http import finish_build, publication_fields, sse_clock
from waves_history import snapshot


def session(build):
    options = {'github_slots': '1', 'batch-delay': '0', 'run-poll': '900'}
    with database() as (_, _, environment, _), patch.dict(os.environ, environment), fixture(
        build, small=True, virtual_clock=True, coreci_options=options
    ) as fx:
        fx.registry['repositories'] = ['owner/a', 'owner/b']
        fx.sources['owner/b'].update(depends_on=[], targets=['t1'])
        fx.ready()
        assert fx.request('/').status == 200

        def control(wave, state):
            return fx.post('/api/wave-dispatch', {'wave': wave, 'dispatch': state})[0]

        def expect_request(repo):
            run, fields = fx.dispatches.get(timeout=15)
            assert 'request_id' in fields and fx.plan(fields)['repository'] == repo
            return run, fields

        def complete_publication(repo):
            writer, fields = fx.dispatches.get(timeout=15)
            assert 'publication_id' in fields
            assert {item['repository'] for item in fx.plan(fields)['items']} == {repo}
            assert fx.callback(fields, 'report', **publication_fields(fx, fields, writer)).status == 200
            fx.runs[writer].update(status='completed', conclusion='success')

        fx.ambiguous_build = True
        assert fx.webhook('owner/a') == 200
        build_a = expect_request('owner/a')
        initial = next(w for w in snapshot(fx)['waves'].values() if w['kind'] == 'admission')
        assert {'dispatch', 'changed_by', 'changed_at', 'sequence', 'held'}.isdisjoint(initial)
        wave = initial['id']
        assert fx.post('/api/wave-dispatch', {'wave': wave, 'state': 'paused'})[0] == 400
        result = control(wave, 'paused')
        assert result == 200, ('Pause Wave', wave, result)
        assert control(wave, 'paused') == 200
        assert fx.webhook('owner/b') == 200
        finish_build(fx, *build_a)
        finish_build(fx, *expect_request('owner/b'))
        complete_publication('owner/b')
        assert eventually(lambda: not fx.status()['slots'])
        assert fx.dispatches.empty()

        fx.restart()
        assert eventually(lambda: fx.status()['discovery_ready'])
        assert fx.request('/').status == 200
        restored = snapshot(fx)
        assert restored['waves'][str(wave)]['dispatch'] == 'paused'
        ((key, change),) = restored['rows']['wave_changes']
        summary = restored['waves'][str(wave)]
        assert key == [wave, 1] and restored['keys']['wave_changes'] == ['event_id', 'sequence']
        assert set(change) == {'dispatch', 'changed_by', 'changed_at', 'next_attempt'}
        assert change['changed_by'] and change['changed_at'] > 0
        assert summary['sequence'] == 1 and all(summary[k] == change[k] for k in ('dispatch', 'changed_at', 'changed_by'))
        assert control(wave, 'active') == 200
        assert control(wave, 'active') == 200
        run, fields = fx.dispatches.get(timeout=15)
        if 'request_id' in fields:
            assert fx.plan(fields)['repository'] == 'owner/a'
            active_build = run, fields
        else:
            assert {item['repository'] for item in fx.plan(fields)['items']} == {'owner/a'}
            assert fx.callback(fields, 'report', **publication_fields(fx, fields, run)).status == 200
            fx.runs[run].update(status='completed', conclusion='success')
            active_build = expect_request('owner/a')
        assert control(wave, 'canceled') == 200
        assert control(wave, 'canceled') == 200
        assert control(wave, 'active') in (400, 409)
        latest = snapshot(fx)
        summary = latest['waves'][str(wave)]
        changes = dict((pk[1], fields) for pk, fields in latest['rows']['wave_changes'] if pk[0] == wave)
        assert summary['sequence'] == max(changes) == 3 and summary['dispatch'] == 'canceled'
        assert all(summary[k] == changes[3][k] for k in ('dispatch', 'changed_at', 'changed_by'))
        run, fields = active_build
        owner = dict(attempt=int(fields['attempt']), run_id=run, run_attempt=1)
        assert fx.callback(fields, 'claim', **owner).status == 200
        assert fx.callback(fields, 'report', **owner, status='finished', outcome='failed', reason='fixture error').status == 200
        fx.runs[run].update(status='completed', conclusion='failure')
        failed, = (i for i in fx.status()['items'] if i.get('run') == run)
        assert failed['state'] == 'failed' and not failed['attention'] and not failed['acknowledged']
        assert eventually(lambda: not fx.status()['slots'])
        assert fx.dispatches.empty()
        assert not fx.cancellations

        assert eventually(lambda: fx.request('/api/waves/' + str(wave)).status == 200)
        prior = fx.request('/api/waves/' + str(wave)).read()
        assert fx.webhook('owner/b', 'v2.0.0') == 200
        finish_build(fx, *expect_request('owner/b'))
        complete_publication('owner/b')
        assert fx.request('/api/waves/' + str(wave)).read() == prior


def shared(build):
    options = {'github_slots': '4', 'batch-delay': '20', 'run-poll': '900'}
    with database() as (_, cli, environment, _), patch.dict(os.environ, environment), fixture(
        build, small=True, virtual_clock='wall', coreci_options=options
    ) as fx:
        fx.registry['repositories'] = ['owner/a', 'owner/b', 'owner/c']
        for name in 'abc':
            fx.sources['owner/'+name].update(targets=['t1'], depends_on=['a', 'b'] if name == 'c' else [])
        fx.ready()
        assert fx.request('/').status == 200

        def sql(statement):
            return subprocess.check_output([*cli, '-NB', 'probe', '-e', statement], text=True).strip()

        def builds(expected):
            packages = []
            for name in expected:
                run, fields = fx.dispatches.get(timeout=12)
                packages.append(fx.plan(fields)['package'])
                finish_build(fx, run, fields)
            assert sorted(packages) == sorted(expected), packages

        def writer(expected):
            fx.advance(25)
            run, fields = fx.dispatches.get(timeout=12)
            assert sorted(i['package'] for i in fx.plan(fields)['items']) == sorted(expected)
            return run, fields

        def publish(run, fields):
            assert fx.callback(fields, 'report', **publication_fields(fx, fields, run)).status == 200
            fx.runs[run].update(status='completed', conclusion='success')

        def change(wave, status):
            response = fx.post('/api/wave-dispatch', {'wave': int(wave), 'dispatch': status})
            assert response[0] == 200, (wave, status, response)

        for name in 'abc':
            assert fx.webhook('owner/'+name) == 200
        builds('ab')
        publish(*writer('ab'))
        builds('c')
        publish(*writer('c'))
        choices = ('active', 'paused', 'canceled')
        for number, pair in enumerate(product(choices, repeat=2), 1):
            version = '2.0.'+str(number)
            for name in 'ab':
                assert fx.webhook('owner/'+name, 'v'+version) == 200
            builds('ab')
            publisher = writer('ab')
            owners = sql("SELECT w.id FROM wave_events w JOIN releases r ON w.release_id=r.id "
                         "JOIN packages p ON p.id=r.package_id WHERE r.version='"+version+"' ORDER BY p.name").splitlines()
            assert len(owners) == 2
            for owner, policy in zip(owners, pair):
                if policy != 'active':
                    change(owner, policy)
            before = int(sql("SELECT COUNT(*) FROM requests q JOIN items i ON i.id=q.item_id "
                             "JOIN releases r ON i.release_id=r.id JOIN packages p ON r.package_id=p.id WHERE p.name='c'"))
            publish(*publisher)
            if 'active' not in pair:
                assert eventually(lambda: not fx.status()['slots'])
                assert fx.dispatches.empty(), pair
                if 'paused' in pair:
                    change(owners[pair.index('paused')], 'active')
            expected = pair != ('canceled', 'canceled')
            if expected:
                builds('c')
                publish(*writer('c'))
            after = int(sql("SELECT COUNT(*) FROM requests q JOIN items i ON i.id=q.item_id "
                            "JOIN releases r ON i.release_id=r.id JOIN packages p ON r.package_id=p.id WHERE p.name='c'"))
            assert after == before + expected, (pair, before, after)
            assert eventually(lambda: not fx.status()['slots'])
            assert not fx.cancellations
            print('Shared consumer', *pair, 'new builds', after-before, flush=True)

        assert fx.webhook('owner/a', 'check/v2.0.9') == 200
        run, request = fx.dispatches.get(timeout=12)
        root = max(w['id'] for w in snapshot(fx)['waves'].values() if w['kind'] == 'admission')
        change(root, 'paused')
        finish_build(fx, run, request)
        assert eventually(lambda: not fx.status()['slots'])
        assert next(i for i in fx.status()['items'] if i['id']=='a/2.0.9+check.1/t1')['state']=='passed'
        assert eventually(lambda: not snapshot(fx)['waves'][str(root)]['running'])
        assert fx.dispatches.empty() and not fx.cancellations


def pending_delivery(build):
    for response, policy in product((403, 503), ('paused', 'canceled')):
        with database() as (_, cli, environment, _), patch.dict(os.environ, environment), fixture(
            build, small=True, virtual_clock=True, coreci_options={'batch-delay': '0'}
        ) as fx:
            fx.registry['repositories'] = ['owner/a']
            fx.sources['owner/a']['targets'] = ['t1']
            fx.ready()
            assert fx.request('/').status == 200
            with sse_clock(fx) as (freeze, wall):
                freeze()
                fx.dispatch_status = response
                assert fx.webhook('owner/a') == 200
                def pending():
                    return subprocess.check_output([*cli, '-NB', 'probe', '-e',
                        "SELECT event_id FROM attempts WHERE dispatch_state='pending' AND dispatch_failures=1"], text=True).strip()
                root = int(eventually(pending))
                assert fx.post('/api/wave-dispatch', {'wave': root, 'dispatch': policy})[0] == 200
                freeze(wall + 5_000_000_000)
                assert len(fx.dispatch_posts) == 1
                request = fx.dispatch_posts[0][0]
                fx.dispatch_status = 200
                if response == 403:
                    assert eventually(lambda: not fx.status()['slots'])
                else:
                    assert len(fx.status()['slots']) == 1
                    # A lost response can be followed by the original job's authenticated claim.
                    run = fx.create_run(request['title'])
                    finish_build(fx, run, request)
                if policy == 'paused':
                    assert fx.post('/api/wave-dispatch', {'wave': root, 'dispatch': 'active'})[0] == 200
                    if response == 403:
                        run, resumed = fx.dispatches.get(timeout=12)
                        assert resumed['request_id'] == request['request_id']
                        finish_build(fx, run, resumed)
                    run, writer = fx.dispatches.get(timeout=12)
                    assert fx.callback(writer, 'report', **publication_fields(fx, writer, run)).status == 200
                assert eventually(lambda: not fx.status()['slots'])
                assert not fx.cancellations and fx.dispatches.empty()


def browser(build):
    import base64
    import hashlib
    from cryptography import x509
    from cryptography.hazmat.primitives import serialization
    with database() as (_, _, environment, _), patch.dict(os.environ, environment), fixture(build, small=True) as fx:
        fx.registry['repositories'] = ['owner/a']
        fx.ready()
        assert fx.request('/').status == 200 and fx.webhook('owner/a') == 200
        run, workflow = fx.dispatches.get(timeout=12)
        root = next(w['id'] for w in snapshot(fx)['waves'].values() if w['kind'] == 'admission')
        key = x509.load_pem_x509_certificate(fx.cert.read_bytes()).public_key()
        spki = key.public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
        subprocess.run(['node', source/'tests/dashboard/browser.mjs', fx.app, fx.work/'chrome', fx.work, 'a/1.0.0/t1',
                        '0', str(root), base64.b64encode(hashlib.sha256(spki).digest()).decode(), 'wave-controls'], check=True)
        assert not fx.cancellations


if __name__ == '__main__':
    build = Path(sys.argv[1])
    if '--browser' in sys.argv:
        browser(build)
    else:
        session(build)
        shared(build)
        pending_delivery(build)
