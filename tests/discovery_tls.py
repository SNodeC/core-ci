"""Both HTTPS origins must resolve to their fixture listener even with competing IPv6 HTTP."""
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
import socket
import sys
import threading
from unittest.mock import patch

from database import database
from dashboard.fixture import fixture


class PlainHTTP(BaseHTTPRequestHandler):
    def handle(self):
        self.server.arrived.set()
        self.connection.recv(4096)
        self.connection.sendall(b'HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')


class IPv6Server(ThreadingHTTPServer):
    address_family = socket.AF_INET6


def verify(build):
    with database() as (_, _, env, _), patch.dict(os.environ, env), fixture(
            build, small=True, virtual_clock='wall') as fx, ExitStack() as stack:
        fx.ready()
        competitors = []
        for port in (fx.api_port, fx.app_port):
            server = stack.enter_context(IPv6Server(('::1', port), PlainHTTP))
            server.arrived = threading.Event()
            competitors.append(server)
            thread = threading.Thread(target=server.serve_forever)
            thread.start()
            stack.callback(thread.join)
            stack.callback(server.shutdown)

        with fx.request('/') as response:
            assert response.status == 200 and response.url == fx.app + '/'
            assert response.read() == (Path(fx.settings['coreci']['dashboard-assets']) / 'index.html').read_bytes()

        assert fx.api_requests.count('/oauth2/authorize') == 1
        assert any(cookie.secure and cookie.name == 'coreci_access_token' for cookie in fx.jar)
        assert not any(server.arrived.is_set() for server in competitors)
        print('Authenticated through both IPv4 TLS endpoints with competing IPv6 HTTP listeners')


if __name__ == '__main__':
    verify(Path(sys.argv[1]).resolve())
