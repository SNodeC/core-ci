"""Drive a requested dashboard asset directory against an isolated core-ci binary."""
from contextlib import contextmanager, ExitStack
from pathlib import Path
from unittest.mock import patch
from urllib.request import urlopen
import base64
import hashlib
import json
import os
import subprocess
import sys
import time

from cryptography import x509
from cryptography.hazmat.primitives import serialization
from websockets.sync.client import connect
from database import database, eventually
from dashboard.fixture import fixture


@contextmanager
def chrome(fx):
    profile = fx.work / 'chrome'
    public = x509.load_pem_x509_certificate(fx.cert.read_bytes()).public_key()
    key = public.public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
    pin = base64.b64encode(hashlib.sha256(key).digest()).decode()
    with ExitStack() as stack:
        process = subprocess.Popen(['google-chrome', '--headless', '--disable-background-networking',
            '--ignore-certificate-errors-spki-list=' + pin, '--remote-debugging-port=0', f'--user-data-dir={profile}',
            'about:blank'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        stack.callback(process.wait, 6)
        stack.callback(process.terminate)
        portfile = profile / 'DevToolsActivePort'
        assert eventually(portfile.exists)
        port = portfile.read_text().splitlines()[0]
        pages = json.load(urlopen(f'http://127.0.0.1:{port}/json/list'))
        ws = stack.enter_context(connect(next(p['webSocketDebuggerUrl'] for p in pages if p['type'] == 'page')))
        sequence = 0

        def command(method, **params):
            nonlocal sequence
            sequence += 1
            ws.send(json.dumps(dict(id=sequence, method=method, params=params)))
            answer = json.loads(ws.recv(timeout=8))
            while answer.get('id') != sequence:
                assert answer.get('method') != 'Runtime.exceptionThrown', answer
                answer = json.loads(ws.recv(timeout=8))
            assert 'error' not in answer, answer

            return answer['result']

        def evaluate(expression):
            result = command('Runtime.evaluate', expression=expression, returnByValue=True)
            assert 'exceptionDetails' not in result, result
            return result['result'].get('value')

        command('Network.enable')
        command('Runtime.enable')
        command('Page.navigate', url=fx.app + '/')
        yield command, evaluate


def run(build, assets, binary):
    options = {'dashboard-assets': str(assets)}
    with database() as (_, _, env, _), patch.dict(os.environ, env), fixture(
            build, small=True, executable=binary, coreci_options=options) as fx, chrome(fx) as (command, js):
        def wait(expr):
            assert eventually(lambda: js(expr)), expr

        def resume():
            js('window.before=client.generation; connect(); void 0')
            wait("transport==='live' && client.generation===before")

        button = "document.querySelector('[data-act=reconcile]')"
        enabled = button + "?.getAttribute('aria-disabled')===null && !pendingView"

        def reconcile():
            wait(enabled)
            js(button + '.click()')
            wait('dialog.open')
            js("document.querySelector('dialog [data-act=confirm]').click()")

        wait("typeof M!=='undefined' && M?.run && sessionLabel()==='recovering'")
        js("location.hash='controls'")
        wait(button + "?.ariaDisabled==='true'")
        resume()
        assert js(button + ".ariaDisabled==='true' && sessionLabel()==='recovering'")
        fx.tags['owner/a'] = {'v1.0.0': '1' * 40}
        fx.ready()
        wait(enabled)
        run_id, build_request = fx.dispatches.get(timeout=5)
        fx.sources['owner/b']['releases'] = 'BAD'
        fx.release.clear()
        reconcile()
        wait("pendingCommand && document.querySelector('dialog [data-act=confirm]').disabled")
        fx.release.set()
        warning = "document.querySelector('#banner')?.innerText.includes('Repository discovery failed')"
        wait(warning)
        assert js("sessionLabel()==='live'")
        wait(enabled)
        wait("commands[0]?.status===503 && !pendingCommand && $('#toast').innerText.includes('Reconcile')")
        clock = js('displayTime()')
        wait(f'displayTime()>{clock}')
        js("location.hash='slots'")
        wait("page==='slots' && capacityNow().length && !capacityNow()[0].claimed_at")
        assert fx.callback(build_request, 'claim', run_id=run_id, run_attempt=1, attempt=build_request['attempt']).status == 200
        wait("capacityNow()[0].claimed_at && $('main').innerText.includes('Executing')")
        assert js(warning)

        js("location.hash='controls'")
        wait(enabled)
        start = js('performance.timeOrigin')
        command('Page.reload', ignoreCache=True)
        wait(f"performance.timeOrigin!=={start} && " + warning + ' && ' + enabled)
        resume()
        assert js(warning)
        # Deliver a broken suffix to the live fetch reader and require a replacement snapshot.
        js("""window.before=client.generation; window.sendOriginal=receive;
              receive=chunk=>{receive=sendOriginal;return sendOriginal('event: patch\\nid: missed\\ndata: {"version":999999}\\n\\n')};
              connect(); void 0""")
        wait("client.generation>before && transport==='live' && " + warning)
        command('Network.emulateNetworkConditions', offline=True, latency=0, downloadThroughput=0, uploadThroughput=0)
        js("connect(); void 0")
        wait("transport!=='live' && " + button + ".ariaDisabled==='true'")
        frozen = js('displayTime()')
        time.sleep(1.1)
        assert js('displayTime()') == frozen
        command('Network.emulateNetworkConditions', offline=False, latency=0, downloadThroughput=-1, uploadThroughput=-1)
        resume()
        wait(enabled)
        assert js(warning)
        fx.sources['owner/b']['releases'] = '>=1,<9'
        reconcile()
        wait("!M.load_error && !pendingCommand && commands[0].status===200 && $('#toast').innerText.includes('Reconciled')")
        assert not js(warning)
        js("location.hash='wave/1/play'")
        wait("playback?.ticks?.length && $('main').innerText.includes('Read-only playback')")
        assert js("commandBlock().includes('Playback') && !document.querySelector('main [data-act^=wave]') && commands.length===1")


if __name__ == '__main__':
    run(Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve(), sys.argv[3])
    print('Browser discovery, live build and clock, reconnect, recovery and playback passed')
