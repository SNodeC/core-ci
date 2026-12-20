"""One local transfer sample per workload and encoding, always using the isolated fixture."""
from contextlib import ExitStack
import json
from pathlib import Path
import os
import sys
from time import perf_counter_ns as now
import zlib

from dashboard_contract import local, eventually, snapshot


def frame(stream, decoder, kind):
    received = bytearray()
    size = 0
    while b'\n\n' not in received:
        block = stream.read1(65536)
        assert block
        size += len(block)
        received.extend(decoder.decompress(block) if decoder else block)
    end = now()
    assert received.startswith(b'event: ' + kind.encode() + b'\ndata: '), received[:80]
    payload = received.splitlines()[1][6:]
    start = now()
    model = json.loads(payload)
    stats = dict(encoded=size, frame=len(received), json=len(payload), parse_ns=now()-start)
    return end, model, stats


def measure(fx, label):
    sample = {'tier': label}
    with ExitStack() as stack:
        streams = {}
        for encoding, bits in [('identity',0),('gzip',31),('deflate',15)]:
            start = now()
            stream = stack.enter_context(fx.request('/events', headers={'Accept-Encoding':encoding}))
            decoder = zlib.decompressobj(bits) if bits else None
            end, model, result = frame(stream, decoder, 'snapshot')
            result['request_ns'] = end-start
            if encoding == 'identity' and os.getenv('CORECI_COST_SAMPLES'):
                directory = Path(os.environ['CORECI_COST_SAMPLES'])
                (directory / (label+'.json')).write_text(json.dumps(model,separators=(',',':'),ensure_ascii=False))
            assert stream.headers.get('Content-Encoding','identity') == encoding
            assert all(not w['running'] for w in model['waves'].values())
            streams[encoding] = stream, decoder
            sample[encoding] = {'snapshot': result}
        sample.update(tries=len(model['tries']),waves=len(model['waves']),
                      audits=len(model['rows'].get('rebuild_setting_changes',[])))
        start = now()
        detail = fx.request('/api/builds/1').read()
        sample.update(detail_ns=now()-start,detail_bytes=len(detail))
        desired = not fx.status()['paused']
        start = now()
        status, response = fx.post('/api/dispatch-paused',{'paused':desired})
        sample['command_ns'] = now()-start
        assert status == 200 and not response['error']
        for encoding, (stream, decoder) in streams.items():
            end, change, result = frame(stream, decoder, 'patch')
            assert 'dispatch_changes' in change['rows']
            result['received_ns'] = end-start
            sample[encoding]['patch'] = result
        sample['daemon_rss_kib'] = int(next(s.split()[1] for s in Path(
            '/proc',str(fx.process.pid),'status').read_text().splitlines() if s.startswith('VmRSS:')))
        sample['allocated_data_index_bytes'] = fx.sql(
            'SELECT SUM(data_length),SUM(index_length) FROM information_schema.tables WHERE table_schema=DATABASE()').split()
        print(json.dumps(sample),flush=True)


def check(build):
    with local(build) as fx:
        assert fx.webhook('owner/a') == 200
        run, task = fx.dispatches.get(timeout=12)
        who = dict(attempt=1,run_id=run,run_attempt=1)
        assert fx.callback(task,'claim',**who).status == 200
        assert fx.callback(task,'report',**who,status='finished',outcome='failed',reason='sample').status == 200
        fx.runs[run].update(status='completed',conclusion='failure')
        assert eventually(lambda: all(not w['running'] for w in snapshot(fx)['waves'].values()))
        measure(fx, 'base')
        stages = [
            ('attempts', "INSERT INTO attempts(document_id,number,run_state,dispatch_state,dispatched_at,poll_at,"
             "completed_at,settled,outcome,reason,event_id) SELECT 1,seq+1,'completed','sent',1,1,1,1,'failed','sample',2 "
             "FROM seq_1_to_1000; UPDATE items SET attempt_id=1001"),
            ('waves', "INSERT INTO wave_events(kind,at,settled_at) SELECT 'catalog or registration change',1,1 FROM seq_1_to_1000"),
            ('audit', "INSERT INTO rebuild_setting_changes(provider_id,enabled,changed_by,changed_at) "
             "SELECT 1,seq%2,'operator',1800000000+seq FROM seq_1_to_1000")]
        if not fx.sql("SHOW COLUMNS FROM wave_events LIKE 'settled_at'"):
            stages = [stages[0], ('waves', "INSERT INTO wave_events(kind,at) "
                                   "SELECT 'catalog or registration change',1 FROM seq_1_to_1000")]
        for label, statement in stages:
            fx.process.terminate()
            fx.process.wait(timeout=10)
            fx.sql(statement)
            fx.restart()
            assert eventually(lambda: fx.status()['discovery_ready'])
            assert fx.request('/').status == 200
            measure(fx, label)


if __name__ == '__main__':
    check(Path(sys.argv[1]))
