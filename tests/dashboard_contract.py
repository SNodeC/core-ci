"""API assertions against a local SNode.C daemon with disposable MariaDB and executor."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import json
import os
from pathlib import Path
import subprocess
import sys
import time
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent / 'dashboard'))
from database import database, eventually
from fixture import fixture
from scheduler_http import finish_build, publication_fields, sse_clock
from waves_history import snapshot


@contextmanager
def local(build, names='a', clock='wall', dependencies=False, configure=None, **settings):
    options = {'run-poll': '900', 'batch-delay': '0', 'github_slots': '5', **settings}
    with database() as (proxy, cli, env, _), patch.dict(os.environ, env), fixture(
            build, small=True, virtual_clock=clock, coreci_options=options) as fx:
        fx.registry['repositories'] = ['owner/' + name for name in names]
        for repo in fx.registry['repositories']:
            fx.sources[repo].update(targets=['t1'])
            if not dependencies:
                fx.sources[repo]['depends_on'] = []
        fx.db_proxy = proxy
        fx.sql = lambda stmt: subprocess.check_output([*cli, 'probe', '-e', stmt], text=True).strip()
        fx.token_lifetime = 86400
        if configure:
            configure(fx)
        fx.ready()
        assert fx.request('/').status == 200
        destination = os.getenv('CORECI_OPERATOR_EXAMPLES')
        if destination:
            exchanges = []
            post = fx.post
            def record(path, body):
                status, result = post(path, body)
                exchanges.append(dict(method='POST',path=path,body=body,status=status,response=result))
                return status, result
            fx.post = record
        yield fx
        if destination:
            data = dict(commands=exchanges, after=snapshot(fx))
            Path(destination).write_text(json.dumps(data, indent=2, sort_keys=True)+'\n')


def routing(build):
    from checks import Stream
    roots = {'github-web-base': 'https://github.example.org:8443/hosted///',
             'package-browse-root': 'https://museum.invalid/another/tree/stream/root///'}
    def inline(fx):
        fx.catalog['targets'][0].update(distribution_label='Test Linux', distribution_browse_path='ignored/value')

    with local(build, configure=inline, **roots) as fx:
        live = Stream(fx)
        _, event, opened = live.next()
        assert event == 'snapshot'
        cursor = live.ids.get(timeout=4)
        environments = {t['name']: t['environment'] for _, t in opened['rows']['targets']}
        assert environments['t1']['distribution_label'] == 'Test Linux'
        assert all('distribution_browse_path' not in env for env in environments.values())
        assert opened['github_web_base'] == 'https://github.example.org:8443/hosted'
        assert opened['package_browse_root'] == roots['package-browse-root'].rstrip('/')
        invalid = fx.work / 'invalid-web.conf'
        for key, configured in roots.items():
            for base in ('http://web.invalid', 'https://127.0.0.1', 'https://0x7f.0x1', 'https://127.0.0.0x1',
                         'https://login@web.invalid', 'https://web.invalid:65536', 'https://web.invalid:0',
                         'https://web.invalid/a/..', 'https://web.invalid/./b', 'https://web.invalid/a//b',
                         'https://web.invalid/%2e', 'https://web.invalid/?q', 'https://web.invalid/#x'):
                invalid.write_text(fx.config_path.read_text().replace(configured, base))
                rejected = subprocess.run([*fx.command[:2], str(invalid), *fx.command[3:]], env=fx.env,
                                          capture_output=True, timeout=10)
                assert rejected.returncode and ('invalid option: '+key).encode() in rejected.stdout + rejected.stderr, base

        changes = []
        for directory in ('new/alpha', 'next/repo', None):
            if directory:
                fx.catalog['distribution_browse_paths'] = {'test': directory}
            else:
                del fx.catalog['distribution_browse_paths']
            assert fx.post('/api/reconcile', {})[0] == 200
            _, event, delta = live.next()
            assert event == 'patch' and delta['version'] == opened['version'] + len(changes) + 1
            assert 'package_browse_root' not in delta and set(delta['rows']) == {'targets'}, delta.keys()
            fresh = snapshot(fx)
            assert fresh['version'] == delta['version'] and fresh['waves'] == opened['waves']
            assert len(delta['rows']['targets']) == len(fresh['rows']['targets']) == 2
            for (pk, columns), (key, target) in zip(delta['rows']['targets'], fresh['rows']['targets']):
                assert pk == key and columns == {'environment': target['environment']}
                assert target['environment'].get('distribution_browse_path') == directory
                if not directory:
                    assert 'distribution_browse_path' not in target['environment']
            changes.append(delta)

        live.close()
        resumed = Stream(fx, {'Last-Event-ID': cursor})
        assert [resumed.next()[1:] for change in changes] == [('patch', change) for change in changes]
        assert resumed.next()[1:] == ('caught-up', fresh['run']+':'+str(fresh['version']))
        resumed.close()
        assert fresh['rows'] == opened['rows'] and fx.dispatches.empty()

        stale = {'Content-Type':'application/json','Origin':fx.app,'X-CoreCI-Dashboard':'4'}
        assert fx.request('/api/dispatch-paused', b'{"paused":true}', stale).status == 409
        assert not fx.status()['paused']
        for tag in ('v1.0.0', 'check/v1.0.0'):
            assert fx.webhook('owner/a', tag) == 200
            run, task = fx.dispatches.get(timeout=12)
            assert fx.callback(task,"claim",attempt=1,run_id=run,run_attempt=1).status == 200
        for prefix in ('/api/v1/items/', '/api/dashboard/items/'):
            check = 'a%2F1.0.0%2Bcheck.1%2Ft1'
            expected = json.load(fx.request(prefix + check))
            stable = json.load(fx.request(prefix + 'a%2F1.0.0%2Ft1'))
            assert expected['attempts'][0]['revision'] != stable['attempts'][0]['revision']
            assert ('actions' in expected) == ('dashboard' in prefix)
            for spelling in (check.lower(), check.replace('%2B', '+')):
                observed = json.load(fx.request(prefix + spelling))
                assert observed == expected, (prefix, spelling, observed, expected)
            for spelling, code in [('a%2f1.0.0%2Ft1%', 400), ('bad%gg', 400), ('%C3%A9', 404),
                                   (check.replace('%', '%25'), 404), ('a/1.0.0/t1', 404)]:
                assert fx.request(prefix + spelling).status == code, (prefix, spelling)
            assert fx.request(prefix + check, b'{}', {'Origin':fx.app}).status == 405
        assert json.load(fx.request('/api/dashboard/repository/absent'))['items'] == []
        assert fx.request('/api/dashboard/items/' + check, browser=False).status in (401, 403)
        import urllib.request
        import urllib.error
        for path in ('/api/dashboard/items/'+check, '/api/v1/items/'+check, '/api/builds/1', '/api/dispatch-changes', '/events'):
            try:
                response = fx.browser.open(urllib.request.Request(fx.app+path,method='HEAD'),timeout=5)
            except urllib.error.HTTPError as error:
                response = error
            assert response.status == 405, (path, response.status)
        for path in ('/api/builds/1','/api/tries/1','/api/publications/1','/api/waves/1'):
            denied = fx.request(path, headers={'Authorization':'Bearer invalid'}, browser=False)
            assert denied.status == 401 and b'refusals' not in denied.read()
        assert fx.request('/api/reconcile', b'[]', {'Origin':fx.app, 'Content-Type':'application/json'}).status == 400


def controls(build):
    with local(build) as fx:
        assert fx.webhook('owner/a') == 200
        run, task = fx.dispatches.get(timeout=12)
        initial = next(w for w in snapshot(fx)['waves'].values() if w['kind']=='admission')
        assert {'dispatch','sequence','held','changed_at','changed_by'}.isdisjoint(initial)
        wave = initial['id']
        def command(state, seq, code, actual, version):
            status, data = fx.post('/api/wave-dispatch', dict(wave=wave, dispatch=state, expected_sequence=seq))
            assert status == (409 if code else 200) and data.get('code') == code, data
            assert data['dispatch'] == actual and data['sequence'] == version and data['message']
        for bad in [None, 1.5, True, -1, '1', 2**65]:
            assert fx.post('/api/wave-dispatch', dict(wave=wave, dispatch='active',expected_sequence=bad))[0] == 400
        assert fx.post('/api/wave-dispatch',dict(wave=wave+999, dispatch='active'))[0] == 404
        command('active', 0, None, 'active', 0)
        command('paused', 0, None, 'paused', 1)
        command('paused', 0, None, 'paused', 1)
        command('active', 0, 'stale_sequence', 'paused', 1)
        command('canceled', 1, None, 'canceled', 2)
        command('active', 0, 'wave_closed', 'canceled', 2)
        assert snapshot(fx)['waves'][str(wave)]['running']
        who = dict(attempt=1, run_id=run, run_attempt=1)
        assert fx.callback(task,'claim',**who).status == 200
        assert fx.callback(task,'report',**who,status='finished',outcome='failed',reason='failure').status == 200
        fx.runs[run].update(status='completed', conclusion='failure')
        item = eventually(lambda: next((i for i in fx.status()['items'] if i.get('state_change')),None))
        assert not item['attention']
        selection = dict(item=item['id'], state_change=item['state_change'])
        code, denial = fx.post('/api/acknowledge', selection)
        assert code == 400 and denial['code'] == 'not_actionable'
        assert fx.post('/api/acknowledge', dict(items=[selection]))[1]['skipped'] == [selection]
        assert fx.sql('SELECT COUNT(*) FROM state_acknowledgements') == '0'
        assert eventually(lambda: fx.request('/api/waves/'+str(wave)).status==200)
        command('canceled', 0, None, 'canceled', 2)
        assert fx.sql('SELECT COUNT(*) FROM wave_changes') == '2'
        assert not fx.cancellations


def restart(fx):
    fx.restart(hard=True)
    assert eventually(lambda: fx.status()['discovery_ready'])
    assert fx.request('/').status == 200


def repeat(fx, verb, target, detail, attempt):
    path = '/api/' + verb
    events = lambda: fx.sql("SELECT id FROM wave_events WHERE kind='retry' ORDER BY id").split()
    before = len(events())
    allocation = 'SELECT COUNT(*) FROM requests; SELECT id,next_revision FROM items ORDER BY id'
    initial = fx.sql(allocation)
    assert verb in json.load(fx.request(detail))['actions']
    assert fx.post(path, dict(target, expected_canceled_event_id=0))[0] == 400
    assert fx.post(path, dict(target, expected_canceled_event_id=999))[0] == 409
    status, reply = fx.post(path, target)
    assert status == 200, reply
    if 'publication' in target:
        assert reply['plan_disposition'] == 'retry'
    assert fx.post(path, target)[0] == 400
    marker = fx.sql(f"SELECT * FROM attempt_actions WHERE action='retry' AND attempt_id={attempt}")
    assert marker and len(events()) == before+1
    pieces = {}
    condition = {}
    for round in range(2):
        wave = int(events()[-1])
        assert fx.post('/api/wave-dispatch', dict(wave=wave, dispatch='canceled'))[0] == 200
        piece = '/api/waves/' + str(wave) + '?representation=2'
        assert eventually(lambda: fx.request(piece).status == 200)
        pieces[piece] = fx.request(piece).read()
        rows = json.loads(pieces[piece])['rows']
        assert bool(rows.get('attempt_actions')) == (round == 0)
        if round == 1:
            restart(fx)
        observed = json.load(fx.request(detail))
        assert observed.get('expected_canceled_event_id') == wave, (observed['actions'], observed['refusals'], wave)
        if 'item' in target:
            for body in [dict(item=target['item']), dict(item=target['item'], expected_canceled_event_id=wave)]:
                assert fx.post(path, body)[1]['code'] == 'canceled_intent_changed'
        if 'item' in target:
            wrong = '/api/retry' if verb == 'rebuild' else '/api/rebuild'
            assert fx.post(wrong, dict(target, expected_canceled_event_id=wave))[1]['code'] == 'canceled_intent_changed'
        else:
            assert fx.sql('SELECT status FROM publications') == 'failed'
            assert fx.sql('SELECT disposition FROM items') == 'publication failed'
            assert fx.sql('SELECT COUNT(*) FROM retention_marks') == '0'
            assert fx.post('/api/dispatch-paused',dict(paused=False))[0] == 200
            fx.advance(3)
            assert not fx.status()['slots'] and fx.sql('SELECT COUNT(*) FROM publications') == '1'
            assert fx.post('/api/dispatch-paused',dict(paused=True))[0] == 200
        old = dict(target, **condition)
        assert fx.post(path, old)[1]['code'] == 'canceled_intent_changed'
        assert len(events()) == before+1+round
        condition = dict(expected_canceled_event_id=wave)
        deliberate = dict(target, **condition)
        with ThreadPoolExecutor(2) as pool:
            outcomes = list(pool.map(lambda body: fx.post(path, body), [old if round else deliberate, deliberate]))
        assert sorted(code for code,_ in outcomes) == [200,409], outcomes
        assert next(data for code,data in outcomes if code==409)['code'] == 'canceled_intent_changed'
        if round:
            assert outcomes[1][0] == 200
        assert len(events()) == before+2+round
        assert fx.sql(allocation) == initial
        assert all(fx.request(url).read() == data for url,data in pieces.items())
        assert fx.sql(f"SELECT * FROM attempt_actions WHERE action='retry' AND attempt_id={attempt}") == marker
        assert fx.sql(f"SELECT COUNT(*) FROM wave_events WHERE repeated_attempt_id={attempt} AND requested_action='{verb}'") == str(round+2)


def recovery(build, failure=None):
    with local(build) as fx:
        assert fx.webhook('owner/a') == 200
        run, first = fx.dispatches.get(timeout=12)
        if failure == 'build':
            facts = dict(attempt=1,run_id=run,run_attempt=1)
            assert fx.callback(first,'claim',**facts).status == 200
            assert fx.post('/api/dispatch-paused',dict(paused=True))[0] == 200
            assert fx.callback(first,'report',**facts,status='finished',outcome='failed',reason='failed').status == 200
            fx.runs[run].update(status='completed',conclusion='failure')
        else:
            finish_build(fx,run,first)
            run, pub = fx.dispatches.get(timeout=12)
            report = publication_fields(fx, pub, run)
            assert fx.post('/api/dispatch-paused',dict(paused=True))[0] == 200
            if failure:
                result = json.loads(report['result'])
                result['items'][0].update(outcome='failed',inventory=[],failure=failure,reason='Test rejection')
                report.update(result=json.dumps(result))
            assert fx.callback(pub,'report',**report).status == 200
            fx.runs[run].update(status='completed',conclusion='success')
        item = fx.status()['items'][0]
        attempt = int(fx.sql("SELECT attempt_id FROM items"))
        target = dict(item=item['id'], request=first['request_id'],attempt=1)
        if failure:
            ack = dict(item=item['id'], state_change=item['state_change'])
            assert fx.post('/api/acknowledge',ack)[0] == 200
            evidence = fx.sql("SELECT * FROM state_acknowledgements")
            assert fx.post('/api/acknowledge',ack)[0] == 200
            assert fx.post('/api/acknowledge',dict(items=[ack]))[1]['acknowledged'] == 1
            assert evidence and evidence == fx.sql("SELECT * FROM state_acknowledgements")
        if failure not in (None, 'build'):
            assert fx.sql("SELECT reason_code FROM item_state_changes ORDER BY id DESC LIMIT 1") == failure
            assert fx.post('/api/rebuild',dict(item=item['id']))[0] == 400
            assert fx.post('/api/retry',target)[1]['code'] == 'not_retryable'
        repeat(fx, 'retry' if failure=='build' else 'rebuild', target, '/api/builds/1', attempt)
        assert fx.sql('SELECT COUNT(*) FROM requests') == '1'
        assert not fx.status()['slots']
        assert fx.post('/api/dispatch-paused',dict(paused=False))[0] == 200
        run, second = fx.dispatches.get(timeout=12)
        assert (first['request_id']==second['request_id']) == (failure=='build')
        assert int(second['attempt']) == (2 if failure=='build' else 1)
        assert fx.sql('SELECT revision FROM requests ORDER BY document_id').split() == (['1'] if failure=='build' else ['1','2'])
        assert fx.post('/api/rebuild',target)[1]['code'] == 'stale_attempt'
        restart(fx)
        assert fx.sql('SELECT COUNT(*) FROM requests') == ('1' if failure=='build' else '2')
        if failure not in (None, 'build'):
            assert fx.sql("SELECT failure FROM publication_items") == failure


def invalid(build):
    recovery(build,'artifact-invalid')


def conflict(build):
    recovery(build,'immutable-conflict')


def retry(build):
    recovery(build,'build')


def writer(build):
    with local(build,clock=True) as fx:
        assert fx.webhook('owner/a') == 200
        finish_build(fx,*fx.dispatches.get(timeout=12))
        for number in range(1,5):
            run, pub = fx.dispatches.get(timeout=15)
            assert int(pub['attempt']) == number and len(fx.plan(pub)['items']) == 1
            owner = dict(attempt=number,run_id=run,run_attempt=1)
            assert fx.callback(pub,'claim',**owner).status == 200
            assert fx.callback(pub,'report',**owner,status='finished',outcome='failed',
                               failure='writer-failure',reason='sample').status == 200
            fx.runs[run].update(status='completed',conclusion='failure')
            fx.advance(60*number+3)
            fx.status()
        assert eventually(lambda: fx.sql("SELECT status FROM publications")=='failed')
        target = dict(publication=pub['publication_id'])
        assert fx.request('/').status == 200
        assert fx.post('/api/dispatch-paused',dict(paused=True))[0] == 200
        aid = int(fx.sql("SELECT MAX(id) FROM attempts"))
        repeat(fx,'retry',target,'/api/publications/1',aid)
        assert fx.sql("SELECT disposition FROM items") == 'publication failed'
        assert fx.sql("SELECT status FROM publications") == 'retry'
        assert fx.sql("SELECT COUNT(*) FROM publications") == '1'
        assert fx.post('/api/dispatch-paused',dict(paused=False))[0] == 200
        run, retry = fx.dispatches.get(timeout=12)
        assert retry['publication_id'] == pub['publication_id'] and int(retry['attempt']) == 5
        assert fx.callback(retry,'report',**publication_fields(fx,retry,run)).status == 200
        assert fx.sql("SELECT state FROM items") == 'published'
        old = int(fx.sql("SELECT MAX(id) FROM wave_events WHERE kind='retry'"))
        status, reply = fx.post('/api/retry', dict(target, expected_canceled_event_id=old))
        assert status == 409 and reply['code'] == 'canceled_intent_changed'


def provenance(build):
    with local(build, **{'dashboard-users':'owner,second'}) as fx:
        fx.usernames['second'] = 'Second'
        assert fx.webhook('owner/a') == 200
        finish_build(fx,*fx.dispatches.get(timeout=12))
        run, pub = fx.dispatches.get(timeout=12)
        assert fx.callback(pub,'report',**publication_fields(fx,pub,run)).status == 200
        fx.runs[run].update(status='completed',conclusion='success')
        assert json.load(fx.request('/api/publications/1'))['restore']['allowed']
        target = dict(target=pub['publication_id'])
        for number in range(1,4):
            if number==2:
                fx.jar.clear()
                fx.subject = 'second'
                assert fx.request('/').status == 200
                assert fx.post('/api/dispatch-paused',dict(paused=False))[0] == 200
            assert fx.post('/api/restore',target)[0] == 200
            run, restore = fx.dispatches.get(timeout=12)
            who = dict(attempt=1,run_id=run,run_attempt=1)
            assert fx.callback(restore,'claim',**who).status == 200
            assert fx.callback(restore,'report',**who,status='finished',outcome='restored',**fx.plan(restore)).status == 200
            fx.runs[run].update(status='completed',conclusion='success')
        restart(fx)
        changes = json.load(fx.request('/api/dispatch-changes'))['rows']['dispatch_changes']
        assert [row['restore_id'] for key,row in changes] == [1,None,2],changes
        assert [row['changed_by'] for key,row in changes if row['paused']] == ['restore','restore']
        directory = {w['restore_id']:w['started_by'] for w in snapshot(fx)['waves'].values() if w['kind']=='restore'}
        assert directory == {1:'Fixture', 2:'Second', 3:'Second'}
        assert [directory.get(row['restore_id']) for _, row in changes] == ['Fixture',None,'Second']


def wire(build):
    from checks import Stream
    from urllib.parse import quote
    from hashlib import sha256
    import gzip, zlib
    commands, reads, frames = [], {}, []
    with local(build, **{'batch-delay':'37','execution-deadline':'432','queue-deadline':'321'}) as fx:
        def command(verb, body, status=200, code=None):
            actual, result = fx.post('/api/'+verb,body)
            assert actual == status and result.get('code') == code and result['error'] is (status>=400), result
            assert isinstance(result['message'],str)
            commands.append(dict(method='POST',path='/api/'+verb,body=body,status=actual,response=result))
            return result
        def read(path, status=200):
            response = fx.request(path)
            assert response.status == status and 'no-store' in response.headers['Cache-Control'], (path,response.status)
            data = json.load(response)
            reads[path] = dict(status=status,response=data)
            return data
        assert fx.webhook('owner/a') == 200
        run, first = fx.dispatches.get(timeout=12)
        who = dict(attempt=1,run_id=run,run_attempt=1)
        assert fx.callback(first,'claim',**who).status == 200
        live = Stream(fx)
        def take(reader):
            _, kind, data = reader.next()
            frame = dict(event=kind,data=data)
            if kind != 'caught-up':
                frame['id'] = reader.ids.get(timeout=4)
                assert frame['id'].endswith(':'+str(data['version']))
            return frame
        frames.append(take(live))
        initial = frames[0]['data']
        assert 'github_web_base' not in initial and 'package_browse_root' not in initial
        assert frames[0]['event'] == 'snapshot'
        assert initial['timing_seconds'] == dict(batch=37,unclaimed=321,execution=432,writer_grace=2,poll=900,retention=604800)
        assert initial['capacity']==5 and initial['keys']['wave_changes']==['event_id','sequence']
        assert initial['keys']['rebuild_setting_changes']==['id']
        assert all(not {'outcome','publication_status'}.intersection(t) for t in initial['tries'])
        assert all('body' not in r for _,r in initial['rows']['documents'])
        wave = next(w['id'] for w in initial['waves'].values() if w['kind']=='admission')
        assert initial['waves'][str(wave)]['settled_at'] is None
        command('wave-dispatch',dict(wave=wave,dispatch='paused',expected_sequence=0))
        frames.append(take(live))
        patch = frames[-1]['data']
        assert frames[-1]['event']=='patch'
        pk, record = patch['rows']['wave_changes'][0]
        summary = patch['waves'][str(wave)]
        assert pk==[wave,1] and record['dispatch']=='paused'
        assert summary['running'] and summary['held']==0 and summary['sequence']==1
        assert all(summary[k]==record[k] for k in ('changed_at','changed_by','dispatch'))
        command('wave-dispatch',dict(wave=wave,dispatch='active',expected_sequence=0),409,'stale_sequence')
        command('wave-dispatch',dict(wave=wave,dispatch='pause'),400,'invalid_input')
        command('wave-dispatch',dict(wave=999,dispatch='paused'),404,'not_found')
        command('wave-dispatch',dict(wave=wave,dispatch='active',expected_sequence=1))
        assert fx.callback(first,'report',**who,status='finished',outcome='failed',reason='synthetic diagnostic').status==200
        fx.runs[run].update(status='completed',conclusion='failure')
        item = read('/api/v1/status.json')['items'][0]
        identity = quote(item['id'],safe='')
        assert 'refusals' not in item and 'actions' not in item
        history = read('/api/v1/items/'+identity)
        fields = {'state', 'check_number', 'verification_only', 'source_commit'}
        assert set(history) == {'attempts', 'entries'} | fields
        assert all(history[field] == item[field] for field in fields)
        assert history['state'] == 'failed' and history['check_number'] == 0 and history['verification_only'] is False
        assert read('/api/dashboard/repository/absent')['items']==[]
        info = read('/api/dashboard/items/'+identity)
        assert info['actions']==['retry','acknowledge'] and info['refusals']=={'rebuild':{'code':'not_rebuildable'}}
        assert read('/api/builds/1')['actions']==info['actions']
        assert read('/api/tries/1')['actions']==['retry']
        for entity in ['builds','tries','publications','waves']:
            read('/api/'+entity+'/999',404)
            assert fx.request('/api/'+entity+'/0').status==400
        target = dict(item=item['id'],request=first['request_id'],attempt=1)
        command('rebuild',target,400,'not_rebuildable')
        command('retry',dict(target,attempt=2),409,'stale_attempt')
        key = item['state_change']
        command('acknowledge',dict(item=item['id'],state_change=key-1),409,'state_changed')
        command('acknowledge',dict(item=item['id'],state_change=key))
        command('dispatch-paused',dict(paused=True))
        command('retry',target)
        current=snapshot(fx)
        while frames[-1]['data']['version']<current['version']:
            frames.append(take(live))
        live.close()
        assert any(p['data'].get('failures',{}).get('1',1) is None for p in frames)
        assert any(p['data'].get('actions',{}).get('1')==[] for p in frames)
        resumed=Stream(fx,{'Last-Event-ID':frames[0]['id']})
        replay=[take(resumed) for _ in frames]
        resumed.close()
        assert replay[:-1]==frames[1:] and replay[-1]==dict(event='caught-up',data=frames[-1]['id'])
        if os.getenv('CORECI_READER_NODE'):
            subprocess.run([os.environ['CORECI_READER_NODE'],Path(__file__).parent/'dashboard/convergence.mjs'],
                           input=json.dumps(dict(live=frames,resumed=replay,fresh=current)),text=True,check=True)
        assert current['waves'][str(wave)]['running'] is False
        path='/api/waves/'+str(wave)+'?representation=2'
        encodings={}
        for encoding,decode in [('identity',lambda b:b),('gzip',gzip.decompress),('deflate',zlib.decompress)]:
            headers={'Accept-Encoding':encoding}
            start=time.perf_counter_ns()
            response=fx.request(path,headers=headers)
            raw=response.read()
            elapsed=time.perf_counter_ns()-start
            assert 'immutable' in response.headers['Cache-Control'] and response.headers['Vary']=='Accept-Encoding'
            tag=response.headers['ETag']
            assert tag=='"'+sha256(raw).hexdigest()+'"'
            before=time.perf_counter_ns()
            assert fx.request(path,headers={**headers,'If-None-Match':tag}).status==304
            print('wave',encoding,len(raw),elapsed,time.perf_counter_ns()-before,flush=True)
            encodings[encoding]=decode(raw)
        assert len(set(encodings.values()))==1
        piece=json.loads(encodings['identity'])
        assert len(piece['rows']['wave_changes'])==2
        event=next(r for pk,r in piece['rows']['wave_events'] if pk==[wave])
        assert event['settled_at']==current['waves'][str(wave)]['settled_at'] and type(event['settled_at']) is int
        reads[path]=dict(status=200,response=piece)
        read('/api/dispatch-changes')
        evidence=dict(stream=frames,resume=dict(last_event_id=frames[0]['id'],events=replay),commands=commands,reads=reads)
        if os.getenv('CORECI_CONTRACT_CAPTURE'):
            Path(os.environ['CORECI_CONTRACT_CAPTURE']).write_text(json.dumps(evidence,indent=2,sort_keys=True)+'\n')
        restart(fx)
        assert fx.request(path).read()==encodings['identity']


def upgrade(build):
    # The released review fixture differs from the 29 DDL by wave_changes and the canceled restore enum.
    # Only use a disposable private fixture. Capture real old bytes before reconstructing 29.
    previous = Path(os.environ["CORECI_TEST_PREVIOUS_BUILD"])
    # Migration uses real time. Never preload the previous build's clock into the new daemon.
    with local(previous, clock=False) as fx:
        assert fx.webhook("owner/a") == 200
        run, task = fx.dispatches.get(timeout=12)
        who = dict(attempt=1,run_id=run,run_attempt=1)
        assert fx.callback(task,"claim",**who).status == 200
        assert fx.callback(task,"report",**who,status="finished",outcome="failed",reason="old").status == 200
        fx.runs[run].update(status="completed",conclusion="failure")
        item=fx.status()["items"][0]
        assert fx.post('/api/acknowledge',dict(item=item['id'],state_change=item['state_change']))[0]==200
        assert fx.post('/api/dispatch-paused',dict(paused=True))[0]==200
        assert fx.post('/api/retry',dict(item=item['id']))[0]==200
        before = snapshot(fx)
        key = next(id for id,w in before['waves'].items() if w['kind']=='admission')
        path = '/api/waves/'+key
        old = fx.request(path).read()
        assert 'rebuild_setting_changes' not in json.loads(old)['keys']
        fx.process.terminate()
        fx.process.wait(timeout=10)
        fact = ("SELECT epoch FROM control; SELECT HEX(body) FROM documents; SELECT next_revision FROM items; "
                "SELECT * FROM state_acknowledgements; SELECT * FROM attempt_actions")
        original = fx.sql(fact)
        fx.sql("DROP TABLE wave_changes; ALTER TABLE restores MODIFY status ENUM('waiting','active','restored','failed') NOT NULL; "
               "UPDATE control SET version=29")
        # Staged index creation succeeds before a privilege loss. Only the test principal on the private socket is affected.
        fx.sql("ALTER TABLE wave_events ADD INDEX repeated_attempt(repeated_attempt_id); "
               "REVOKE ALTER ON probe.* FROM 'coreci_test'@'localhost'")
        fx.command[0] = str(build / 'core-ci')
        fx.restart()
        assert eventually(lambda: fx.sql("SHOW TABLES LIKE 'rebuild_setting_changes'"))
        assert fx.sql("SELECT version FROM control")=='29'
        fx.process.terminate()
        fx.process.wait(timeout=10)
        fx.sql("GRANT ALTER ON probe.* TO 'coreci_test'@'localhost'")
        fx.restart()
        assert eventually(lambda: fx.status()['discovery_ready'])
        assert fx.request('/').status==200
        new = fx.request(path+'?representation=2').read()
        assert old != new and fx.request(path).read()==new
        assert json.loads(new)['keys']['rebuild_setting_changes']==['id']
        if os.getenv('CORECI_R09_CAPTURE'):
            destination = Path(os.environ['CORECI_R09_CAPTURE'])
            for location, data in [('review',old),('representation2',new)]:
                (destination / f'{location}-{key}.json').write_bytes(data)
        assert fx.sql("SELECT version FROM control")=='31' and original == fx.sql(fact)
        assert fx.sql("SELECT COUNT(*) FROM wave_events WHERE requested_action IS NOT NULL OR settled_at IS NOT NULL")=='0'
        assert fx.sql("SELECT COUNT(*) FROM item_state_changes WHERE reason_code IS NOT NULL")=='0'
        assert fx.sql("SELECT COUNT(*) FROM dispatch_changes WHERE restore_id IS NOT NULL")=='0'
        assert fx.sql("SELECT non_unique FROM information_schema.statistics WHERE table_schema=DATABASE() "
                      "AND table_name='wave_events' AND column_name='repeated_attempt_id'")=='1'
        print('old/new bytes',len(old),len(new),'index pages',fx.sql("ANALYZE TABLE wave_events; SELECT stat_value "
              "FROM mysql.innodb_index_stats WHERE database_name='probe' AND table_name='wave_events' AND "
              "index_name='repeated_attempt' AND stat_name='size'; SELECT @@innodb_page_size"))
        restart(fx)
        assert fx.sql("SELECT COUNT(*) FROM wave_events WHERE kind='retry'")=='1'
        assert fx.request(path+'?representation=2').read()==new
        opened = next(w for w in snapshot(fx)['waves'].values() if w['kind']=='retry')
        assert opened['running'] and opened['settled_at'] is None and opened['requested_action'] is None
        assert fx.post('/api/wave-dispatch',{'wave':opened['id'],'dispatch':'canceled'})[0] == 200
        final = snapshot(fx)['waves']
        assert final[key]['settled_at'] is None
        assert type(final[str(opened['id'])]['settled_at']) is int
        assert 'expected_canceled_event_id' not in json.load(fx.request('/api/builds/1'))
        restart(fx)
        assert snapshot(fx)['waves'][str(opened['id'])] == final[str(opened['id'])]
        assert fx.request(path+'?representation=2').read()==new


def precision(build):
    high=2**53+1
    with local(build) as fx:
        assert fx.post('/api/dispatch-paused',dict(paused=True))[0]==200
        assert fx.webhook('owner/a')==200
        assert eventually(lambda: fx.sql("SELECT COUNT(*) FROM items")=='1')
        fx.process.terminate()
        fx.process.wait(timeout=10)
        fx.sql(f"INSERT INTO wave_events(id,kind) VALUES ({high-1},'catalog or registration change'); "
               f"INSERT INTO item_state_changes(id,item_id,at,state,disposition,reason) VALUES ({high-1},1,1,'enrolled','queued','')")
        fx.restart()
        assert eventually(lambda: fx.status()['discovery_ready'])
        assert fx.request('/').status==200
        for tag in ('v2.0.0','v3.0.0'):
            assert fx.webhook('owner/a',tag)==200
        assert eventually(lambda: fx.sql('SELECT COUNT(*) FROM items')=='3')
        data=snapshot(fx)
        ids=[int(k) for k,v in data['waves'].items() if int(k)>=high]
        assert ids==[high,high+1] and data['waves'][str(high+1)]['id']==high+1
        rows=Path(__file__).parents[1]/'app/dashboard/rows.js'
        def post(verb,wire):
            script=rows.read_text()+"\nprocess.stdout.write(json(parseWire(process.argv[1])));"
            body=subprocess.check_output(['node','-e',script,json.dumps(wire)])
            assert json.loads(body)==wire
            response=fx.request('/api/'+verb,body,{'Content-Type':'application/json','Origin':fx.app})
            assert response.status==200, response.read()
        post('wave-dispatch',dict(wave=high+1,dispatch='paused',expected_sequence=0))
        assert fx.sql('SELECT event_id FROM wave_changes')==str(high+1)
        assert snapshot(fx)['rows']['wave_changes'][0][0]==[str(high+1),1]
        post('wave-dispatch',dict(wave=high,dispatch='paused',expected_sequence=0))
        post('wave-dispatch',dict(wave=high,dispatch='active',expected_sequence=1))
        assert fx.sql('SELECT event_id,sequence,dispatch FROM wave_changes ORDER BY event_id,sequence').split() == [
            str(high),'1','paused',str(high),'2','active',str(high+1),'1','paused']
        assert fx.post('/api/dispatch-paused',dict(paused=False))[0]==200
        for _ in range(2):
            run,build_request=fx.dispatches.get(timeout=12)
            owner=dict(attempt=1,run_id=run,run_attempt=1)
            assert fx.callback(build_request,'claim',**owner).status==200
            assert fx.callback(build_request,'report',**owner,status='finished',outcome='failed',reason='sample').status==200
            fx.runs[run].update(status='completed',conclusion='failure')
        item=next(i for i in fx.status()['items'] if i['state']=='failed')
        assert item['state_change']>high
        post('acknowledge',dict(item=item['id'],state_change=item['state_change']))
        assert fx.sql('SELECT state_change_id FROM state_acknowledgements')==str(item['state_change'])
        post('dispatch-paused',dict(paused=True))
        target = dict(item=item['id'], request=item['request'], attempt=item['attempt'])
        post('retry',target)
        canceled = int(fx.sql("SELECT MAX(id) FROM wave_events WHERE kind='retry'"))
        assert canceled == high+2
        post('wave-dispatch',dict(wave=canceled,dispatch='canceled',expected_sequence=0))
        condition = 'expected_canceled_event_id'
        from urllib.parse import quote
        detail = json.load(fx.request('/api/dashboard/items/'+quote(item['id'],safe='')))
        assert detail[condition] == canceled
        assert fx.post('/api/retry',{**target,condition:canceled+1})[1]['code'] == 'canceled_intent_changed'
        post('retry',{**target,condition:canceled})
        assert fx.sql("SELECT id FROM wave_events WHERE kind='retry' ORDER BY id").split() == [str(high+2),str(high+3)]


def capture_stream(name, initial, patches, cursor):
    destination = os.getenv('CORECI_PLAYBACK_EXAMPLES')
    if destination:
        captured = {'snapshot':initial,'patches':patches,'fixed_version':cursor}
        path = Path(destination)/(name+'.json')
        path.write_text(json.dumps(captured,separators=(',',':'),sort_keys=True)+'\n')


def shared(B):
    from checks import Stream
    from stream_rows import apply
    from contextlib import ExitStack
    opts={'run-poll':'900','github_slots':'5','batch-delay':'20','queue-deadline':'900','execution-deadline':'1800'}
    with database() as (_,cli,env,_),patch.dict(os.environ,env),fixture(B,small=True,virtual_clock='wall',coreci_options=opts) as fx,ExitStack() as stack:
        for name in 'abcde':
            fx.sources['owner/'+name].update(targets=['t1'],depends_on=['a','b'] if name in 'cde' else [])
        fx.ready()
        assert fx.request('/').status==200

        def jobs(names):
            entries=[fx.dispatches.get(timeout=12) for _ in names]
            group={fx.plan(fields)['package']:(run,fields) for run,fields in entries}
            assert sorted(group)==sorted(names)
            return group

        def publish(names):
            for run,fields in jobs(names).values():
                finish_build(fx,run,fields)
            fx.advance(25)
            run,fields=fx.dispatches.get(timeout=12)
            assert sorted(i['package'] for i in fx.plan(fields)['items'])==sorted(names)
            assert fx.callback(fields,'report',**publication_fields(fx,fields,run)).status==200
            fx.runs[run].update(status='completed',conclusion='success')

        for name in 'abcde':
            assert fx.webhook('owner/'+name)==200
        publish('ab')
        publish('cde')
        for name in 'ab':
            assert fx.webhook('owner/'+name,'v2.0.0')==200
        publish('ab')
        shares=jobs('cde')

        def complete_failure(name):
            run,build=shares[name]
            cmd=dict(attempt=int(build['attempt']),run_id=run,run_attempt=1)
            assert fx.callback(build,'claim',**cmd).status==200
            assert fx.callback(build,'report',**cmd,status='finished',outcome='failed',reason='sample').status==200
            fx.runs[run].update(status='completed',conclusion='failure')

        complete_failure('c')
        complete_failure('d')
        item=next(i for i in fx.status()['items'] if i['package']=='d')
        ack_id=item['state_change']
        assert fx.post('/api/acknowledge',dict(item=item['id'],state_change=ack_id))[0]==200

        def connect(cursor=None):
            stream=Stream(fx,{'Last-Event-ID':cursor} if cursor else None)
            stack.callback(stream.close)
            return stream

        live=connect()
        first=live.next()[2]
        token=live.ids.get(timeout=5)
        keys=first['keys']
        store={name:{} for name in keys}
        apply(store,keys,first['rows'])
        owners=sorted([int(k) for k,v in first['waves'].items() if v['running'] and v['kind']=='admission'])
        assert len(owners)==2,owners
        ids={store['packages'][(store['releases'][(v['release_id'],)]['package_id'],)]['name']:str(k[0]) for k,v in store['items'].items()}
        assert all(next(t for t in reversed(first['tries']) if t['item_id']==int(ids[k]))['waves']==owners for k in 'cde')
        acks=store['state_acknowledgements'][(ack_id,)].copy()
        f=dict(first['failures'])
        actions=dict(first['actions'])
        waves=dict(first['waves'])
        assert f[ids['c']]['attention'] and not f[ids['d']]['attention']
        observed={'owners':owners,'initial':f.copy(),'ack':ack_id,'ids':ids}
        frames=[]

        def checkpoint(stage):
            fresh=snapshot(fx)
            assert fresh['run']==first['run']
            last=frames[-1]['version'] if frames else first['version']
            batch=[]
            while last<fresh['version']:
                _,kind,change=live.next()
                assert kind=='patch' and last+1==change['version']
                last=change['version']
                apply(store,keys,change.get('rows',{}))
                f.update(change.get('failures',{}))
                actions.update(change.get('actions',{}))
                waves.update(change.get('waves',{}))
                frames.append(change)
                batch.append(change)
            assert waves==fresh['waves'] and {k:v for k,v in f.items() if v is not None}==fresh['failures']
            assert {k:v for k,v in actions.items() if v}==fresh['actions']
            assert store['state_acknowledgements'][(ack_id,)]==acks
            assert next(row for pk,row in fresh['rows']['state_acknowledgements'] if pk==[ack_id])=={key:value for key,value in acks.items() if key!='state_change_id'}
            heads={k:max(pk[0] for pk,v in fresh['rows']['item_state_changes'] if str(v['item_id'])==k) for k in f}
            assert all(heads[key]==max(pk[0] for pk,v in store['item_state_changes'].items() if str(v['item_id'])==key) for key in heads)
            observed[stage]=dict(version=last,heads=heads,issue_edits=[e['failures'] for e in batch if 'failures' in e],actions=[e['actions'] for e in batch if 'actions' in e],replaced=[list(e['waves']) for e in batch if 'waves' in e],issues=f.copy(),running=[waves[str(k)]['running'] for k in owners])
            assert f[ids['c']]['attention'] == (stage=='one')
            if stage=='late':
                assert all(f[ids[n]] == dict(attention=False, superseded_by='') for n in 'cde')

        for idx,owner in enumerate(owners):
            assert fx.post('/api/wave-dispatch',{'wave':owner,'dispatch':'canceled'})[0]==200
            checkpoint(['one','both'][idx])
        complete_failure('e')
        assert eventually(lambda:all(fx.request('/api/waves/'+str(k)).status==200 for k in owners))
        checkpoint('late')
        resumed=connect(token)
        for frame in frames:
            assert resumed.next()[1:]==('patch',frame)
        assert resumed.next()[1:]==('caught-up',first['run']+':'+str(frames[-1]['version']))
        assert first['version']+len(frames)==snapshot(fx)['version']
        assert not fx.cancellations
        observed.update(same_resume_frames=len(frames),cancels=len(fx.cancellations),ack_preserved=True)
        capture_stream('shared', first, frames, first['version'])
        detail = json.load(fx.request('/api/dashboard/items/c%2F1.0.0%2Ft1'))
        assert {b['package'] for b in detail['attempts'][-1]['bindings']} == {'a','b'}
        assert detail['refusals']['acknowledge'] == {'code':'not_actionable'}
        print(json.dumps(observed),flush=True)


def late(B):
    from checks import Stream
    from stream_rows import apply
    from contextlib import ExitStack
    from copy import deepcopy
    opts={'run-poll':'1','github_slots':'1','batch-delay':'0','callback-grace':'120'}
    with database() as (_,cli,env,_),patch.dict(os.environ,env),fixture(B,small=True,coreci_options=opts) as fx,ExitStack() as stack:
        fx.registry['repositories']=['owner/a']
        fx.sources['owner/a']['targets']=['t1']
        fx.next_run=9007199254740993
        fx.ready()
        assert fx.request('/').status==200

        def connect(cursor=None):
            stream=Stream(fx,{'Last-Event-ID':cursor} if cursor else None)
            stack.callback(stream.close)
            return stream

        live=connect()
        first=live.next()[2]
        token=live.ids.get(timeout=5)
        keys=first['keys']
        store={name:{} for name in keys}
        apply(store,keys,first['rows'])
        frames=[]
        observed={}

        def through(snap):
            ver=frames[-1]['version'] if frames else first['version']
            while ver<snap['version']:
                _,kind,change=live.next()
                assert kind=='patch' and ver+1==change['version']
                frames.append(change)
                ver=change['version']
                apply(store,keys,change.get('rows',{}))
            assert first['run']==snap['run'] and ver==snap['version']
            for k,r in snap['rows']['attempts']:
                assert all(store['attempts'][tuple(k)][col]==v for col,v in r.items())

        def work(snap):
            return {k[0]:{key:r[key] for key in ('run_id','run_state','conclusion','outcome','completed_at','settled')} for k,r in snap['rows']['attempts']}

        assert fx.webhook('owner/a')==200
        run,build=fx.dispatches.get(timeout=12)
        finish_build(fx,run,build)
        writer,plan=fx.dispatches.get(timeout=12)
        report=publication_fields(fx,plan,writer)
        pre=snapshot(fx)
        through(pre)
        observed['claimed']=work(pre)
        assert fx.status()['reservations']['publication']==1
        fx.runs[writer].update(status='completed',conclusion='neutral')
        assert eventually(lambda:fx.status()['publication_awaiting_report'] and fx.status()['reservations']['publication']==0)
        mid=snapshot(fx)
        through(mid)
        cursor=mid['version']
        fixed=deepcopy(store)
        observed['seen']=work(mid)
        captured=work(mid)[2]
        assert captured['run_id']==str(writer) and captured['conclusion']=='neutral'
        assert captured['outcome'] is None and not captured['settled']
        assert work(mid)[1]['conclusion'] is None
        assert fx.status()['publication_awaiting_report']['run']==writer
        assert eventually(lambda:fx.now()>=captured['completed_at']+2)

        assert fx.callback(plan,'report',**report).status==200
        assert eventually(lambda:all(not w['running'] for w in snapshot(fx)['waves'].values()))
        post=snapshot(fx)
        through(post)
        observed['post']=work(post)
        assert work(post)[2]['conclusion']=='neutral' and work(post)[2]['completed_at']==captured['completed_at']
        assert work(post)[2]['outcome']=='published' and work(post)[2]['settled']
        assert fixed['publications'][(1,)]['status']=='active' and not fixed['availability_changes']
        assert fixed['attempts'][(2,)]['outcome'] is None
        assert store['publications'][(1,)]['status']=='published' and len(store['availability_changes'])==1
        resumed=connect(token)
        for frame in frames:
            assert resumed.next()[1:]==('patch',frame)
        assert resumed.next()[1:]==('caught-up',first['run']+':'+str(post['version']))
        delta=store['publications'][(1,)]['settled_at']-captured['completed_at']
        assert delta>=2
        changes = [r for frame in frames for k,r in frame.get('rows',{}).get('writer_state_changes',[]) if r.get('state')=='published']
        assert len(changes) == 1 and changes[0]['at'] > captured['completed_at']
        capture_stream('late',first,frames,cursor)
        observed.update(fixed=cursor,version=post['version'],gap=delta,replayed=len(frames),edits=[{k:v for k,v in row.items() if k in ('run_id','conclusion','outcome','settled','run_state','dispatch_state','uncertain')} for patchdata in frames for key,row in patchdata.get('rows',{}).get('attempts',[]) if key==[2] and row])
        print(json.dumps(observed),flush=True)


def retirement(B):
    original_run=subprocess.run
    def issue_local_certificate(args,*a,**kw):
        if isinstance(args,list) and args[:3]==['openssl','req','-x509'] and '-days' in args:
            args=list(args)
            args[args.index('-days')+1]='10'
        return original_run(args,*a,**kw)
    opts={'run-poll':'900','github_slots':'2','batch-delay':'0','queue-deadline':'900','execution-deadline':'1800','callback-grace':'1800','reconcile-interval':'86400'}
    with database() as (_,cli,env,_),patch.dict(os.environ,env),patch.object(subprocess,"run",issue_local_certificate),fixture(B,small=True,virtual_clock=True,coreci_options=opts) as fx:
        fx.registry['repositories']=['owner/a']
        fx.sources['owner/a']['targets']=['t1']
        fx.token_lifetime=86400
        fx.ready()
        def sql(text):
            return subprocess.check_output([*cli,'probe','-e',text],text=True).strip()
        def marked():
            return sql('SELECT output_id,publication_id FROM retention_marks ORDER BY output_id')
        observed={}
        for version in (1,2,3):
            assert fx.webhook('owner/a',f'v{version}.0.0')==200
            finish_build(fx,*fx.dispatches.get(timeout=12))
            run,plan=fx.dispatches.get(timeout=12)
            assert fx.callback(plan,'report',**publication_fields(fx,plan,run)).status==200
            fx.runs[run].update(status='completed',conclusion='success')
            if version==1:
                oldest=plan['publication_id']
        fx.advance(604805)
        resp=fx.request('/')
        assert resp.status==200
        assert fx.post('/api/reconcile',{})[0]==200
        for attempt in range(1,5):
            run,op=fx.dispatches.get(timeout=12)
            if attempt==1:
                observed['planned']=marked()
                assert fx.plan(op)['items']==[] and len(fx.plan(op)['retirements'])==1
                original=fx.plan_bytes(op)
            assert fx.plan_bytes(op)==original
            assert int(op['attempt'])==attempt
            assert fx.callback(op,'claim',attempt=attempt,run_id=run,run_attempt=1).status==200
            assert fx.callback(op,'report',attempt=attempt,run_id=run,run_attempt=1,status='finished',outcome='failed',failure='writer-failure',reason='sample').status==200
            fx.runs[run].update(status='completed',conclusion='failure')
            fx.advance(60*attempt+3)
            fx.status()
        assert eventually(lambda:sql("SELECT status FROM publications WHERE id=4")=='failed')
        observed['terminal']=marked()
        assert fx.post('/api/dispatch-paused',{'paused':True})[0]==200
        preview = json.load(fx.request('/api/publications/1'))['restore']
        assert preview['allowed']
        target = {'publication':op['publication_id']}
        status, response = fx.post('/api/retry',target)
        assert status == 200 and response['plan_disposition'] == 'retry'
        event=next(w for w in snapshot(fx)['waves'].values() if w['kind']=='retry')
        observed['retry']=marked()
        point = json.load(fx.request('/api/publications/1'))['restore']
        assert point == dict(point_id=point['point_id'], allowed=False, code='rotation_in_progress', publication_id=4)
        observed['rotation'], refusal = fx.post('/api/restore',dict(target=oldest))
        assert refusal['code'] == point['code']
        print(observed,flush=True)
        assert observed['rotation']==409
        assert observed['retry']==observed['planned'] and observed['retry']
        assert fx.post('/api/wave-dispatch',{'wave':event['id'],'dispatch':'canceled'})[0]==200
        observed.update(after_cancel=marked(),old_status=sql("SELECT status FROM publications WHERE id=4"),retirement_rows=sql("SELECT count(*) FROM publication_retirements WHERE publication_id=4"),paused=fx.status()['paused'])
        assert observed['old_status']=='failed'
        assert not observed['after_cancel'] and observed['paused']
        print(observed,flush=True)
        target['expected_canceled_event_id'] = event['id']
        before = snapshot(fx)
        def effective(data):
            return {k[0] for k, row in data['rows']['outputs'] if row['effective']}
        members = {k[1] for k, row in before['rows']['rollback_members'] if k[0] == preview['point_id']}
        previous = effective(before)
        assert members and previous != members
        assert fx.post('/api/restore',dict(target=oldest))[0]==200
        run,doc=fx.dispatches.get(timeout=12)
        owner=dict(attempt=int(doc['attempt']),run_id=run,run_attempt=1)
        assert fx.callback(doc,'claim',**owner).status==200
        event=next(w for w in snapshot(fx)['waves'].values() if w['kind']=='restore')
        assert fx.post('/api/wave-dispatch',{'wave':event['id'],'dispatch':'canceled'})[0]==200
        assert fx.post('/api/dispatch-paused',{'paused':False})[1]['code'] == 'restore_pending'
        fx.runs[run].update(status='completed',conclusion='success')
        fx.advance(901)
        assert eventually(lambda: fx.status()['publication_awaiting_report'] and not fx.status()['slots'])
        busy = json.load(fx.request('/api/publications/4'))
        assert busy['refusals']['retry']['code'] == 'writer_busy' and not busy['actions']
        assert fx.post('/api/retry',{'publication':op['publication_id']})[1]['code'] == 'writer_busy'
        observed['handed_off']=sql('SELECT status FROM restores')
        assert fx.callback(doc,'report',**owner,status='finished',outcome='restored',**fx.plan(doc)).status==200
        fx.runs[run].update(status='completed',conclusion='success')
        observed.update(actual=sql('SELECT status FROM restores'),writers=sql("SELECT state FROM writer_state_changes WHERE document_id=(SELECT document_id FROM restores) ORDER BY id"),remains_paused=fx.status()['paused'],external_cancel=len(fx.cancellations))
        assert observed['handed_off']=='active' and observed['actual']=='restored' and observed['remains_paused'] and not observed['external_cancel']
        restored = effective(snapshot(fx))
        assert (restored - previous, previous - restored) == (members - previous, previous - members)
        status, response = fx.post('/api/retry', target)
        assert status == 200 and response['plan_disposition'] == 'ineligible', response
        assert not marked() and sql('SELECT status FROM publications WHERE id=4') == 'ineligible'
        observed['gate_history']=sql('SELECT COUNT(*) FROM dispatch_changes')
        print(json.dumps(observed),flush=True)




def loss(build):
    import base64
    import hashlib
    from cryptography import x509
    from cryptography.hazmat.primitives import serialization
    with local(build) as fx:
        assert fx.webhook("owner/a")==200
        run, workflow=fx.dispatches.get(timeout=12)
        owner=dict(attempt=1,run_id=run,run_attempt=1)
        assert fx.callback(workflow,"claim",**owner).status==200
        assert fx.callback(workflow,"report",**owner,status="finished",outcome="failed",reason="synthetic failure").status==200
        fx.runs[run].update(status="completed",conclusion="failure")
        key=x509.load_pem_x509_certificate(fx.cert.read_bytes()).public_key()
        spki=key.public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
        subprocess.run(["node",str(Path(__file__).parent/"dashboard/browser.mjs"),fx.app,
                        str(fx.work/"chrome"),str(fx.work/"captures"),"a/1.0.0/t1","1","2",
                        base64.b64encode(hashlib.sha256(spki).digest()).decode(),"lost-ack"],check=True,timeout=60)
        assert fx.sql("SELECT COUNT(*) FROM state_acknowledgements")=='1'


def mixed(build):
    with local(build, names='ab', clock=True, **{'batch-delay':'30'}) as fx, sse_clock(fx) as (freeze, wall):
        freeze()
        for name in ('a', 'b'):
            assert fx.webhook('owner/' + name) == 200
            finish_build(fx, *fx.dispatches.get(timeout=12))
        assert fx.sql("SELECT COUNT(DISTINCT completed_at) FROM attempts") == '1'
        freeze(wall + 29_000_000_000)
        assert not fx.status()['publications']
        freeze(wall + 30_000_000_000)
        run, pub = fx.dispatches.get(timeout=12)
        report = publication_fields(fx, pub, run)
        result = json.loads(report['result'])
        assert len(result['items']) == 2
        result['items'][0].update(outcome='failed', inventory=[], failure='artifact-invalid', reason='synthetic')
        report.update(result=json.dumps(result))
        assert fx.callback(pub, 'report', **report).status == 200
        assert fx.callback(pub, 'report', **report).status == 200
        fx.runs[run].update(status='completed', conclusion='success')
        path = '/api/publications/1'
        response = fx.request(path)
        assert response.status == 200 and 'no-store' in response.headers['Cache-Control']
        detail = json.load(response)
        assert detail['actions'] == [] and detail['refusals'] == {'retry':{'code':'not_failed'}}
        assert detail['restore']['allowed'] is True
        rows = detail['rows']
        assert rows['publications'][0][1]['status'] == 'published'
        entries = [r for key,r in sorted(rows['publication_items'])]
        assert [r['result'] for r in entries] == ['rejected','published']
        assert entries[0]['failure'] == 'artifact-invalid'
        body = {'publication':pub['publication_id']}
        status, denial = fx.post('/api/retry', body)
        assert status == 400 and denial['code'] == 'not_failed'
        badge = '/api/v1/badge/a/t1.svg'
        response = fx.request(badge)
        assert response.status == 200 and 'svg' in response.headers['Content-Type']
        svg = response.read().decode()
        assert '<svg' in svg and 'failed' in svg
        first = json.load(fx.request('/api/builds/1'))
        assert 'rebuild' in first['actions'] and first['refusals']['retry']['code'] == 'not_retryable'
        assert json.load(fx.request('/api/tries/3'))['actions'] == []
        if os.getenv('CORECI_CONTRACT_MIXED'):
            capture = {'reads':{path:dict(status=200,response=detail),badge:dict(status=200,response=svg)},
                       'commands':[dict(method='POST',path='/api/retry',body=body,status=status,response=denial)]}
            Path(os.environ['CORECI_CONTRACT_MIXED']).write_text(json.dumps(capture,indent=2,sort_keys=True)+'\n')

def policies(build):
    with local(build, names='ab', dependencies=True) as fx:
        assert fx.post('/api/dispatch-paused',{'paused':True})[0] == 200
        assert fx.post('/api/reconcile',{})[0] == 200
        for repo in ('owner/a','owner/b'):
            fx.tags[repo] = {'v1.0.0':'b'*40}
            assert fx.post('/api/admit-tag',{'repo':repo,'tag':'v1.0.0'})[0] == 200
        assert eventually(lambda: snapshot(fx)['dependencies'])
        for provider,enabled in ((True,False),(False,False),(True,True),(False,True)):
            path = '/api/downstream-rebuilds' if provider else '/api/automatic-rebuild'
            body = dict(enabled=enabled, provider='owner/a')
            if not provider:
                body.update(repo='owner/b')
            for _ in range(2):
                assert fx.post(path,body)[0] == 200
        current = snapshot(fx)
        pair = current['dependencies'][0]
        audit = current['rows']['rebuild_setting_changes']
        assert len(audit) == 4
        for index,(key,value) in enumerate(audit):
            expected = dict(changed_by='owner',enabled=index>=2,provider_id=pair[1],event_id=None,
                            consumer_id=pair[0] if index%2 else None,changed_at=value['changed_at'])
            assert value == expected and key == [index+1] and type(value['changed_at']) is int
        assert not current['rows'].get('disabled_rebuilds')
        assert fx.post('/api/automatic-rebuild',dict(repo='owner/a',provider='owner/b',enabled=True))[0] == 400
        assert fx.post('/api/restore',dict(target='absent'))[1]['code'] == 'ineligible_rollback_point'

def successor(build):
    from scheduler_http import native_inventory
    with local(build, names='ab', clock=True, **{'batch-delay':'30'}) as fx:
        builds = []
        for repo, tag in [('a','v1.0.0'), ('a','check/v1.0.0'), ('b','v1.0.0')]:
            assert fx.webhook('owner/'+repo, tag) == 200
            run, request = fx.dispatches.get(timeout=12)
            owner = dict(attempt=1, run_id=run, run_attempt=1)
            assert fx.callback(request, 'claim', **owner).status == 200
            if fx.plan(request)["contract"]=="Y-check-1":
                owner["verification"]="Y-check-1"
            builds.append((request, owner))
            fx.advance(7)

        from scheduler_http import sse_clock
        with sse_clock(fx) as (freeze, wall):
            freeze(wall + fx.offset * 1_000_000_000)
            for request, owner in builds:
                assert fx.callback(request, 'report', **owner, status='finished', outcome='built', artifact_id=5,
                                   artifact_digest='a'*64, inventory=native_inventory(fx, request)).status == 200
                fx.runs[owner['run_id']].update(status='completed', conclusion='success')
        assert fx.sql("SELECT COUNT(DISTINCT completed_at) FROM attempts") == '1'
        durations = [int(x) for x in fx.sql("SELECT completed_at-claimed_at FROM attempts ORDER BY id").split()]
        assert len(durations) == 3 and durations[0] > durations[1] > durations[2]
        assert snapshot(fx)['last_build_seconds'] == {'a/t1':durations[0], 'b/t1':durations[2]}
        fx.advance(30)
        run, pub = fx.dispatches.get(timeout=12)
        report = publication_fields(fx, pub, run)
        result = json.loads(report['result'])
        assert len(result['items']) == 2
        rejected = next(i for i in result['items'] if i['request'] == builds[0][0]['request_id'])
        rejected.update(outcome='failed', inventory=[], failure='immutable-conflict', reason='sample')
        assert fx.callback(pub, 'report', **dict(report, result=json.dumps(result))).status == 200
        fx.runs[run].update(status='completed', conclusion='success')

        def item():
            return next(i for i in fx.status()['items'] if i['package']=='a' and not i['check_number'])
        original = item()
        selection = dict(item=original['id'], state_change=original['state_change'])
        assert fx.post('/api/acknowledge', selection)[0] == 200
        target = dict(item=original['id'], request=original['request'], attempt=1)
        assert fx.post('/api/rebuild', target)[0] == 200
        run, replacement = fx.dispatches.get(timeout=12)
        assert item()['revision'] == 3 and replacement['request_id'] != target['request']
        owner = dict(attempt=1, run_id=run, run_attempt=1)
        assert fx.callback(replacement, 'claim', **owner).status == 200
        assert fx.callback(replacement, 'report', **owner, status='finished', outcome='failed', reason='sample').status == 200
        fx.runs[run].update(status='completed', conclusion='failure')

        restart(fx)
        assert snapshot(fx)['last_build_seconds'] == {'a/t1':durations[0], 'b/t1':durations[2]}
        current = item()
        assert current['attention'] and not current['acknowledged'] and current['state_change'] != selection['state_change']
        assert fx.post('/api/acknowledge', selection)[1]['code'] == 'state_changed'
        status, bulk = fx.post('/api/acknowledge', dict(items=[selection]))
        assert status == 200 and bulk['acknowledged'] == 0 and bulk['skipped'] == [selection]
        assert item()['attention']
        assert json.load(fx.request('/api/tries/1'))['refusals'] == {'retry':{'code':'stale_attempt'}}
        assert fx.post('/api/retry', target)[1]['code'] == 'stale_attempt'
        target.update(request=replacement['request_id'])
        assert fx.post('/api/retry', target)[0] == 200
        _, retried = fx.dispatches.get(timeout=12)
        assert retried['request_id'] == target['request'] and int(retried['attempt']) == 2
        assert item()['revision'] == 3 and fx.sql('SELECT COUNT(*) FROM requests') == '4'
        assert fx.sql("SELECT COUNT(*) FROM publication_items WHERE result='published'") == '1'
        assert fx.sql("SELECT COUNT(*) FROM publication_items WHERE failure='immutable-conflict'") == '1'


if __name__ == '__main__':
    for name in sys.argv[2:]:
        globals()[name](Path(sys.argv[1]))
        print(name, 'passed', flush=True)
