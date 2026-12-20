"""Check the distributed consumer examples independently of the daemon's row generator."""
import json
from pathlib import Path
import re
import sys

examples = Path(__file__).parents[1] / 'docs/dashboard-api'


def load(name):
    return json.loads((examples / (name+'.json')).read_text())


relations = load('rows')
keys = {name: relation['key'] for name, relation in relations.items()}
assert keys['wave_changes'] == ['event_id', 'sequence']
assert keys['rebuild_setting_changes'] == ['id']
assert keys['disabled_rebuilds'] == ['consumer_id','provider_id']
assert 'body' not in relations['documents']['fields']


def validate(data,dispatch=False):
    if 'keys' in data:
        assert data['keys'] == ({'dispatch_changes':['id']} if dispatch else keys)
    for table, records in data.get('rows', {}).items():
        for parts, columns in records:
            assert len(parts) == len(keys[table])
            values = dict(zip(keys[table],parts))
            assert values.keys().isdisjoint(columns or {})
            values.update(columns or {})
            for name, value in values.items():
                field = relations[table]['fields'][name]
                kind = field['type']
                if value is None:
                    assert field.get('nullable'), (table,name)
                elif kind == 'integer64' and isinstance(value,str):
                    assert abs(int(value)) >= 2**53 and str(int(value)) == value
                elif kind != 'json':
                    assert type(value) is {'integer':int,'integer64':int,'boolean':bool,'string':str}[kind], (table,name,value)
                    if 'enum' in field:
                        assert value in field['enum']


def frames(name):
    result = []
    for frame in (examples / (name+'.sse')).read_text().strip().split('\n\n'):
        fields = dict(line.split(': ',1) for line in frame.splitlines())
        data = json.loads(fields['data'])
        kind = fields['event']
        if kind == 'caught-up':
            assert type(data) is str and 'id' not in fields
        else:
            assert fields['id'] == 'r1:'+str(data['version'])
            validate(data)
        result.append((kind,data))
    return result


live = frames('live')
assert live[0][0] == 'snapshot' and live[0][1]['run'] == 'r1'
assert [v['version'] for _,v in live] == list(range(8,19))
assert frames('resume') == live[1:] + [('caught-up','r1:18')]
assert live[0][1]['timing_seconds'] == dict(batch=37,unclaimed=321,execution=432,writer_grace=2,poll=900,retention=604800)
assert not set(live[0][1]['waves']['2']) & {'dispatch','sequence','held','changed_at','changed_by'}
assert live[1][1]['waves']['2']['dispatch'] == 'paused'
assert live[2][1]['waves']['2']['sequence'] == 2
assert live[3][1]['failures']['1'] == {'attention':True,'superseded_by':''}
assert 'state_changes' not in live[5][1]['waves']['2']
assert live[6][1]['failures']['1']['attention'] is False
assert live[8][1]['actions']['1'] == [] and live[8][1]['failures']['1'] is None
assert 'timing_seconds' not in live[8][1]

commands = set()
for filename in ('build','mixed','settings','restore','terminal','writer'):
    data = load(filename)
    if 'after' in data:
        validate(data['after'])
    for path,read in data.get('reads',{}).items():
        if isinstance(read['response'],dict):
            validate(read['response'],path=='/api/dispatch-changes')
    for exchange in data['commands']:
        commands.add(exchange['path'])
        assert exchange['method'] == 'POST'
        status, response = exchange['status'], exchange['response']
        assert response['error'] is (status >= 400) and type(response['message']) is str
        if status >= 400:
            assert type(response['code']) is str and response['message']
        if exchange['path'] == '/api/wave-dispatch' and status in (200,409):
            assert response['dispatch'] in ('active','paused','canceled') and type(response['sequence']) is int
        if filename == 'writer' and exchange['path'] == '/api/retry' and status == 200:
            assert response['plan_disposition'] == 'retry'

assert commands == {'/api/'+name for name in ('wave-dispatch','acknowledge','dispatch-paused','retry','rebuild',
                                               'downstream-rebuilds','automatic-rebuild','admit-tag','reconcile','restore')}
assert len(load('settings')['after']['rows']['rebuild_setting_changes']) == 4
actors = {w['restore_id']:w['started_by'] for w in load('restore')['after']['waves'].values() if w['kind']=='restore'}
assert actors == {1:'Fixture',2:'Second',3:'Second'}
assert [entry['result'] for _,entry in load('mixed')['reads']['/api/publications/1']['response']['rows']['publication_items']] == ['rejected','published']

for name in ('late','shared'):
    history = load(name)
    validate(history['snapshot'])
    current = history['snapshot']['version']
    for patch in history['patches']:
        current += 1
        assert patch['version'] == current
        validate(patch)
assert any(len(t['waves']) == 2 for t in load('shared')['snapshot']['tries'])
late = load('late')
writer = {}
for patch in late['patches']:
    for pk,columns in patch.get('rows',{}).get('attempts',[]):
        if pk == [2]:
            writer.update(columns)
    if patch['version'] == late['fixed_version']:
        assert writer['outcome'] is None and writer['completed_at'] and not writer['settled']
        assert writer['run_id'] == '9007199254740994'
assert writer['outcome'] == 'published' and writer['settled']

# Optional raw capture directory uses the distributed example names before anonymization.
if len(sys.argv) > 1:
    names = ('build','mixed','settings','restore','writer','terminal','late','shared')
    for number, example in enumerate(names,1):
        content = (Path(sys.argv[1])/(example+'.json')).read_text()
        content = re.sub('[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}',f'00000000-0000-4000-8000-{number:012d}',content)
        original = json.loads(content)
        if example != 'mixed':
            model = original['stream'][0]['data'] if example == 'build' else original.get('after',original.get('snapshot'))
            original = json.loads(content.replace(model['run'],f'r{number}'))
        if example == 'build':
            stream = original.pop('stream')
            resume = original.pop('resume')
            original['last_event_id'] = resume['last_event_id']
            for name,events in [('live',stream),('resume',resume['events'])]:
                assert [(e['event'],e['data']) for e in events] == frames(name)
                for e in events:
                    if e['event'] != 'caught-up':
                        assert e['id'] == 'r1:'+str(e['data']['version'])
        assert original == load(example), example
print('Validated the row dictionary, ten operator paths, eight fixtures and two event sequences')
