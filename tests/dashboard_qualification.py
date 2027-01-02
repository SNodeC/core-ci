"""Qualify dashboard commands, migrations and Check verification with disposable fixtures."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import time
from urllib.parse import quote

from dashboard_contract import local, restart, snapshot, eventually, finish_build, publication_fields
from scheduler_http import rendered


def table(model, name):
    return {tuple(key): value for key, value in model['rows'].get(name, [])}


def read(fx, path):
    response = fx.request('/api/' + path)
    assert response.status == 200, (path, response.status)
    return json.load(response)


def post(fx, name, body, status=200, code=None):
    actual, reply = fx.post('/api/' + name, body)
    assert (actual, reply['error'], reply.get('code')) == (status, status >= 400, code), (name, body, actual, reply)
    assert isinstance(reply['message'], str) and (status == 200 or reply['message'])
    return reply


def published(fx, run, task):
    assert fx.callback(task, 'report', **publication_fields(fx, task, run)).status == 200
    fx.runs[run].update(status='completed', conclusion='success')


def retire_case(build, cold=False, repeat=False, empty=False):
    def dependencies(fx):
        fx.sources['owner/d']['depends_on'] = [dict(package='a',version='==1.0.0')]

    with local(build, names='abcd', clock=True, configure=dependencies, **{'reconcile-interval':'86400'}) as fx:
        def dispatch():
            return fx.dispatches.get(timeout=15)

        def pause(flag):
            post(fx, 'dispatch-paused', dict(paused=flag))

        for version in range(1, 4):
            assert fx.webhook('owner/a', f'v{version}.0.0') == 200
            finish_build(fx, *dispatch())
            published(fx, *dispatch())
        if not empty:
            assert fx.webhook('owner/b') == 200
            pending = dispatch()
        pause(True)
        if not empty:
            finish_build(fx, *pending)

        # Age one eligible fixture output while the disposable daemon is stopped.
        fx.process.terminate()
        fx.process.wait(timeout=10)
        fx.sql("UPDATE outputs SET published_at=published_at-604805 WHERE id=1")
        restart(fx)
        pause(False)
        for number in range(1, 5):
            run, failed = dispatch()
            if number == 1:
                frozen = fx.plan_bytes(failed)
                plan = fx.plan(failed)
                assert len(plan['items']) == int(not empty) and len(plan['retirements']) == 1, plan
            assert frozen == fx.plan_bytes(failed)
            owner = dict(attempt=number, run_id=run, run_attempt=1)
            assert fx.callback(failed, 'claim', **owner).status == 200
            assert fx.callback(failed, 'report', **owner, status='finished', outcome='failed',
                               failure='writer-failure', reason='synthetic failure').status == 200
            fx.runs[run].update(status='completed', conclusion='failure')
            fx.advance(60*number + 3)
            fx.status()
        assert eventually(lambda: fx.sql("SELECT status FROM publications WHERE id=4") == 'failed')
        pause(True)
        target = dict(publication=failed['publication_id'])
        original = read(fx, 'publications/4')
        evidence = table(original, 'publications')[(4,)]
        assert evidence['reason'] and evidence['status'] == 'failed' and evidence['pending_event_id'] is None
        assert table(original, 'publication_retirements') == {(4,1):{}}
        if not empty:
            failed_item = next(i for i in fx.status()['items'] if i['package']=='b')
            assert table(snapshot(fx),'item_state_changes')[(failed_item['state_change'],)]['reason_code']=='publication_failed'
        assert post(fx, 'retry', target)['plan_disposition'] == 'retry'
        event = int(fx.sql("SELECT pending_event_id FROM publications WHERE id=4"))
        assert fx.sql("SELECT * FROM retention_marks") == "1\t4"
        assert read(fx, 'publications/1')['restore']['code'] == 'rotation_in_progress'
        post(fx, 'wave-dispatch', dict(wave=event, dispatch='paused'))
        assert fx.sql("SELECT status,pending_event_id FROM publications WHERE id=4") == f"retry\t{event}"
        assert not fx.sql("SELECT * FROM retention_marks")
        post(fx, 'wave-dispatch', dict(wave=event, dispatch='canceled'))
        if cold:
            restart(fx)

        def inspect(busy=False):
            current = snapshot(fx)
            detail = read(fx, 'publications/4')
            for data in (current, detail):
                assert table(data, 'publications')[(4,)] == evidence
                assert (4,1) in table(data, 'publication_retirements')
                assert len([pk for pk in table(data, 'publication_items') if pk[0] == 4]) == int(not empty)
            if busy:
                assert 'expected_canceled_event_id' not in detail
                assert detail['refusals'] == {'retry': {'code':'writer_busy'}}
            else:
                assert detail['expected_canceled_event_id'] == event
            assert frozen == fx.plan_bytes(failed)
            assert not fx.sql("SELECT * FROM retention_marks WHERE output_id=1")
            assert not table(current, 'retention_marks').get((1,))
            assert table(current, 'outputs')[(1,)]['effective'] and fx.sql("SELECT effective FROM outputs WHERE id=1") == '1'
            if not empty:
                assert table(current, 'items')[(4,)]['disposition'] == 'publication failed'
                assert fx.sql("SELECT disposition FROM items WHERE id=4") == 'publication failed'
            view = rendered(current)
            pub = next(row for row in view['publications'] if row['id'] == 4)
            assert (pub['status'], pub['pending_event_id'], pub['reason']) == ('failed', None, evidence['reason'])
            assert view['outputs']['1']['effective'] and 1 not in view['retained']
            assert [row['disposition'] for row in pub['plan']] == ([] if empty else ['publication failed'])
        inspect()
        assert read(fx, 'publications/1')['restore']['allowed']
        if repeat:
            reply = post(fx,'retry',dict(target,expected_canceled_event_id=event))
            assert reply['plan_disposition'] == 'retry' and fx.sql("SELECT * FROM retention_marks") == "1\t4"
            pause(False)
            run, writer = dispatch()
            assert fx.plan_bytes(writer) == frozen and int(writer['attempt']) == 5
            new_event = int(fx.sql("SELECT MAX(id) FROM wave_events WHERE kind='retry'"))
            post(fx, 'wave-dispatch', dict(wave=new_event, dispatch='canceled'))
            published(fx, run, writer)
            assert fx.sql("SELECT status FROM publications WHERE id=4") == 'published'
            assert fx.sql("SELECT effective FROM outputs WHERE id=1") == '0'
        else:
            pause(False)
            assert fx.webhook('owner/c') == 200
            finish_build(fx, *dispatch())
            run, writer = dispatch()
            unrelated = fx.plan(writer)
            print('independent writer', writer['publication_id'], 'marks', fx.sql('SELECT * FROM retention_marks'),
                  'retirements', unrelated['retirements'], flush=True)
            assert [entry['package'] for entry in unrelated['items']] == ['c']
            assert not unrelated['retirements'] and not fx.sql("SELECT * FROM publication_retirements WHERE publication_id=5")
            inspect(busy=True)
            published(fx, run, writer)
            inspect()
            assert fx.sql("SELECT COUNT(*) FROM publications") == '5'
            assert read(fx,'publications/1')['restore']['code']=='ineligible_rollback_point'
            assert fx.webhook('owner/d') == 200
            _, selected = dispatch()
            assert 'request_id' in selected and fx.plan(selected)['package'] == 'd'
            print('selected',fx.sql('SELECT * FROM frozen_bindings'),flush=True)
            assert fx.sql("SELECT output_id FROM frozen_bindings ORDER BY request_id DESC LIMIT 1") == '1'
        assert not fx.cancellations


def independent(build):
    retire_case(build)


def independent_cold(build):
    retire_case(build, cold=True)


def independent_empty(build):
    retire_case(build, cold=True, empty=True)


def explicit(build):
    retire_case(build, cold=True, repeat=True)


def command_browser(build):
    import base64
    from cryptography import x509
    from cryptography.hazmat.primitives import serialization
    with local(build, names='abc', dependencies=True, clock=True, **{'reconcile-interval':'86400'}) as fx:
        assert fx.webhook('owner/a') == 200
        finish_build(fx, *fx.dispatches.get(timeout=12))
        run, batch = fx.dispatches.get(timeout=12)
        published(fx, run, batch)
        assert fx.webhook('owner/b') == 200
        run, task = fx.dispatches.get(timeout=12)
        owner = dict(attempt=1,run_id=run,run_attempt=1)
        assert fx.callback(task,'claim',**owner).status == 200
        assert fx.callback(task,'report',**owner,status='finished',outcome='failed',reason='sample').status == 200
        fx.runs[run].update(status='completed',conclusion='failure')
        assert fx.webhook('owner/c') == 200
        finish_build(fx,*fx.dispatches.get(timeout=12))
        for number in range(1,5):
            run, pub = fx.dispatches.get(timeout=12)
            who = dict(attempt=number,run_id=run,run_attempt=1)
            assert fx.callback(pub,'claim',**who).status == 200
            assert fx.callback(pub,'report',**who,status='finished',outcome='failed',failure='writer-failure',reason='test').status == 200
            fx.runs[run].update(status='completed',conclusion='failure')
            fx.advance(60*number+5)
            fx.status()
        assert eventually(lambda: fx.sql("SELECT status FROM publications WHERE id=2") == 'failed')
        fx.tags['owner/a']['v2.0.0'] = 'b'*40
        items = {i['package']: i for i in fx.status()['items']}
        def target(name):
            item = items[name]
            return dict(item=item['id'], request=item['request'], attempt=item['attempt'])
        ack = dict(item=items['b']['id'],state_change=items['b']['state_change'])
        commands = [('dispatch-paused',dict(paused=True)), ('acknowledge',ack), ('acknowledge',dict(items=[ack])),
                    ('retry',target('b')), ('wave-dispatch',dict(dispatch='paused',expected_sequence=0)),
                    ('rebuild',target('a')), ('retry',dict(publication=pub['publication_id'])),
                    ('downstream-rebuilds',dict(provider='owner/a',enabled=False)),
                    ('automatic-rebuild',dict(repo='owner/b',provider='owner/a',enabled=False)),
                    ('admit-tag',dict(repo='owner/a',tag='v2.0.0')),
                    ('restore',dict(target=batch['publication_id'])), ('reconcile',{})]
        path = fx.work/'browser-commands.json'
        path.write_text(json.dumps(commands))
        key = x509.load_pem_x509_certificate(fx.cert.read_bytes()).public_key()
        spki = key.public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
        subprocess.run(["node",str(Path(__file__).parent/"dashboard/browser.mjs"),fx.app,
                        str(fx.work/"chrome"),str(fx.work/"captures"),items['b']['id'],"1","2",
                        base64.b64encode(hashlib.sha256(spki).digest()).decode(),"commands",str(path)],check=True,timeout=140)
        for relation, count in [('state_acknowledgements',1),('restores',1),('wave_changes',1),('dispatch_changes',1),
                                ('rebuild_setting_changes',2),('items',4)]:
            assert fx.sql(f'SELECT COUNT(*) FROM {relation}') == str(count), relation
        assert fx.sql("SELECT state_change_id FROM state_acknowledgements") == str(ack['state_change'])
        assert fx.sql("SELECT requested_action FROM wave_events WHERE kind='retry' ORDER BY id").split() == ['retry','rebuild','retry']
        assert fx.sql("SELECT status FROM publications WHERE id=2") == 'retry'
        assert fx.sql("SELECT dispatch FROM wave_changes") == 'paused'
        assert fx.sql("SELECT COUNT(*) FROM disabled_rebuilds") == '1'
        assert fx.sql("SELECT COUNT(*) FROM repositories WHERE propagation_paused") == '1'

def migration(build):
    from database import database
    from fixture import fixture
    from unittest.mock import patch
    root = Path(__file__).resolve().parents[1]
    ddl = (root/'adapters/mariadb/Schema.sql').read_text()
    old = subprocess.check_output(['git','show','ed7da97f9867ae0808f7796c7ba7b938525b0a48:adapters/mariadb/Schema.sql'],cwd=root)
    assert hashlib.sha256(old).hexdigest() == '491abc22bf3219f56e7df199409169d2d9995f544fd0cc40950bf76450daba2d'

    def creation(name):
        start = ddl.index('CREATE TABLE IF NOT EXISTS '+name+' (')
        return ddl[start:ddl.index(';',start)]
    steps = [creation('wave_changes'), creation('rebuild_setting_changes'),
             "ALTER TABLE restores MODIFY status ENUM('waiting','active','restored','failed','canceled') NOT NULL",
             "ALTER TABLE item_state_changes ADD COLUMN reason_code VARCHAR(64)",
             "ALTER TABLE dispatch_changes ADD COLUMN restore_id BIGINT UNSIGNED",
             "ALTER TABLE dispatch_changes ADD FOREIGN KEY (restore_id) REFERENCES restores(id)",
             "ALTER TABLE wave_events ADD COLUMN requested_action ENUM('retry','rebuild'), ADD COLUMN settled_at BIGINT",
             "ALTER TABLE wave_events ADD INDEX repeated_attempt (repeated_attempt_id)",
             "ALTER TABLE wave_events DROP INDEX repeated_attempt_id"]
    # Compare column order, type and nullability, FK targets and ordered indexes, independent of automatic names.
    shape = """SELECT table_name,ordinal_position,column_name,column_type,is_nullable,column_default,extra
               FROM information_schema.columns WHERE table_schema=DATABASE() ORDER BY 1,2;
               SELECT table_name,column_name,referenced_table_name,referenced_column_name
               FROM information_schema.key_column_usage WHERE table_schema=DATABASE() AND referenced_table_name IS NOT NULL ORDER BY 1,2,3;
               SELECT table_name,non_unique,GROUP_CONCAT(column_name ORDER BY seq_in_index)
               FROM information_schema.statistics WHERE table_schema=DATABASE() GROUP BY table_name,non_unique,index_name ORDER BY 1,2,3"""

    v30 = subprocess.check_output(['git','show','38889a7d4b78e62da4445e9f2ed7d89681f0147e:adapters/mariadb/Schema.sql'],cwd=root)
    assert hashlib.sha256(v30).hexdigest() == '4c2d6fd79377591210da3f1c9cfb30baf49b1b6e8b61966e93c8d790cc5e8ab0'
    changes = ["ALTER TABLE releases ADD COLUMN verification_only BOOLEAN NOT NULL DEFAULT FALSE",
               "ALTER TABLE items MODIFY state ENUM('enrolled','processing','built','published','failed','passed','archived') NOT NULL"]

    def check(prefix, version=29):
        with database() as (_, cli, env, _), patch.dict(os.environ,env):
            def sql(query):
                return subprocess.check_output([*cli,'probe','-e',query],text=True).strip()
            if prefix >= 0:
                sql((old if version==29 else v30).decode()+f"INSERT INTO control(name,version) VALUES('scheduler',{version});"
                    "INSERT INTO wave_events(id,kind) VALUES(1,'catalog or registration change');"
                    "INSERT INTO dispatch_changes(id,paused,changed_by) VALUES(1,1,'restore');" + ';'.join((steps if version==29 else changes)[:prefix]))
                epoch = sql("SELECT epoch FROM control")
            with fixture(build, small=True) as fx:
                fx.ready()
                assert sql("SELECT version FROM control") == '31'
                if prefix >= 0:
                    assert sql("SELECT epoch FROM control") == epoch
                    assert sql("SELECT settled_at,requested_action FROM wave_events WHERE id=1") == 'NULL\tNULL'
                    assert sql("SELECT changed_by,restore_id FROM dispatch_changes WHERE id=1") == 'restore\tNULL'
                before = sql(shape)
                restart(fx)
                assert sql(shape) == before
                print('fresh' if prefix < 0 else 'resumed after '+str(prefix), hashlib.sha256(before.encode()).hexdigest(), flush=True)
        return before

    expected = check(-1)
    results = [check(i) for i in range(len(steps)+1)]
    results.extend(check(i,30) for i in range(len(changes)+1))
    for prefix, current in enumerate(results):
        assert current == expected, (prefix, set(current.splitlines()) ^ set(expected.splitlines()))

def utf8(build):
    # Catalog IDs use an ASCII grammar. Test historical stored bytes through the real routes.
    with local(build) as fx:
        post(fx,'dispatch-paused',dict(paused=True))
        for tag in ('v1.0.0','check/v1.0.0'):
            assert fx.webhook('owner/a',tag) == 200
        assert eventually(lambda: fx.sql("SELECT COUNT(*) FROM items") == '2')
        fx.process.terminate()
        fx.process.wait(timeout=10)
        value = 'café+東京'
        fx.sql("UPDATE targets SET name=UNHEX('" + value.encode().hex() + "') WHERE name='t1'")
        restart(fx)
        for version in ('1.0.0','1.0.0+check.1'):
            identity = 'a/' + version + '/' + value
            item = next(i for i in fx.status()['items'] if i['id'] == identity)
            for path in ('/api/v1/items/','/api/dashboard/items/'):
                encoded = quote(identity,safe='')
                for key in (encoded, encoded.lower(), encoded.replace('%2B','+')):
                    response = fx.request(path+key)
                    assert response.status == 200, (path,key,response.status)
                    assert 'attempts' in json.load(response)
                for other in (encoded.replace('%','%25'),encoded.replace('%C3%A9','e%CC%81'),encoded.replace('%C3%A9','%C3%A8')):
                    assert fx.request(path+other).status == 404
                assert fx.request(path+encoded+'%q').status == 400
            post(fx,'retry',dict(item=item['id']),400,'not_retryable')


def transition_loss(build):
    with local(build) as fx:
        post(fx, 'dispatch-paused', dict(paused=True))
        assert fx.webhook('owner/a') == 200
        wave = next(w for w in snapshot(fx)['waves'].values() if w['kind']=='admission')
        identifier = wave['id']
        sql = f'SELECT settled_at FROM wave_events WHERE id={identifier}'
        body = dict(wave=identifier,dispatch='canceled',expected_sequence=0)
        fx.db_proxy.arm('UPDATE wave_events', 'before')
        assert fx.post('/api/wave-dispatch',body)[0] == 503
        assert fx.db_proxy.fired.is_set()
        assert fx.sql(sql) == 'NULL' and fx.sql('SELECT COUNT(*) FROM wave_changes') == '0'
        restart(fx)
        assert snapshot(fx)['waves'][str(identifier)]['running']
        # A new synthetic operator decision after confirming the rollback.
        fx.db_proxy.arm('=COMMIT','after')
        assert fx.post('/api/wave-dispatch',body)[0] == 503
        assert fx.db_proxy.fired.is_set()
        stamp = int(fx.sql(sql))
        assert fx.sql('SELECT COUNT(*) FROM wave_changes') == '1'
        restart(fx)
        current = snapshot(fx)['waves'][str(identifier)]
        assert current['settled_at'] == stamp and current['sequence'] == 1 and not current['running']
        piece = read(fx,f'waves/{identifier}?representation=2')
        assert table(piece,'wave_events')[(identifier,)]['settled_at'] == stamp
        assert fx.sql('SELECT COUNT(*) FROM wave_changes') == '1'


def causes(build):
    def declarations(fx):
        names = ('deb','rpm','ipk','apk')
        fx.catalog['targets'] = [dict(fx.catalog['targets'][0],id=name,family=name) for name in names]
        fx.sources['owner/a'].update(targets=list(names),build={})
        fx.sources['owner/b'].update(targets=['deb'],releases='>=2')
        fx.sources['owner/c'].update(targets=['rpm'],depends_on=['b'])
        fx.sources['owner/d'].update(targets=['rpm'],depends_on=['unseen'])
        fx.sources['owner/e'].update(targets=['deb'],depends_on=['a'])
    with local(build,names='abcde',configure=declarations) as fx:
        for name in 'abcde':
            assert fx.webhook('owner/'+name) == 200
        expected = {'a/1.0.0/'+family:'no_'+family+'_hook' for family in ('deb','rpm','ipk','apk')}
        expected.update({'b/1.0.0/deb':'outside_declaration_range','c/1.0.0/rpm':'target_missing',
                         'd/1.0.0/rpm':'no_producer_in_range','e/1.0.0/deb':'range_or_target_unavailable'})
        assert eventually(lambda: len(fx.status()['items'])==len(expected))
        for item in fx.status()['items']:
            name=item['id']
            row = int(fx.sql(f"SELECT id FROM items WHERE release_id={item['order']} AND target_id=(SELECT id FROM targets WHERE name='{item['target']}')"))
            detail = read(fx,'builds/'+str(row))
            # R06 omits attributable history. Current heads are mandatory on R11.
            last = max((key[0],value) for key,value in table(snapshot(fx),'item_state_changes').items() if value['item_id']==row)
            assert int(fx.sql(f'SELECT MAX(id) FROM item_state_changes WHERE item_id={row}')) == last[0]
            assert last[1]['reason_code'] == expected[name], (name,last,expected[name])
            summary = read(fx,'dashboard/items/'+quote(name,safe=''))
            assert summary['refusals'] == detail['refusals'] and summary['actions'] == detail['actions']
            for verb,code in [('retry','not_retryable'),('rebuild','not_rebuildable')]:
                assert detail['refusals'][verb] == dict(code=code)
                post(fx,verb,dict(item=name),400,code)
            if item.get('state_change'):
                assert table(snapshot(fx),'item_state_changes')[(item['state_change'],)]['reason_code'] == expected[name]
        post(fx,'retry',{'item':'absent'},404,'not_found')
        post(fx,'retry',{'publication':'absent'},404,'not_found')
        post(fx,'restore',{'target':'absent'},409,'ineligible_rollback_point')
        for path,body in [('wave-dispatch',dict(wave=1,dispatch='active',expected_sequence=True)),
                          ('retry',dict(item=name,attempt=1)), ('rebuild',dict(item=name,request='partial')),
                          ('acknowledge',dict(items=[dict(item=name,state_change='1')])),
                          ('dispatch-paused',dict(paused=1)),('restore',dict(target=1)),
                          ('downstream-rebuilds',dict(provider=1,enabled=True)),
                          ('automatic-rebuild',dict(enabled='false',repo='owner/b',provider='owner/a'))]:
            post(fx,path,body,400,'invalid_input')
        assert fx.sql("SELECT COUNT(*) FROM state_acknowledgements") == '0'

def exclusions(build):
    with local(build,names='abcde',clock=True,**{'batch-delay':'30'}) as fx:
        for name in 'abcde':
            assert fx.webhook('owner/'+name) == 200
            finish_build(fx,*fx.dispatches.get(timeout=12))
        fx.advance(30)
        run, pub = fx.dispatches.get(timeout=12)
        post(fx,'dispatch-paused',dict(paused=True))
        report = publication_fields(fx,pub,run)
        result = json.loads(report['result'])
        assert len(result['items']) == 5
        codes = ['artifact-invalid','immutable-conflict','artifact-expired','artifact-unavailable']
        for item,code in zip(result['items'],codes):
            item.update(outcome='failed', inventory=[], failure=code, reason='opaque')
        report.update(result=json.dumps(result))
        assert fx.callback(pub,'report',**report).status == 200
        fx.runs[run].update(status='completed',conclusion='success')
        restart(fx)
        entries = table(read(fx,'publications/1'),'publication_items')
        assert [r['failure'] for key,r in sorted(entries.items())] == codes+[''], entries
        assert entries[(1,4)]['result']=='published'
        assert set(fx.sql("SELECT DISTINCT reason_code FROM item_state_changes WHERE reason='opaque'").split()) == set(codes)
        items = {i['package']:i for i in fx.status()['items']}
        targets = {}
        for number,name in enumerate('abcde',1):
            item = items[name]
            targets[number] = dict(item=item['id'],request=item['request'],attempt=item['attempt'])
            detail = read(fx,'builds/'+str(number))
            summary = read(fx,'dashboard/items/'+quote(item['id'],safe=''))
            assert summary['actions']==detail['actions'] and summary['refusals']==detail['refusals']
            assert read(fx,'tries/'+str(number))['refusals']['retry']['code']=='not_retryable'
            post(fx,'retry',targets[number],400,'not_retryable')
            if number <= 2:
                assert 'rebuild' in detail['actions']
                change = table(snapshot(fx),'item_state_changes')[(item['state_change'],)]
                assert change['reason_code']==codes[number-1] and change['reason']=='opaque'
                post(fx,'rebuild',dict(item=item['id']),400,'invalid_input')
                post(fx,'rebuild',dict(targets[number],attempt=2),409,'stale_attempt')
            elif number < 5:
                assert detail['refusals']['rebuild']['code']=='not_rebuildable'
                post(fx,'rebuild',targets[number],400,'not_rebuildable')
            else:
                assert item['state']=='published' and 'rebuild' in detail['actions']

        # Independently remove the evidence, change support and simulate partial historical rows.
        for mutation in [
            "UPDATE publication_items SET failure=NULL WHERE position=0; UPDATE items SET disposition='blocked' WHERE id=2",
            "UPDATE publication_items SET failure='served-digest-changed' WHERE position=0; UPDATE items SET disposition='unsupported' WHERE id=2",
            "UPDATE items SET disposition='' WHERE id=2; UPDATE publications SET status='failed' WHERE id=1"]:
            fx.process.terminate()
            fx.process.wait(timeout=10)
            fx.sql(mutation)
            restart(fx)
            for number in [1,2]:
                assert read(fx,'builds/'+str(number))['refusals']['rebuild']==dict(code='not_rebuildable')
                post(fx,'rebuild',targets[number],400,'not_rebuildable')
            assert fx.sql("SELECT COUNT(*) FROM wave_events WHERE kind='retry'")=='0'
            assert fx.sql("SELECT COUNT(*) FROM requests")=='5'


def oversized(build):
    with local(build,clock=True) as fx:
        assert fx.webhook('owner/a')==200
        pending=fx.dispatches.get(timeout=12)
        post(fx,'dispatch-paused',dict(paused=True))
        finish_build(fx,*pending)
        fx.process.terminate()
        fx.process.wait(timeout=10)
        fx.sql("INSERT INTO artifact_splits(attempt_id,file,name,version,arch,sha256,runtime_dependencies,provides) "
               "SELECT 1,CONCAT('part-',seq),CONCAT('part-',seq),'1','all',REPEAT('0',64),'[]','[]' FROM seq_1_to_4000")
        restart(fx)
        post(fx,'dispatch-paused',dict(paused=False))
        assert eventually(lambda: fx.status()['items'][0]['state']=='failed')
        item=fx.status()['items'][0]
        assert table(snapshot(fx),'item_state_changes')[(item['state_change'],)]['reason_code']=='report_too_large'
        assert read(fx,'builds/1')['refusals']['rebuild']['code']=='not_rebuildable'
        post(fx,'rebuild',dict(item=item['id'],request=item['request'],attempt=item['attempt']),400,'not_rebuildable')
        assert fx.sql('SELECT COUNT(*) FROM publications')=='0'

def actors(build):
    import copy
    import urllib.request
    with local(build, **{'dashboard-users':'owner,second'}) as fx:
        assert fx.webhook('owner/a') == 200
        run, task = fx.dispatches.get(timeout=12)
        who = dict(attempt=1,run_id=run,run_attempt=1)
        assert fx.callback(task,'claim',**who).status == 200
        post(fx,'dispatch-paused',dict(paused=True))
        assert fx.callback(task,'report',**who,status='finished',outcome='failed',reason='sample').status == 200
        fx.runs[run].update(status='completed',conclusion='failure')
        item = fx.status()['items'][0]
        target = dict(item=item['id'],request=item['request'],attempt=item['attempt'])
        ack = dict(item=item['id'],state_change=item['state_change'])
        post(fx,'acknowledge',ack)
        original = fx.sql('SELECT * FROM state_acknowledgements')
        fx.usernames['second']='Second'
        fx.subject='second'
        other=copy.copy(fx)
        other.browser=urllib.request.build_opener(urllib.request.HTTPSHandler(context=fx.context),
                                                 urllib.request.HTTPCookieProcessor())
        assert other.request('/').status==200
        post(other,'acknowledge',ack)
        stale=dict(ack,state_change=item['state_change']+1)
        bulk=post(other,'acknowledge',dict(items=[ack,stale]))
        assert bulk['acknowledged']==1 and bulk['skipped']==[stale]
        assert original==fx.sql('SELECT * FROM state_acknowledgements')
        post(fx,'retry',target)
        event = int(fx.sql("SELECT id FROM wave_events WHERE kind='retry'"))
        post(fx,'wave-dispatch',dict(wave=event,dispatch='canceled'))
        post(other,'acknowledge',ack,409,'state_changed')
        assert read(other,'tries/1')['expected_canceled_event_id']==event
        # The unguarded actor can arrive on either side of the guarded commit.
        # Pin both boundaries independently of the order chosen by the executor.
        post(fx,'retry',target,409,'canceled_intent_changed')
        assert fx.sql("SELECT COUNT(*) FROM wave_events WHERE kind='retry'")=='1'
        guarded=dict(target,expected_canceled_event_id=event)
        with ThreadPoolExecutor(3) as pool:
            delayed=pool.submit(fx.post,'/api/retry',target)
            stale=pool.submit(post,fx,'retry',dict(target,expected_canceled_event_id=event+1),409,'canceled_intent_changed')
            valid=pool.submit(post,other,'retry',guarded)
            status,reply=delayed.result()
            stale.result()
            valid.result()
            assert reply['error'] and (status,reply['code']) in {
                (409,'canceled_intent_changed'), (400,'not_retryable')
            }, (status,reply)
        post(fx,'retry',target,400,'not_retryable')
        post(fx,'retry',guarded,409,'canceled_intent_changed')
        assert fx.sql("SELECT acted_by FROM attempt_actions WHERE action='retry'")=='owner'
        assert fx.sql("SELECT started_by FROM wave_events WHERE kind='retry' ORDER BY id").split()==['owner','second']
        restart(fx)
        assert original==fx.sql('SELECT * FROM state_acknowledgements')
        assert [w['started_by'] for w in sorted(snapshot(fx)['waves'].values(),key=lambda w:w['id']) if w['kind']=='retry']==['owner','second']


def dependencies(build):
    def declarations(fx):
        fx.sources['owner/b']['depends_on']=['a']
        fx.sources['owner/c']['depends_on']=['d']
        fx.sources['owner/d']['depends_on']=['c']
    with local(build,names='abcd',configure=declarations) as fx:
        for name in 'abcd':
            assert fx.webhook('owner/'+name)==200
        run,task=fx.dispatches.get(timeout=12)
        history = "SELECT item_id, disposition, reason, reason_code FROM item_state_changes ORDER BY id"
        assert eventually(lambda: fx.sql("SELECT COUNT(DISTINCT item_id) FROM item_state_changes WHERE reason_code='dependency_cycle'")=='2',5), fx.sql(history)
        assert fx.sql("SELECT COUNT(*) FROM item_state_changes WHERE reason_code='waiting_for_prerequisite' AND disposition='waiting'")!='0', fx.sql(history)
        who=dict(attempt=1,run_id=run,run_attempt=1)
        assert fx.callback(task,'claim',**who).status==200
        assert fx.callback(task,'report',**who,status='finished',outcome='failed',reason='opaque').status==200
        fx.runs[run].update(status='completed',conclusion='failure')
        assert eventually(lambda: fx.sql("SELECT MAX(reason_code='prerequisite_failed') FROM item_state_changes")=='1',5), fx.sql(history)
        heads=table(snapshot(fx),'item_state_changes')
        for item in fx.status()['items']:
            head=heads[(item['state_change'],)]
            if item['package'] in ('c','d'):
                assert head['reason_code']=='dependency_cycle' and head['blocking_subject']==[3,4]
            elif item['package']=='b':
                assert head['reason_code']=='prerequisite_failed' and head['blocker_id']==1
            else:
                assert head['reason_code'] is None
        fx.registry['repositories'].remove('owner/b')
        post(fx,'reconcile',{})
        assert eventually(lambda: fx.sql("SELECT MAX(reason_code='target_or_registration_missing') FROM item_state_changes")=='1',5), fx.sql(history)

def closure(build):
    def declarations(fx):
        for version, name in enumerate('bc',1):
            fx.sources['owner/'+name]['depends_on']=[dict(package='a',version=f'=={version}.0.0')]
        fx.sources['owner/d']['depends_on']=['b','c']
    with local(build,names='abcd',configure=declarations) as fx:
        for name,tag in [('a','v1.0.0'),('a','v2.0.0'),('b','v1.0.0'),('c','v1.0.0')]:
            assert fx.webhook('owner/'+name,tag)==200
            finish_build(fx,*fx.dispatches.get(timeout=12))
            published(fx,*fx.dispatches.get(timeout=12))
        assert fx.webhook('owner/d')==200
        assert eventually(lambda: fx.sql("SELECT COUNT(*) FROM item_state_changes WHERE reason_code='closure_conflict'")!='0')
        current=snapshot(fx)
        item=next(i for i in fx.status()['items'] if i['package']=='d')
        change=table(current,'item_state_changes')[(item['state_change'],)]
        assert change['reason_code']=='closure_conflict' and change['blocking_subject']==[1,2]
        for output in change['blocking_subject']:
            request=table(current,'outputs')[(output,)]['request_id']
            assert table(current,'requests')[(request,)]['item_id']==output
        for path in ['dashboard/items/'+quote(item['id'],safe=''),'builds/5']:
            detail=read(fx,path)
            assert detail['actions']==['acknowledge']
            assert detail['refusals']=={'retry':dict(code='not_retryable'),'rebuild':dict(code='not_rebuildable')}
        post(fx,'acknowledge',dict(item=item['id'],state_change=item['state_change']))
        assert table(snapshot(fx),'state_acknowledgements')[(item['state_change'],)]


def hooks(build):
    def declarations(fx):
        fx.catalog['targets']=[dict(fx.catalog['targets'][0],family='ipk')]
        fx.sources['owner/a']['build']=dict(openwrt='ci/openwrt.sh')
        fx.sources['owner/b']['build']=dict(openwrt='ci/openwrt.sh',openwrt_register='ci/register.sh')
        fx.sources['owner/b']['depends_on']=['a']
    with local(build,names='ab',configure=declarations) as fx:
        for name in 'ab':
            assert fx.webhook('owner/'+name)==200
        assert eventually(lambda: fx.sql("SELECT COUNT(*) FROM item_state_changes WHERE reason_code='missing_openwrt_register'")!='0',5)
        item=next(i for i in fx.status()['items'] if i['package']=='b')
        change=table(snapshot(fx),'item_state_changes')[(item['state_change'],)]
        assert change['reason_code']=='missing_openwrt_register' and change['blocker_id']==1


def repair(build,policy='active'):
    with local(build,names='abc',clock=True) as fx:
        points=[]
        for name in 'abc':
            assert fx.webhook('owner/'+name)==200
            finish_build(fx,*fx.dispatches.get(timeout=12))
            run,doc=fx.dispatches.get(timeout=12)
            published(fx,run,doc)
            points.append(doc['publication_id'])
        post(fx,'restore',dict(target=points[0]))
        run,restore=fx.dispatches.get(timeout=12)
        owner=dict(attempt=1,run_id=run,run_attempt=1)
        assert fx.callback(restore,'claim',**owner).status==200
        assert fx.callback(restore,'report',**owner,status='finished',outcome='restored',**fx.plan(restore)).status==200
        fx.runs[run].update(status='completed',conclusion='success')
        root=next(w['id'] for w in snapshot(fx)['waves'].values() if w['kind']=='restore')
        post(fx,'dispatch-paused',dict(paused=False))
        run,pub=fx.dispatches.get(timeout=12)
        report=publication_fields(fx,pub,run)
        result=json.loads(report['result'])
        assert len(result['items'])==2
        if policy!='active':
            post(fx,'wave-dispatch',dict(wave=root,dispatch=policy))
        post(fx,'dispatch-paused',dict(paused=True))
        codes=['artifact-expired','served-digest-changed']
        for item,code in zip(result['items'],codes):
            item.update(outcome='failed',inventory=[],failure=code,reason='same text')
        report.update(result=json.dumps(result))
        assert fx.callback(pub,'report',**report).status==200
        fx.runs[run].update(status='completed',conclusion='success')
        current=snapshot(fx)
        events=[w for w in current['waves'].values() if w['kind']=='publication repair']
        assert len(events)==int(policy=='active'),events
        assert not fx.cancellations
        detail=read(fx,'publications/4')
        assert [r['failure'] for key,r in sorted(table(detail,'publication_items').items())]==codes
        assert detail['refusals']=={'retry':dict(code='not_failed')}
        post(fx,'retry',dict(publication=pub['publication_id']),400,'not_failed')
        states = fx.sql("SELECT DISTINCT reason_code FROM item_state_changes WHERE reason='same text' ORDER BY reason_code")
        assert states.split()==codes,states
        for item in fx.status()['items']:
            if item['package']!='a':
                decision=read(fx,'dashboard/items/'+quote(item['id'],safe=''))
                assert decision['refusals']['rebuild']==dict(code='not_rebuildable')
                post(fx,'rebuild',dict(item=item['id'],request=item['request'],attempt=item['attempt']),400,'not_rebuildable')
        assert fx.sql("SELECT COUNT(*) FROM requests")=='3'


def paused_repair(build):
    repair(build,'paused')


def canceled_repair(build):
    repair(build,'canceled')


def verification(build):
    from scheduler_http import native_inventory
    with local(build) as fx:
        assert fx.webhook("owner/a", "check/v1.0.0") == 200
        run, task = fx.dispatches.get(timeout=12)
        plan = fx.plan(task)
        assert plan["contract"] == "Y-check-1" and plan["revision"] == 1
        owner = dict(attempt=1,run_id=run,run_attempt=1)
        assert fx.callback(task,"claim",**owner).status == 200
        fields = dict(owner,status="finished", outcome="built",artifact_id=8,artifact_digest="e"*64,
                      inventory=native_inventory(fx,task),verification="Y-check-1")
        def report(data):
            return fx.callback(task,"report",**data).status
        assert fx.request(fx.workflow_path(task)+"/report",b"bad",browser=False).status==401
        assert report({k:v for k,v in fields.items() if k!="verification"})==400
        for change in (dict(verification="Y"),dict(outcome="failed"),dict(artifact_digest="missing"),dict(artifact_id=0),
                       dict(inventory="[]"),dict(inventory=fields["inventory"].replace(".deb",".rpm")),
                       dict(inventory=fields["inventory"].replace("~stable","~other")),
                       dict(inventory=fields["inventory"].replace('"test"','"wrong"'))):
            assert report(dict(fields,**change))==400, change
        for change in (dict(attempt=2),dict(run_id=run+1),dict(run_attempt=2)):
            assert report(dict(fields,**change))==409
        assert fx.status()["items"][0]["state"]=="processing"
        fx.db_proxy.arm("INSERT INTO artifact_splits","before")
        assert report(fields)==503 and fx.db_proxy.fired.wait(5)
        assert fx.sql("SELECT state FROM items; SELECT COUNT(*) FROM artifact_splits").split()==["processing","0"]
        assert eventually(lambda: fx.status()["discovery_ready"])
        assert report(fields)==200
        fx.runs[run].update(status="completed",conclusion="success")
        assert eventually(lambda: not fx.status()["slots"])
        facts = ("SELECT state FROM items; SELECT outcome,settled,LENGTH(report_digest) FROM attempts;"
                 "SELECT COUNT(*) FROM artifact_splits; SELECT COUNT(*) FROM item_state_changes WHERE state='passed';"
                 "SELECT COUNT(*) FROM outputs; SELECT COUNT(*) FROM publication_items; SELECT COUNT(*) FROM publications;"
                 "SELECT COUNT(*) FROM retention_marks; SELECT COUNT(*) FROM rollback_points")
        expected = ["passed","built","1","64","1","1","0","0","0","0","0"]
        assert fx.sql(facts).split()==expected, fx.sql(facts)
        for _ in range(2):
            assert report(fields)==200 and report(dict(fields,artifact_id=9))==409
            assert report(dict(fields,verification="other"))==409
            item, = fx.status()["items"]
            assert item["state"]=="passed" and item["verification_only"] and item["source_commit"]==plan["commit"]
            for prefix in ("v1","dashboard"):
                history = read(fx,prefix+"/items/a%2F1.0.0%2Bcheck.1%2Ft1")
                assert history["verification_only"] and history["state"]=="passed"
            badge = fx.request("/api/v1/badge/a/t1.svg",browser=False).read()
            assert b"Check 1" in badge and b"passed" in badge, badge
            assert not fx.dispatches.qsize() and fx.sql(facts).split()==expected
            post(fx,"rebuild",dict(item=item["id"]),400,"not_rebuildable")
            post(fx,"reconcile",{})
            restart(fx)
        assert all(not w["running"] for w in snapshot(fx)["waves"].values())
        assert fx.webhook("owner/a","v1.0.0")==200
        stable_run,stable = fx.dispatches.get(timeout=12)
        assert fx.plan(stable)["revision"]==2 and fx.plan(stable)["contract"]=="Y"
        assert fx.plan(stable)["commit"]==plan["commit"]
        assert fx.callback(stable,"claim",**dict(owner,run_id=stable_run)).status==200
        assert fx.callback(stable,"report",**dict(fields,run_id=stable_run)).status==400
        assert fx.callback(stable,"report",**dict(owner,run_id=stable_run,status="finished",outcome="failed")).status==200


    with local(build, clock=True, **{"run-poll":"1"}) as fx:
        assert fx.webhook("owner/a","check/v1.0.0")==200
        run,task=fx.dispatches.get(timeout=12)
        owner=dict(attempt=1,run_id=run,run_attempt=1)
        assert fx.callback(task,"claim",**owner).status==200
        fx.runs[run].update(status="completed",conclusion="success")
        fx.advance(4)
        assert eventually(lambda: fx.status()["items"][0]["state"]=="failed")
        assert fx.callback(task,"report",**owner,status="finished",outcome="built",artifact_id=7,
                           artifact_digest="a"*64,verification="Y-check-1",inventory=native_inventory(fx,task)).status==409
        assert fx.webhook("owner/a","check/v1.0.0")==200
        post(fx,"reconcile",{})
        assert fx.sql("SELECT COUNT(*) FROM attempts")=="1"
        fx.tags["owner/a"]["check/v1.0.0"]="c"*40
        post(fx,"reconcile",{})
        run,task=fx.dispatches.get(timeout=12)
        assert fx.plan(task)["commit"]=="c"*40 and fx.plan(task)["revision"]==2
        finish_build(fx,run,task)
        restart(fx)
        assert fx.sql("SELECT check_number,state FROM releases JOIN items ON release_id=releases.id ORDER BY check_number").split()==[
            "1","failed","2","passed"]
        assert fx.sql("SELECT COUNT(*) FROM publications")=="0" and fx.dispatches.empty()


    def matrix(fx):
        base = fx.catalog["targets"][0]
        fx.catalog["targets"].extend([dict(base, id="t3"), dict(base, id="t4", family="rpm", disttag="fc43")])
        fx.sources["owner/a"]["targets"] = ["t1", "t2"]
        fx.sources["owner/b"].update(targets=["t1", "t2", "t3", "t4"], build=dict(deb="ci/deb.sh"))

    with local(build, names="ab", dependencies=True, configure=matrix, clock=True, **{"batch-delay": "20"}) as fx:
        assert fx.webhook("owner/a") == 200
        for _ in range(2):
            finish_build(fx, *fx.dispatches.get(timeout=12))
        fx.advance(25)
        published(fx, *fx.dispatches.get(timeout=12))

        post(fx, "dispatch-paused", dict(paused=True))
        assert fx.webhook("owner/b", "check/v1.0.0") == 200
        event = int(fx.sql("SELECT id FROM wave_events WHERE release_id=2"))
        settled = f"SELECT settled_at FROM wave_events WHERE id={event}"
        assert fx.sql(settled) == "NULL" and fx.dispatches.empty()
        post(fx, "dispatch-paused", dict(paused=False))
        first, second = sorted((fx.dispatches.get(timeout=12) for _ in range(2)), key=lambda pair: pair[1]["target"])
        finish_build(fx, *first)
        run, job = second
        owner = dict(attempt=1, run_id=run, run_attempt=1)
        assert fx.callback(job, "claim", **owner).status == 200
        for _ in range(2):
            assert fx.callback(job, "report", **owner, status="finished", outcome="failed", reason="compile").status == 200
        fx.runs[run].update(status="completed", conclusion="failure")

        states = "SELECT IF(disposition='',state,disposition) FROM items WHERE release_id=2 ORDER BY id"
        expected = ["passed", "failed", "blocked", "unsupported"]
        assert fx.sql(states).split() == expected, fx.sql(states)
        assert fx.sql(settled) == "NULL"
        restart(fx)
        assert fx.sql(settled) == "NULL" and fx.sql(states).split() == expected
        for policy in ("paused", "active", "canceled"):
            post(fx, "wave-dispatch", dict(wave=event, dispatch=policy))
            if policy != "canceled":
                assert fx.sql(settled) == "NULL"
        assert eventually(lambda: fx.sql(settled) != "NULL")
        timestamp = fx.sql(settled)
        for _ in range(2):
            restart(fx)
            assert fx.sql(settled) == timestamp
            assert fx.sql("SELECT COUNT(*) FROM publications") == "1"
            assert fx.sql("SELECT COUNT(*) FROM attempts") == "5"
            assert fx.sql("SELECT COUNT(*) FROM passes WHERE NOT scanned") == "0" and fx.dispatches.empty()


def cutover(build):
    old = ("ALTER TABLE releases DROP COLUMN verification_only; "
           "ALTER TABLE items MODIFY state ENUM('enrolled','processing','built','published','failed') NOT NULL; "
           "UPDATE control SET version=30")
    with local(build) as fx:
        post(fx,"dispatch-paused",dict(paused=True))
        assert fx.webhook("owner/a","check/v1.0.0")==200
        assert eventually(lambda: fx.sql("SELECT COUNT(*) FROM items")=="1")
        fx.process.terminate()
        fx.process.wait(timeout=10)
        fx.sql(old)
        restart(fx)
        assert fx.sql("SELECT verification_only FROM releases")=="0"
        post(fx,"dispatch-paused",dict(paused=False))
        run,task=fx.dispatches.get(timeout=12)
        assert fx.plan(task)["contract"]=="Y"
        exact=fx.plan_bytes(task)
        who=dict(attempt=1,run_id=run,run_attempt=1)
        assert fx.callback(task,"claim",**who).status==200
        assert fx.callback(task,"report",**who,status="finished",outcome="failed",reason="retry").status==200
        fx.runs[run].update(status="completed",conclusion="failure")
        restart(fx)
        item,=fx.status()["items"]
        post(fx,"retry",dict(item=item["id"]))
        run,retry=fx.dispatches.get(timeout=12)
        assert fx.plan_bytes(retry)==exact and int(retry["attempt"])==2
        finish_build(fx,run,retry)
        restart(fx)
        assert fx.sql("SELECT state FROM items")=="archived"
        assert fx.sql("SELECT COUNT(*) FROM publications")=="0" and fx.dispatches.empty()

    for phase in ("unsent", "claimed", "uncertain", "backoff", "missing"):
        with local(build,names="ab",clock=True,**{"batch-delay":"30", "run-poll":"1"}) as fx:
            for name in "ab":
                assert fx.webhook("owner/"+name)==200
                finish_build(fx,*fx.dispatches.get(timeout=12))
            fx.advance(31)
            run,writer=fx.dispatches.get(timeout=12)
            immutable=fx.plan_bytes(writer)
            assert len(fx.plan(writer)["items"])==2
            recover = phase != "unsent"
            if phase in ("claimed", "backoff", "missing"):
                results=publication_fields(fx,writer,run)
            if phase in ("backoff", "missing"):
                if phase == "backoff":
                    assert fx.callback(writer,"report",attempt=1,run_id=run,run_attempt=1,
                                       status="finished",outcome="failed",reason="retry writer").status==200
                fx.runs[run].update(status="completed", conclusion="failure")
                fx.advance(5)
                assert eventually(lambda: fx.sql("SELECT run_state FROM attempts WHERE id=3")=="completed")
                fx.advance(61)
                first, previous = writer, results
                run,writer=fx.dispatches.get(timeout=12)
                assert int(writer["attempt"])==2 and first["publication_id"]==writer["publication_id"]
            post(fx,"dispatch-paused",dict(paused=True))
            fx.process.terminate()
            fx.process.wait(timeout=10)
            fx.sql("UPDATE releases SET check_number=1 WHERE id=1; "+old)
            fx.tags["owner/a"]={"check/v1.0.0":"b"*40}
            if phase != "claimed":
                # A nonzero retry deadline isolates the previous handoff from the
                # current pending row. Do not infer the original push from its tail.
                fx.sql("UPDATE attempts SET dispatch_state='pending',run_id=NULL,uncertain=" +
                       str(int(phase=="uncertain")) + ",retry_at=dispatched_at+300 WHERE id=(SELECT MAX(id) FROM attempts)")
            restart(fx)
            assert fx.plan_bytes(writer)==immutable
            if recover:
                assert fx.sql("SELECT status FROM publications")=="active"
                assert fx.sql("SELECT COUNT(*) FROM publication_items")=="2"
                if phase in ("backoff","missing"):
                    assert fx.callback(first,"report",**previous).status==409
                if phase != "claimed":
                    results=publication_fields(fx,writer,run)
                for _ in range(2):
                    assert fx.callback(writer,"report",**results).status==200
                fx.runs[run].update(status="completed",conclusion="success")
                assert fx.sql("SELECT state FROM items ORDER BY id").split()==["published","published"]
            else:
                assert fx.sql("SELECT status FROM publications")=="ineligible"
                assert fx.sql("SELECT run_state FROM attempts WHERE id=3")=="superseded"
                assert fx.sql("SELECT state FROM items ORDER BY id").split()==["archived","built"], fx.sql("SELECT * FROM items")
                assert fx.callback(writer,"claim",attempt=1,run_id=run,run_attempt=1).status==409
            post(fx,"dispatch-paused",dict(paused=False))
            if not recover:
                run,other=fx.dispatches.get(timeout=12)
                assert [i["package"] for i in fx.plan(other)["items"]]==["b"]
                published(fx,run,other)
            restart(fx)
            assert fx.sql("SELECT COUNT(*) FROM outputs")==("2" if recover else "1")
            assert fx.dispatches.empty()


def legacy_writer(build):
    for phase in ("terminal", "claimed", "rejection", "check", "stable", "queued", "reserved", "422-queued", "422-reserved"):
        names = "a" if phase == "check" else "ab"
        with local(build, names=names, clock=True, **{"batch-delay": "30"}) as fx:
            def dispatch():
                return fx.dispatches.get(timeout=12)

            def convert(reserved=False):
                fx.process.terminate()
                fx.process.wait(timeout=10)
                if phase != "stable":
                    fx.sql("UPDATE releases SET check_number=1 WHERE id=1")
                    fx.tags["owner/a"] = {"check/v1.0.0": "b"*40}
                if reserved:
                    # Restore the exact reservation before the simulator's first handoff.
                    fx.sql("UPDATE attempts SET dispatch_state='pending', run_id=NULL WHERE number=5")
                restart(fx)

            for name in names:
                assert fx.webhook("owner/" + name) == 200
                finish_build(fx, *dispatch())
            refused = phase.startswith("422")
            if refused:
                fx.dispatch_status = 422
            fx.advance(31)
            for number in range(1, 5):
                if refused:
                    where = f" FROM attempts WHERE id={len(names)+number}"
                    for failure in range(1, 5):
                        assert eventually(lambda: fx.sql("SELECT dispatch_failures"+where) == str(failure))
                        if failure < 4:
                            fx.advance(2**failure+1)
                    assert fx.sql("SELECT run_id,claimed_at,uncertain,outcome"+where) == "NULL\tNULL\t0\tfailed"
                    writer = fx.dispatch_posts[-1][0]
                else:
                    run, writer = dispatch()
                    fields = publication_fields(fx, writer, run)
                    if number == 4 and phase in ("claimed", "rejection"):
                        convert()
                    if number == 4 and phase == "rejection":
                        result = json.loads(fields["result"])
                        result["items"][0].update(outcome="failed", failure="artifact-invalid", reason="bad artifact", inventory=[])
                        fields["result"] = json.dumps(result)
                    else:
                        fields = dict(attempt=number, run_id=run, run_attempt=1, status="finished",
                                      outcome="failed", failure="writer-failure", reason="signing error")
                    for _ in range(2):
                        assert fx.callback(writer, "report", **fields).status == 200
                    assert fx.callback(writer, "report", **dict(fields, run_id=run+999)).status == 409
                    fx.runs[run].update(status="completed", conclusion="failure")
                if number == 1:
                    frozen = fx.plan_bytes(writer)
                assert fx.plan_bytes(writer) == frozen
                if number == 4:
                    post(fx, "dispatch-paused", dict(paused=True))
                fx.advance(60*number+3)
                fx.status()

            target = dict(publication=writer["publication_id"])
            status = "published" if phase == "rejection" else "failed"
            assert eventually(lambda: fx.sql("SELECT status FROM publications") == status)
            fx.dispatch_status = 200
            reserved = phase.endswith("reserved")
            if reserved or phase.endswith("queued"):
                assert post(fx, "retry", target)["plan_disposition"] == "retry"
                status = "ineligible"
                if reserved:
                    post(fx, "dispatch-paused", dict(paused=False))
                    run, manual = dispatch()
                    assert fx.plan_bytes(manual) == frozen and manual["attempt"] == "5"
                    post(fx, "dispatch-paused", dict(paused=True))
            if phase == "terminal":
                item = fx.status()["items"][0]
                post(fx, "acknowledge", dict(item=item["id"], state_change=item["state_change"]))
                ack = fx.sql("SELECT * FROM state_acknowledgements")
                assert ack

            count = len(fx.dispatch_posts)
            convert(reserved)
            restart(fx)
            assert len(fx.dispatch_posts) == count
            assert fx.sql("SELECT status FROM publications") == status
            assert fx.plan_bytes(writer) == frozen and not fx.sql("SELECT * FROM retention_marks")
            if phase == "terminal":
                assert fx.sql("SELECT * FROM state_acknowledgements") == ack
            if reserved:
                assert fx.sql("SELECT run_state,settled FROM attempts WHERE number=5") == "superseded\t1"
                assert fx.callback(manual, "claim", attempt=5, run_id=run, run_attempt=1).status == 409
            if phase == "stable":
                assert post(fx, "retry", target)["plan_disposition"] == "retry"
            else:
                post(fx, "retry", target, 400, "not_failed")
            post(fx, "dispatch-paused", dict(paused=False))
            if phase == "rejection":
                assert fx.sql("SELECT result FROM publication_items ORDER BY position").split() == ["rejected", "published"]
                states = ["failed", "published"]
            else:
                states = ["archived"]
                if len(names) == 2:
                    run, new = dispatch()
                    if phase == "stable":
                        assert fx.plan_bytes(new) == frozen
                        states = ["published"]
                    else:
                        assert [i["package"] for i in fx.plan(new)["items"]] == ["b"]
                    published(fx, run, new)
                    states.append("published")
            times = "SELECT id,settled_at FROM wave_events ORDER BY id"
            assert eventually(lambda: "NULL" not in fx.sql(times)), fx.sql(times)
            settled = fx.sql(times)
            restart(fx)
            assert fx.sql(times) == settled
            assert fx.sql("SELECT state FROM items ORDER BY id").split() == states
            assert fx.dispatches.empty() and not fx.sql("SELECT * FROM retention_marks")
            print(phase, states, "settled", flush=True)


    # Two deadlines in one pass. Neither the failed writer nor the fenced
    # reservation owns the other operation's history.
    def matrix(fx):
        base = fx.catalog["targets"][0]
        fx.catalog["targets"] = [dict(base, id="t" + str(n), family="deb" if n == 1 else "rpm") for n in range(1, 41)]
        fx.sources["owner/b"].update(targets=[t["id"] for t in fx.catalog["targets"]], build=dict(deb="ci/deb.sh"))

    with local(build, names="abc", clock="wall", configure=matrix, **{"queue-deadline": "600", "run-poll": "86400"}) as fx:
        assert fx.webhook("owner/a") == 200
        finish_build(fx, *fx.dispatches.get(timeout=12))
        for number in range(1, 5):
            run, writer = fx.dispatches.get(timeout=12)
            assert int(writer["attempt"]) == number
            owner = dict(attempt=number, run_id=run, run_attempt=1)
            assert fx.callback(writer, "claim", **owner).status == 200
            if number == 4:
                assert fx.webhook("owner/c") == 200
                _, unrelated = fx.dispatches.get(timeout=12)
                assert eventually(lambda: fx.sql("SELECT run_id IS NOT NULL FROM attempts WHERE id=6") == "1")

            assert fx.callback(writer, "report", **owner, status="finished", outcome="failed",
                               failure="writer-failure", reason="signing failed").status == 200
            fx.runs[run].update(status="completed", conclusion="failure")
            if number < 4:
                fx.advance(60 * number + 1)
                fx.status()

        fx.advance(900)
        assert fx.webhook("owner/b", "check/v2.0.0") == 200
        assert eventually(lambda: fx.sql("SELECT COUNT(*) FROM items WHERE disposition='unsupported'") == "39")
        assert sum(row.get("disposition") == "unsupported" for _, row in snapshot(fx)["rows"]["items"]) == 39
        assert fx.sql("SELECT status FROM publications") == "failed"
        assert fx.sql("SELECT run_state FROM attempts WHERE id=6") == "superseded"
        assert fx.sql("SELECT parent_attempt_id FROM item_state_change_parents p JOIN item_state_changes c "
                      "ON c.id=p.state_change_id WHERE c.item_id=2 AND c.attempt_id=7") == "7"
        jobs = [fx.dispatches.get(timeout=12) for _ in range(2)]
        repeats = [job for _, job in jobs if job["request_id"] == unrelated["request_id"]]
        assert len(repeats) == 1 and fx.plan_bytes(repeats[0]) == fx.plan_bytes(unrelated)
        for run, job in jobs:
            finish_build(fx, run, job)
        published(fx, *fx.dispatches.get(timeout=12))
        restart(fx)
        assert fx.sql("SELECT COUNT(*) FROM items WHERE state='passed'") == "1"
        assert fx.sql("SELECT COUNT(*) FROM outputs") == "1"
        assert fx.sql("SELECT disposition FROM items WHERE id=1") == "publication failed"
        assert fx.dispatches.empty()


def verification_retry(build):
    from scheduler_http import native_inventory
    with local(build) as fx:
        assert fx.webhook("owner/a","check/v1.1.0")==200
        run,first=fx.dispatches.get(timeout=12)
        plan=fx.plan_bytes(first)
        who=dict(run_id=run,attempt=1,run_attempt=1)
        assert fx.callback(first,"claim",**who).status==200
        assert fx.callback(first,"report",**who,status="finished",outcome="failed",reason="hook failed").status==200
        fx.runs[run].update(status="completed",conclusion="failure")
        item,=fx.status()["items"]
        name=item["id"]
        assert item["state"]=="failed"
        post(fx,"acknowledge",dict(item=name,state_change=item["state_change"]))
        post(fx,"dispatch-paused",dict(paused=True))
        post(fx,"retry",dict(item=name,request=item["request"],attempt=1))
        event=int(fx.sql("SELECT pending_event_id FROM items"))
        post(fx,"wave-dispatch",dict(wave=event,dispatch="canceled"))
        post(fx,"retry",dict(item=name,request=item["request"],attempt=1),409,"canceled_intent_changed")
        post(fx,"retry",dict(item=name,request=item["request"],attempt=1,expected_canceled_event_id=event))
        restart(fx)
        assert fx.dispatches.empty()
        post(fx,"dispatch-paused",dict(paused=False))
        run,repeat=fx.dispatches.get(timeout=12)
        assert fx.plan_bytes(repeat)==plan and repeat["request_id"]==first["request_id"]
        who=dict(run_id=run,attempt=2,run_attempt=1)
        assert fx.callback(repeat,"claim",**who).status==200
        result=dict(who,status="finished",outcome="built",artifact_id=3,artifact_digest="a"*64,inventory=native_inventory(fx,repeat))
        assert fx.callback(repeat,"report",**result).status==400
        assert fx.callback(repeat,"report",**dict(result,verification="Y-check-1",run_id=run+1)).status==409
        assert fx.sql("SELECT state FROM items")=="processing"
        assert fx.callback(repeat,"report",**result,verification="Y-check-1").status==200
        fx.runs[run].update(status="completed",conclusion="success")
        assert fx.sql("SELECT state FROM items")=="passed"
        assert fx.sql("SELECT COUNT(*) FROM requests")=="1"
        assert fx.sql("SELECT COUNT(*) FROM publications")=="0"
        history = read(fx,"dashboard/items/a%2F1.1.0%2Bcheck.1%2Ft1")
        assert len(history["attempts"])==2 and history["state"]=="passed"
        evidence = fx.sql("SELECT item_id,state,disposition,attempt_id FROM item_state_changes ORDER BY id")
        transitions = [dict(id=int(i),state=s,disposition=d,attempt_id=a) for i,s,d,a in
                       (line.split("\t") for line in evidence.splitlines()) if s in ("failed","passed")]
        assert [x["state"] for x in transitions]==["failed","passed"]
        if os.getenv("CORECI_VERIFICATION_EVIDENCE"):
            Path(os.environ["CORECI_VERIFICATION_EVIDENCE"]).write_text(json.dumps(transitions))

def unknown_shape(build):
    original = "ALTER TABLE items MODIFY state ENUM('enrolled','processing','built','published','failed') NOT NULL"
    # Equal count is insufficient when a duplicate masks another distinct key.
    extra = "ALTER TABLE publication_items ADD CONSTRAINT historical FOREIGN KEY (attempt_id) REFERENCES attempts(id)"
    duplicate = "ALTER TABLE packages ADD UNIQUE also_name(name)"
    seed = "ALTER TABLE revision_seeds MODIFY next_revision BIGINT UNSIGNED NOT NULL"
    for version, damage in (
        (30, "ALTER TABLE items MODIFY state ENUM('enrolled','failed') NOT NULL"),
        (30, "ALTER TABLE attempts MODIFY reason VARCHAR(99) NOT NULL"),
        (30, "ALTER TABLE packages DROP INDEX name"),
        (30, "ALTER TABLE releases ADD COLUMN verification_only BOOLEAN DEFAULT NULL"),

        (30, extra + " ON UPDATE CASCADE"),
        (30, "ALTER TABLE publication_items DROP FOREIGN KEY publication_items_ibfk_2; " + extra + " ON DELETE CASCADE"),
        (30, "ALTER TABLE documents DROP INDEX operation, ADD UNIQUE (operation(12))"),
        (30, "ALTER TABLE documents DROP INDEX operation; " + duplicate),
        (30, seed),
        (30, seed + " CHECK (next_revision >= 0)"),
        (30, "ALTER TABLE releases ADD COLUMN verification_only BOOLEAN NOT NULL DEFAULT FALSE; " + seed),
        (30, "ALTER TABLE releases ADD COLUMN verification_only BOOLEAN NOT NULL DEFAULT TRUE"),
        (29, "ALTER TABLE documents DROP INDEX operation, ADD UNIQUE (operation(7))"),
        (31, "ALTER TABLE revision_seeds ADD CONSTRAINT extra CHECK (next_revision > 1)"),
        (31, "ALTER TABLE publication_items ADD FOREIGN KEY (attempt_id,publication_id) REFERENCES attempts(id,document_id)"),
    ):
        with local(build) as fx:
            fx.process.terminate()
            fx.process.wait(timeout=10)
            if version != 31:
                fx.sql(f"UPDATE control SET version={version}; ALTER TABLE releases DROP COLUMN verification_only; " + original)
            if "attempt_id,publication_id" in damage:
                fx.sql("ALTER TABLE attempts ADD INDEX paired(id,document_id)")
            fx.sql(damage)
            before = fx.sql("SHOW CREATE TABLE releases; SHOW CREATE TABLE items")
            fx.restart()
            assert eventually(lambda: "MariaDB error 1644" in (fx.work/"daemon.log").read_text()), damage
            assert fx.sql("SELECT version FROM control") == str(version)
            assert fx.sql("SHOW CREATE TABLE releases; SHOW CREATE TABLE items") == before
            assert fx.dispatches.empty()

    with local(build) as fx:
        fx.process.terminate()
        fx.process.wait(timeout=10)
        fx.sql("UPDATE control SET version=30; ALTER TABLE releases DROP COLUMN verification_only; " + original +
               "; " + extra + "; " + duplicate + "; ALTER TABLE revision_seeds ADD CONSTRAINT same_rule CHECK (next_revision>0)")
        for _ in range(2):
            restart(fx)
            assert fx.sql("SELECT version FROM control") == "31"
        assert fx.webhook("owner/a") == 200
        finish_build(fx, *fx.dispatches.get(timeout=12))
        published(fx, *fx.dispatches.get(timeout=12))


if __name__ == '__main__':
    for name in sys.argv[2:]:
        globals()[name](Path(sys.argv[1]))
        print(name, 'passed', flush=True)
