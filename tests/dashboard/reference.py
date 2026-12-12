"""Render the owner's unchanged six-page HTML with the dashboard's local font."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import re
import subprocess
import sys
import threading

root = Path(__file__).resolve().parents[2]
reference = (root / 'docs/dashboard/entity-pages-reference.html').read_text()
# These are test-rendering substitutions only: omit the mockup toolbar and resolve
# the reference's Geist face locally. The committed owner reference is unchanged.
reference = re.sub(r'<link[^>]+(?:fonts.googleapis|fonts.gstatic)[^>]+>', '', reference)
reference = reference.replace('</head>', '<style>@font-face{font-family:Geist;src:url(/geist.woff2);font-weight:100 900}.mock{display:none!important}</style></head>')


class Reference(BaseHTTPRequestHandler):
    def do_GET(self):
        data = (root / 'app/dashboard/geist-latin.woff2').read_bytes() if self.path == '/geist.woff2' else reference.encode()
        self.send_response(200)
        self.send_header('Content-Type', 'font/woff2' if self.path == '/geist.woff2' else 'text/html')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *_):
        pass


output = Path(sys.argv[1])
output.mkdir(parents=True, exist_ok=True)
server = ThreadingHTTPServer(('127.0.0.1', 0), Reference)
thread = threading.Thread(target=server.serve_forever, daemon=True)
thread.start()
try:
    subprocess.run(['node', str(root / 'tests/dashboard/browser.mjs'),
        f'http://localhost:{server.server_port}', str(output / 'chrome'), str(output),
        'reference/0/target', '0', '0', '', 'reference'], check=True, timeout=45)
finally:
    server.shutdown()
    server.server_close()
    thread.join()
