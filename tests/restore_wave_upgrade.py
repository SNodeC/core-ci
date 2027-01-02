"""Preserve recorded restore targets and republication causes when upgrading schema 25 to 31."""
import json
import os
import subprocess
from unittest.mock import patch

from database import database, eventually
from fixture import fixture
from scheduler_http import finish_build, publication_fields


def check(build):
    with database() as (_, cli, environment, _), patch.dict(os.environ, environment), fixture(build, small=True, virtual_clock=True) as fx:
        def sql(statement):
            return subprocess.check_output([*cli, 'probe', '-e', statement], text=True).strip()

        fx.sources['owner/a']['targets'] = ['t1']
        fx.ready()
        publications = []
        for version in [1, 2]:
            assert fx.webhook('owner/a', f'v{version}.0.0') == 200
            run, request = fx.dispatches.get(timeout=12)
            finish_build(fx, run, request)
            run, publication = fx.dispatches.get(timeout=12)
            assert fx.callback(publication, 'report', **publication_fields(fx, publication, run)).status == 200
            fx.runs[run].update(status='completed', conclusion='success')
            publications.append(publication)
        assert fx.request('/').status == 200
        assert fx.post('/api/restore', {'target': publications[0]['publication_id']})[0] == 200
        run, restore = fx.dispatches.get(timeout=12)
        owner = dict(attempt=int(restore['attempt']), run_id=run, run_attempt=1)
        assert fx.callback(restore, 'claim', **owner).status == 200
        assert fx.callback(restore, 'report', **owner, status='finished', outcome='restored', **fx.plan(restore)).status == 200
        fx.runs[run].update(status='completed', conclusion='success')
        assert fx.post('/api/dispatch-paused', {'paused': False})[0] == 200
        run, republication = fx.dispatches.get(timeout=12)
        assert fx.callback(republication, 'report', **publication_fields(fx, republication, run)).status == 200
        fx.runs[run].update(status='completed', conclusion='success')
        assert eventually(lambda: not fx.status()['slots'])
        epoch = sql('SELECT epoch FROM control')
        fx.process.terminate()
        fx.process.wait(timeout=10)
        # Recreate schema 25 by removing only facts its contract did not record.
        sql('ALTER TABLE requests ADD COLUMN event_id BIGINT UNSIGNED REFERENCES wave_events(id); '
            'UPDATE requests r JOIN attempts a ON a.document_id=r.document_id AND a.number=1 SET r.event_id=a.event_id; '
            'ALTER TABLE frozen_bindings ADD COLUMN triggered_refresh BOOLEAN NOT NULL DEFAULT FALSE; '
            'DROP TABLE wave_changes,attempt_parents,item_pending_parents,pass_events,item_state_change_parents,prerequisite_selection_parents')
        for table, field in [('attempts', 'event_id'), ('publications', 'pending_event_id'),
                ('item_state_changes', 'event_id'), ('prerequisite_selections', 'event_id'),
                ('writer_state_changes', 'event_id'), ('writer_state_changes', 'attempt_id'),
                ('availability_changes', 'attempt_id'), ('wave_events', 'restore_document_id')]:
            key = sql("SELECT constraint_name FROM information_schema.key_column_usage "
                      f"WHERE table_schema=DATABASE() AND table_name='{table}' AND column_name='{field}' "
                      'AND referenced_table_name IS NOT NULL')
            sql(f'ALTER TABLE {table} DROP FOREIGN KEY `{key}`, DROP COLUMN {field}')
        sql("ALTER TABLE attempts DROP COLUMN final_pass; ALTER TABLE publication_items DROP COLUMN first_publication; "
            "DELETE FROM wave_events WHERE kind='restore'; ALTER TABLE wave_events DROP FOREIGN KEY fk_wave_repeated_attempt; "
            "ALTER TABLE wave_events DROP COLUMN repeated_attempt_id, DROP COLUMN started_by, "
            "MODIFY kind ENUM('admission','catalog or registration change','publication repair') NOT NULL; "
            'UPDATE control SET version=25')
        fx.restart()
        assert eventually(lambda: fx.status()['discovery_ready'])
        assert sql('SELECT epoch FROM control WHERE version=31') == epoch
        assert sql("SELECT COUNT(*) FROM information_schema.key_column_usage WHERE table_schema=DATABASE() "
                   "AND table_name IN ('attempt_parents','item_pending_parents','pass_events','item_state_change_parents','prerequisite_selection_parents') AND referenced_table_name IS NOT NULL") == '10'
        assert sql("SELECT COUNT(*) FROM information_schema.key_column_usage WHERE table_schema=DATABASE() "
                   "AND table_name='attempts' AND column_name='event_id' AND referenced_table_name='wave_events'") == '1'
        event, at, operator, document = sql("SELECT id,at,started_by,restore_document_id FROM wave_events WHERE kind='restore'").split('\t')
        assert [at, operator] == ['NULL', 'NULL']  # Neither fact existed in schema 25.
        assert sql(f'SELECT event_id FROM attempts WHERE document_id={document}') == event
        assert sql('SELECT COUNT(*) FROM attempt_parents p JOIN attempts a ON a.id=p.parent_attempt_id '
                   "JOIN documents d ON d.id=a.document_id WHERE d.kind='restore'") == '1'
        assert sql("SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=DATABASE() AND column_name IN ('cause','pending_cause')") == '0'
        piece = json.load(fx.request('/api/waves/' + event))
        kinds = {row['kind'] for _, row in piece['rows']['documents']}
        assert kinds == {'restore', 'publish'}, kinds
        assert len(piece['rows']['attempts']) == 2
        assert len(piece['rows']['attempt_parents']) == 1
        assert len(piece['rows']['availability_changes']) == 2
        assert all(row['attempt_id'] is not None for _, row in piece['rows']['availability_changes'])
        assert len(piece['rows']['writer_state_changes']) >= 3
        print('Recorded schema-25 restore and republication upgraded into one restore wave; unknown time/operator preserved')
