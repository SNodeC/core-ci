"""Operator requests against the real daemon and a disposable GitHub/DB fixture."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from pathlib import Path
from queue import Queue
from threading import Event
from unittest.mock import patch
from urllib.parse import urlsplit
import json
import os
import subprocess
import sys

from database import database
from dashboard.fixture import Provider, fixture


class DiscoveryProvider(Provider):
    def do_GET(self):
        state = self.server.state
        path = urlsplit(self.path).path
        if path.endswith('/contents/ci/registry.json') and getattr(state, 'gates', None) and not state.gates.empty():
            entered, release, fails = state.gates.get_nowait()
            entered.set()
            assert release.wait(10)
            if fails:
                self.respond(503, {'error': 'upstream-body-must-stay-private'})
            else:
                super().do_GET()
        elif path == getattr(state, 'disconnect_path', None):
            self.close_connection = True
        elif path == getattr(state, 'bad_response_path', None):
            self.respond(200, 'upstream-body-must-stay-private')
        else:
            super().do_GET()


def overlapping(fx, first_fails):
    fx.gates = Queue()
    with ThreadPoolExecutor(2) as clients, ExitStack() as cleanup:
        gates = [(Event(), Event(), fails) for fails in (first_fails, not first_fails)]
        for gate in gates:
            fx.gates.put(gate)
            cleanup.callback(gate[1].set)
        a = clients.submit(fx.post, '/api/reconcile', {})
        assert gates[0][0].wait(5)
        b = clients.submit(fx.post, '/api/reconcile', {})
        push = dict(ref='refs/heads/main', deleted=False, repository=dict(full_name='Fixture/Registry', default_branch='main'))
        assert fx.push(push, f'queued-{first_fails}') == 202
        gates[0][1].set()
        assert gates[1][0].wait(5)
        status, data = a.result(timeout=3)
        assert status == (503 if first_fails else 200), (status, data)
        if first_fails:
            assert 'HTTP 503' in data['message'] and 'upstream-body' not in data['message']
        assert not b.done()
        gates[1][1].set()
        status, data = b.result(timeout=5)
        assert status == (200 if first_fails else 503), (status, data)
        if not first_fails:
            assert 'HTTP 503' in data['message'] and 'upstream-body' not in data['message']


def run(build):
    with database() as (_, cli, env, _), patch.dict(os.environ, env), fixture(
            build, small=True, provider=DiscoveryProvider, coreci_options={'dispatch-paused': 'true'}) as fx:
        fx.tags["owner/b"] = {"v1.0.0": "7" * 40}
        fx.sources["owner/b"]["targets"].append("new-target")
        fx.ready()
        assert fx.request('/').status == 200
        for fails in (True, False):
            overlapping(fx, fails)

        def admit(tag, repo='owner/a'):
            return fx.post('/api/admit-tag', dict(repo=repo, tag=tag))

        def rows(query):
            return subprocess.check_output(cli + ['probe', '-e', query], text=True).splitlines()

        fx.disconnect_path = '/repos/owner/b'
        fx.revisions['owner/a'] = ('d' * 40, 'e' * 40)
        fx.sources['owner/a']['title'] = 'Changed packaging'
        fx.tags['owner/a'] = {**{f'other-{i}': '1' * 40 for i in range(100)}, 'v1.4.0': 'f' * 40}
        status, reply = fx.post('/api/reconcile', {})
        assert status == 503 and '/repos/owner/b: HTTP 0' in reply['message'], (status, reply)
        assert rows("SELECT ci_tree FROM repositories WHERE name='owner/a'") != ['e' * 40]
        assert admit('v1.4.0')[0] == 200
        assert ('/repos/owner/a/tags', 2) in fx.page_requests
        query = "SELECT source_commit,admitted_by,declaration FROM releases WHERE version='1.4.0'"
        pinned, = rows(query)
        commit, actor, data = pinned.split('\t')
        decl = json.loads(data)
        assert (commit, actor, decl['ci_commit'], decl['tree'], decl['title']) == (
            'f' * 40, fx.subject, 'd' * 40, 'e' * 40, 'Changed packaging')
        assert len(rows("SELECT id FROM items WHERE release_id=(SELECT id FROM releases WHERE version='1.4.0')")) == 2
        assert rows("SELECT name FROM repositories WHERE declaration IS NOT NULL ORDER BY name") == fx.registry['repositories']
        assert admit('v1.4.0')[0] == 200 and rows(query) == [pinned]
        fx.tags['owner/a']['v1.4.0'] = 'a' * 40
        assert admit('v1.4.0')[0] == 409 and rows(query) == [pinned]
        assert admit('v1.0.9')[0] == 404
        assert admit('check/v1.4.0')[0] == 400
        assert admit('v1.4.0', 'invalid')[0] == 400
        assert admit('v1.4.0', 'owner/absent')[0] == 404
        fx.foreign_links.add('/repos/owner/a/tags')
        assert admit('v1.4.0')[0] == 503
        fx.foreign_links.clear()
        fx.bad_response_path = '/repos/owner/a/tags'
        status, reply = admit('v1.0.9')
        assert status == 503 and 'upstream-body' not in reply['message']
        fx.bad_response_path = None
        fx.catalog['targets'].append(dict(fx.catalog['targets'][0], id='new-target'))
        fx.registry['repositories'].append('owner/new')
        fx.sources['owner/new'] = dict(fx.sources['owner/a'], package='new')
        fx.tags['owner/new'] = {'v1.0.1': '9' * 40, 'v1.0.2': '8' * 40}
        assert admit('v1.0.1', 'owner/new')[0] == 200
        assert rows("SELECT version FROM releases JOIN packages ON packages.id=package_id WHERE packages.name='new'") == ['1.0.1']
        assert rows("SELECT p.name FROM items i JOIN releases r ON r.id=i.release_id JOIN packages p ON p.id=r.package_id "
                    "JOIN targets t ON t.id=i.target_id WHERE t.name='new-target'") == ['b']
        fx.revisions['owner/a'] = ('6' * 40, 'e' * 40)
        fx.tags['owner/a']['v1.5.0'] = '3' * 40
        assert admit('v1.5.0')[0] == 200
        assert rows("SELECT JSON_UNQUOTE(JSON_EXTRACT(declaration,'$.ci_commit')) FROM releases WHERE version='1.5.0'") == ['6' * 40]
        fx.catalog['targets'][0]['family'] = 'bad'
        assert admit('v1.4.0')[0] == 503


if __name__ == '__main__':
    run(Path(sys.argv[1]).resolve())
    print('Reconcile overlap and scoped admission passed')
