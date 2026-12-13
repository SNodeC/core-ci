"""Measure actual compressed HTTP/SSE and browser navigation on a private production restore."""
import base64
from collections import Counter
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import zlib
from unittest.mock import patch
from cryptography import x509
from cryptography.hazmat.primitives import serialization

sys.path[:0] = [str(Path(__file__).parent), str(Path(__file__).parent / 'dashboard')]
from database import database
from fixture import Provider, fixture


class RetainedCatalog(Provider):
    # This measurement keeps discovery pending for the full browser walk.
    # Only fixture teardown releases it. Never send the synthetic registry.
    def do_GET(self):
        if self.path.split("?", 1)[0].endswith("/registry.json"):
            self.server.state.requested.set()
            self.server.state.release.wait()
        else:
            super().do_GET()


def measure(build, dump, output, largest=None):
    with database() as (_, cli, environment, _), patch.dict(os.environ, environment):
        with dump.open('rb') as source:
            subprocess.run([*cli, 'probe'], stdin=source, check=True)
        with fixture(build, small=True, provider=RetainedCatalog) as fx:
            # Keep declaration discovery pending: the stored production catalog is authoritative.
            assert fx.request('/').status == 200
            response = fx.request('/events', headers={'Accept-Encoding': 'gzip'})
            inflater, encoded, raw = zlib.decompressobj(31), b'', b''
            while b'\n\n' not in raw:
                part = response.read1(65536)
                encoded += part
                raw += inflater.decompress(part)
            response.close()
            snapshot = json.loads(raw.split(b'data: ', 1)[1].split(b'\n', 1)[0])
            assert not snapshot['rows'].get('artifact_splits') and not snapshot['rows'].get('inventory')
            assert all(not w['running'] for w in snapshot['waves'].values())
            wave = max(snapshot['waves'].values(), key=lambda w: len(w['attempts']))['id']
            compressed = fx.request('/api/waves/' + str(wave), headers={'Accept-Encoding': 'gzip'}).read()
            piece = zlib.decompress(compressed, 31)
            report = {'snapshot_sse': {'raw_bytes': len(raw), 'gzip_bytes': len(encoded)},
                      'settled_piece': {'wave': wave, 'raw_bytes': len(piece), 'gzip_bytes': len(compressed)}}
            # Compare the operator projection with the daemon's authoritative item classification.
            items = {item["id"]: item for item in fx.status()["items"]}
            identities = subprocess.check_output([*cli, "probe", "-e",
                "SELECT i.id,CONCAT(p.name,'/',r.version,'/',t.name) FROM items i JOIN releases r "
                "ON r.id=i.release_id JOIN packages p ON p.id=r.package_id JOIN targets t ON t.id=i.target_id"], text=True)
            expected, counts = {}, Counter()
            for row in identities.splitlines():
                key, name = row.split("\t")
                item = items[name]
                if item["stage"] in ("failed", "blocked", "publication failed"):
                    expected[key] = {"attention": item["attention"], "superseded_by": item.get("superseded_by", "")}
                    counts[item["stage"], item["attention"], item["acknowledged"], bool(item.get("superseded_by"))] += 1
            assert snapshot["failures"] == expected
            report["problems"] = [dict(stage=s, attention=a, acknowledged=k, superseded=r, count=n)
                                  for (s, a, k, r), n in sorted(counts.items())]
            if largest:
                modeled = {**snapshot, **json.loads(largest.read_text())}
                frame = ('event: snapshot\ndata: ' + json.dumps(modeled, ensure_ascii=False, sort_keys=True, separators=(',', ':')) + '\nid: ' + snapshot['run'] + ':' + str(snapshot['version']) + '\n\n').encode()
                compressor = zlib.compressobj(6, zlib.DEFLATED, 31)
                wire = compressor.compress(frame) + compressor.flush(zlib.Z_SYNC_FLUSH)
                report['largest_treated_running_sse'] = {'raw_bytes': len(frame), 'gzip_bytes': len(wire)}
                assert len(wire) <= 1_000_000
            assert len(encoded) <= 1_000_000 and len(compressed) <= 5_000_000
            key = subprocess.check_output([*cli, 'probe', '-e', "SELECT CONCAT(p.name,'/',r.version,'/',t.name) FROM items i JOIN releases r ON r.id=i.release_id JOIN packages p ON p.id=r.package_id JOIN targets t ON t.id=i.target_id WHERE p.name='core-ci' AND r.version='2.2.1' LIMIT 1"], text=True).strip()
            publication = subprocess.check_output([*cli, 'probe', '-e', 'SELECT MAX(id) FROM publications'], text=True).strip()
            certificate = x509.load_pem_x509_certificate(fx.cert.read_bytes()).public_key().public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
            subprocess.run(['node', str(Path(__file__).parent / 'dashboard/browser.mjs'), fx.app, str(fx.work / 'chrome'), str(output), key, publication, str(wave), base64.b64encode(hashlib.sha256(certificate).digest()).decode(), 'measure'], check=True, timeout=75)
            (output / 'transport-measurements.json').write_text(json.dumps(report, indent=2) + '\n')
            print(json.dumps(report))


if __name__ == '__main__':
    output = Path(sys.argv[3]); output.mkdir(parents=True, exist_ok=True)
    measure(sys.argv[1], Path(sys.argv[2]), output, Path(sys.argv[4]) if len(sys.argv)>4 else None)
