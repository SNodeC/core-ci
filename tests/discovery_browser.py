"""Drive a requested dashboard asset directory against an isolated core-ci binary."""
from contextlib import contextmanager, ExitStack
from pathlib import Path
from unittest.mock import patch
from urllib.request import urlopen
import json
import os
import subprocess
import sys
import time

from websockets.sync.client import connect
from database import database, eventually
from dashboard.fixture import fixture


@contextmanager
def chrome(fx):
    profile = fx.work / 'chrome'
    with ExitStack() as stack:
        process = subprocess.Popen(['google-chrome', '--headless', '--disable-background-networking',
            '--ignore-certificate-errors', '--remote-debugging-port=0', f'--user-data-dir={profile}',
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
                answer = json.loads(ws.recv(timeout=8))
            assert 'error' not in answer, answer

            return answer['result']

        def evaluate(expression):
            result = command('Runtime.evaluate', expression=expression, returnByValue=True)
            assert 'exceptionDetails' not in result, result
            return result['result'].get('value')

        command('Network.enable')
        command('Page.navigate', url=fx.app + '/')
        yield command, evaluate


def run(build, assets, binary):
    options = {'dashboard-assets': str(assets)}
    with database() as (_, _, env, _), patch.dict(os.environ, env), fixture(
            build, small=True, executable=binary, coreci_options=options) as fx, chrome(fx) as (command, js):
        def wait(expr):
            assert eventually(lambda: js(expr)), expr

        def resume():
            js("window.onpageshow({persisted:true}); window.resumeFrame=false; "
               "events.addEventListener('caught-up',()=>{window.resumeFrame=true},{once:true})")
            wait("window.resumeFrame===true")

        wait('document.querySelector("#connection")?.innerText.includes("Recovering")')
        button = 'document.querySelector(\'#acts [data-key="reconcile"] button\')'
        assert js(button + '.disabled')
        resume()
        assert js(button + '.disabled') and 'Recovering' in js('document.querySelector("#connection").innerText')
        fx.tags['owner/a'] = {'v1.0.0': '1' * 40}
        fx.ready()
        wait(button + ' && !' + button + '.disabled')
        run_id, build_request = fx.dispatches.get(timeout=5)
        fx.sources['owner/b']['releases'] = 'BAD'
        fx.release.clear()
        js(button + '.click()')
        wait(button + '.disabled && ' + button + '.title.includes("Submitting")')
        fx.release.set()
        warning = 'document.querySelector("#hlRest").innerText.includes("Repository discovery failed")'
        wait(warning)
        assert js('document.querySelector("#connection").innerText') == 'Live'
        assert not js(button + '.disabled')
        wait('document.querySelector("#toast").innerText.includes("Reconcile") && !document.querySelector("#toast").innerText.includes("Submitting")')
        clock = js('document.querySelector("#hclock").title')
        wait('document.querySelector("#hclock").title !== ' + json.dumps(clock))

        assert 'Building' not in js('document.querySelector("#lanes").innerText')
        assert fx.callback(build_request, 'claim', run_id=run_id, run_attempt=1, attempt=build_request['attempt']).status == 200
        wait('document.querySelector("#lanes").innerText.includes("Building")')
        assert js(warning)

        command('Page.reload', ignoreCache=True)
        wait('!!document.querySelector("#hlRest") && ' + warning + ' && !' + button + '.disabled')
        resume()
        wait('document.querySelector("#connection").innerText==="Live" && ' + warning)
        js("window.preGap=events; events.dispatchEvent(new MessageEvent('patch',"
           "{data:JSON.stringify({version:Number(snapshot.version)+2}),lastEventId:'missed'}))")
        wait('events!==window.preGap && document.querySelector("#connection").innerText==="Live" && ' + warning)
        command('Network.emulateNetworkConditions', offline=True, latency=0, downloadThroughput=0, uploadThroughput=0)
        js('window.onpageshow({persisted:true})')
        wait('document.querySelector(".live.stale") && ' + button + '.disabled')
        frozen = js('currentTime()')
        time.sleep(1.1)
        assert js('currentTime()') == frozen
        command('Network.emulateNetworkConditions', offline=False, latency=0, downloadThroughput=-1, uploadThroughput=-1)
        js('window.onpageshow({persisted:true})')
        wait('document.querySelector("#connection").innerText==="Live" && !' + button + '.disabled')
        assert js(warning)
        fx.sources['owner/b']['releases'] = '>=1,<9'
        js(button + '.click()')
        wait('!' + warning + ' && !' + button + '.disabled && document.querySelector("#toast").innerText.includes("Reconciled")')

        js('location.hash="#/wave/1"')
        wait('!document.querySelector("#timeline").hidden')
        js('document.querySelector("#tl-time").value=localDate(snapshot.waves[1].at); document.querySelector("#tl-time").onchange()')
        wait('document.querySelector("#connection").innerText==="Playback"')
        assert js('[...document.querySelectorAll("#acts button")].every(b=>b.disabled && b.title.includes("Playback"))')


if __name__ == '__main__':
    run(Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve(), sys.argv[3])
    print('Browser discovery, live build and clock, reconnect, recovery and playback passed')
