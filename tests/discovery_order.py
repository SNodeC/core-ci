"""Interleave real discovery clients at GitHub's tag boundary and observe committed results."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
import json
import os
from pathlib import Path
import sys
from threading import Event
import unittest
from unittest.mock import patch
from urllib.parse import urlsplit

from dashboard_contract import database, fixture
from checks import Stream
from fixture import Provider
from stream_rows import apply, committed


class HeldRead(Provider):
    def do_GET(self):
        state = self.server.state
        path = urlsplit(self.path).path
        if path == getattr(state, 'hold', None):
            state.hold = None
            release = state.release_tags
            tags = [dict(name=tag, commit=dict(sha=sha)) for tag, sha in state.tags['owner/a'].items()]
            state.entered.set()
            assert release.wait(10)
            if path.endswith('/tags'):
                self.respond(200, tags)
            else:
                super().do_GET()
        else:
            super().do_GET()


def subscribe(fx, stack):
    fx.ready()
    assert fx.request('/').status == 200
    events = Stream(fx)
    stack.callback(events.close)
    _, kind, model = events.next()
    assert kind == 'snapshot' and events.ids.get(timeout=2) == f"{model['run']}:{model['version']}"
    model['store'] = {name: {} for name in model['keys']}
    apply(model['store'], model['keys'], model['rows'])
    return events, model


def facts(rows):
    a = next(row for row in rows['repositories'].values() if row['name'] == 'owner/a')
    target = next(row for row in rows['targets'].values() if row['name'] == 't1')
    pins = sorted((row['version'], row['source_commit'], row['declaration']['ci_commit'], row['declaration']['title'])
                  for row in rows['releases'].values())
    return a['ci_commit'], a['ci_tree'], (a['declaration'] or {}).get('title'), target['environment']['image'], pins


def observe(fx, cli, stream, model, stage):
    sql = facts(committed(cli, model['keys']))
    listing = json.load(fx.request('/api/dashboard/repository/owner%2Fa'))
    public = [i for i in fx.status()['items'] if i['repo'] == 'owner/a']
    identities = sorted(i['id'] for i in listing['items'])
    assert identities == sorted(i['id'] for i in public)
    assert all(i['repo'] == 'owner/a' and i['target'] == 't1' for i in listing['items'])
    edits = []
    while model['version'] < listing['version']:
        _, kind, change = stream.next()
        assert kind == 'patch' and change['version'] == model['version'] + 1
        assert stream.ids.get(timeout=2) == f"{model['run']}:{change['version']}"
        changes = change.get('rows', {})
        apply(model['store'], model['keys'], changes)
        model['version'] = change['version']
        edits.append((change['version'], sorted(changes)))
        if stage == 'released':
            assert not changes.get('targets') and not changes.get('repositories'), changes
    sse = facts(model['store'])
    print(stage, 'SQL', sql, 'REST', listing['version'], identities, 'SSE', edits, sse, flush=True)
    assert sse == sql
    return sql, identities


def overlap(build, case):
    scan = ('/api/reconcile', {})
    admit = ('/api/admit-tag', dict(repo='owner/a', tag='v1.2.3'))
    older, newer = (scan, admit) if case in ('scan', 'failed', 'added', 'crossed') else (admit, scan)
    if case in ('independent', 'added'):
        newer = ('/api/admit-tag', dict(repo='owner/b', tag='v2.0.0'))
    with database() as (_, cli, env, _), patch.dict(os.environ, env), fixture(
            build, small=True, provider=HeldRead, coreci_options={'dispatch-paused': 'true'}) as fx, ExitStack() as stack:
        fx.registry['repositories'] = ['owner/a'] if case == 'added' else ['owner/a', 'owner/b']
        fx.sources['owner/a']['targets'] = ['t1']
        events, model = subscribe(fx, stack)

        fx.revisions['Fixture/Registry'] = ('a' * 40, 'b' * 40)
        fx.revisions['owner/a'] = ('1' * 40, '2' * 40)
        fx.sources['owner/a']['title'] = 'Older'
        fx.catalog['targets'][0]['image'] = 'fixture:older'
        fx.tags['owner/a'] = {'v1.2.3': '3' * 40}
        fx.entered, fx.release_tags = Event(), Event()
        fx.hold = '/repos/owner/a' if case == 'crossed' else '/repos/owner/a/tags'
        with ThreadPoolExecutor(1) as pool:
            pending = pool.submit(fx.post, *older)
            try:
                assert fx.entered.wait(5)
                fx.revisions['Fixture/Registry'] = ('c' * 40, 'd' * 40)
                fx.revisions['owner/a'] = ('4' * 40, '5' * 40)
                fx.sources['owner/a']['title'] = 'Newer'
                fx.catalog['targets'][0]['image'] = 'fixture:newer'
                if case == 'failed':
                    fx.tags['owner/a'].clear()
                elif case == 'removed':
                    fx.registry['repositories'] = ['owner/b']
                elif case in ('added', 'independent'):
                    fx.registry['repositories'] = ['owner/a', 'owner/b']
                    fx.tags['owner/b'] = {'v2.0.0': '6' * 40}
                elif case == 'historical':
                    fx.tags['owner/a']['v1.3.0'] = '7' * 40

                status, reply = fx.post(*newer)
                assert status == (404 if case == 'failed' else 200) and not pending.done(), reply
                before, ids = observe(fx, cli, events, model, 'held')
                if case == 'failed':
                    assert before[2:] == ('a', 'fixture:test', []) and not ids
                elif case in ('added', 'independent'):
                    assert before[2:4] == ('a', 'fixture:newer') and before[4][0][0] == '2.0.0'
                elif case == 'removed':
                    assert before[2:] == (None, 'fixture:newer', []) and not ids
                else:
                    assert before[:4] == ('4'*40, '5'*40, 'Newer', 'fixture:newer')
                    assert ids == (['a/1.3.0/t1'] if case == 'historical' else ['a/1.2.3/t1'])
                if case == 'crossed':
                    # The older registry lookup has yet to issue its source HEAD request.
                    fx.revisions['owner/a'] = ('8'*40, '9'*40)
                    fx.sources['owner/a']['title'] = 'Newest'
            finally:
                fx.release_tags.set()

            status, reply = pending.result(timeout=5)
            assert status == (404 if case == 'removed' else 200), reply
            stable = case in ('scan', 'admit', 'removed', 'historical')
            after, final = observe(fx, cli, events, model, 'released' if stable else 'completed')
            if case in ('scan', 'admit', 'removed'):
                assert (after, final) == (before, ids)
            if case in ('failed', 'added', 'independent'):
                assert after[:3] == ('1'*40, '2'*40, 'Older')
                assert after[3] == ('fixture:older' if case == 'failed' else 'fixture:newer')
            if case in ('added', 'independent'):
                assert after[4][1:] == before[4]
                assert json.load(fx.request('/api/dashboard/repository/owner%2Fb'))['items']
                assert any(row['name'] == 'owner/b' and row['declaration'] for row in model['store']['repositories'].values())
            if case == 'historical':
                assert after[:4] == before[:4] and after[4][1:] == before[4]
                assert final == ['a/1.2.3/t1', 'a/1.3.0/t1']
            if case == 'crossed':
                assert after[:4] == ('8'*40, '9'*40, 'Newest', 'fixture:newer')
                assert after[4] == before[4] and ids == final
            elif case != 'removed':
                assert after[4][0] == ('1.2.3', '3'*40, after[0], after[2])
            if case in ('scan', 'admit'):
                assert fx.post('/api/dispatch-paused', dict(paused=False))[0] == 200
                _, job = fx.dispatches.get(timeout=10)
                frozen = fx.plan(job)
                detail = json.load(fx.request('/api/dashboard/items/a%2F1.2.3%2Ft1'))
                assert detail['attempts'][0]['ci_commit'] == frozen['ci_commit'] == '4'*40
                assert frozen['target']['image'] == 'fixture:newer'
                print('R05 pin', frozen['ci_commit'], 'frozen request', frozen['target']['image'])


def chronological(build, scan_first):
    scan = ('/api/reconcile', {})
    admit = ('/api/admit-tag', dict(repo='owner/a', tag='v1.2.3'))
    first, second = (scan, admit) if scan_first else (admit, scan)
    with database() as (_, cli, env, _), patch.dict(os.environ, env), fixture(
            build, small=True, provider=HeldRead, coreci_options={'dispatch-paused': 'true'}) as fx, ExitStack() as stack:
        fx.registry['repositories'] = ['owner/a']
        fx.sources['owner/a']['targets'] = ['t1']
        fx.tags['owner/a'] = {}
        events, model = subscribe(fx, stack)

        def hold(operation, title, commit, tree):
            fx.entered, fx.release_tags = Event(), Event()
            stack.callback(fx.release_tags.set)
            fx.hold = '/repos/owner/a/tags'
            fx.revisions['owner/a'] = (commit * 40, tree * 40)
            fx.revisions['Fixture/Registry'] = (tree * 40, commit * 40)
            fx.catalog['targets'][0]['image'] = 'fixture:' + title.lower()
            fx.sources['owner/a']['title'] = title
            future = pool.submit(fx.post, *operation)
            assert fx.entered.wait(5)
            return future, fx.release_tags

        pool = stack.enter_context(ThreadPoolExecutor(2))
        fx.tags['owner/a']['v1.2.3'] = '3'*40
        old, unlock_old = hold(first, 'Older', '1', '2')
        new, unlock_new = hold(second, 'Newer', '4', '5')
        unlock_old.set()
        assert old.result(timeout=5)[0] == 200 and not new.done()
        before, ids = observe(fx, cli, events, model, 'older first')
        assert before[:4] == ('1'*40, '2'*40, 'Older', 'fixture:older')
        assert before[4] == [('1.2.3', '3'*40, '1'*40, 'Older')]
        unlock_new.set()
        assert new.result(timeout=5)[0] == 200
        after, final = observe(fx, cli, events, model, 'newer second')
        assert after[:4] == ('4'*40, '5'*40, 'Newer', 'fixture:newer')
        assert after[4] == before[4] and ids == final == ['a/1.2.3/t1']


class DiscoveryOrdering(unittest.TestCase):
    def test_in_order(self):
        for scan_first in (True, False):
            with self.subTest(scan_first=scan_first):
                chronological(build, scan_first)

    def test_overlap(self):
        for case in ('scan', 'admit', 'historical', 'failed', 'independent', 'added', 'removed', 'crossed'):
            with self.subTest(case=case):
                print(case, flush=True)
                overlap(build, case)


if __name__ == '__main__':
    build = Path(sys.argv.pop(1)).resolve()
    unittest.main()
