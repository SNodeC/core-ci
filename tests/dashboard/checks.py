import concurrent.futures
import http.cookiejar
import json
import queue
import sys
import threading
import time
import urllib.error
import urllib.request
from fixture import fixture


class Stream:
    def __init__(self, fx, headers=None):
        self.response = fx.request('/events', headers={'Accept': 'text/event-stream', **(headers or {})})
        assert self.response.status == 200, (self.response.status, self.response.reason)
        assert self.response.headers['Content-Type'] == 'text/event-stream'
        assert self.response.headers['Cache-Control'] == 'no-store'
        self.response.fp.raw._sock.settimeout(90)
        self.ids = queue.Queue()
        self.error = None
        self.closing = False
        self.messages, self.comments = queue.Queue(), queue.Queue()
        self.closed = threading.Event()
        self.thread = threading.Thread(target=self.read, daemon=True)
        self.thread.start()

    def read(self):
        kind = ''
        try:
            line = self.response.readline()
            while line:
                text = line.decode().rstrip('\r\n')
                if text.startswith('event: '):
                    kind = text[7:]
                elif text.startswith('data: '):
                    self.messages.put((time.monotonic(), kind, json.loads(text[6:])))
                elif text.startswith('id: '):
                    self.ids.put(text[4:])
                elif text.startswith(':'):
                    self.comments.put(time.monotonic())
                line = self.response.readline()
        except Exception as error:
            if not self.closing:
                self.error = type(error).__name__
        finally:
            self.closed.set()

    def next(self):
        return self.messages.get(timeout=10)

    def close(self):
        import socket
        self.closing = True
        if not self.closed.is_set():
            self.response.fp.raw._sock.shutdown(socket.SHUT_RDWR)
            self.thread.join(timeout=5)
        self.response.close()


def auth_checks(fx):
    fx.ready()
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            return None
    opener = urllib.request.build_opener(urllib.request.HTTPSHandler(context=fx.context), NoRedirect())
    response = None
    try:
        opener.open(fx.app + '/')
    except urllib.error.HTTPError as error:
        response = error
    assert response.code == 302 and '/oauth2/authorize?' in response.headers['Location']
    assert fx.request('/').status == 200
    cookie = next(item for item in fx.jar if item.name == 'coreci_access_token')
    assert cookie.secure and cookie.path == '/' and 43190 <= cookie.expires - time.time() <= 43200
    assert 'HttpOnly' in cookie._rest and cookie._rest['SameSite'] == 'Lax'
    assert fx.request('/app.js?ignored=1').status == 200
    fx.subject = 'other'
    other = urllib.request.build_opener(urllib.request.HTTPSHandler(context=fx.context), urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
    refused = None
    try:
        other.open(fx.app + '/')
    except urllib.error.HTTPError as error:
        refused = error
    assert refused.code == 403, 'another subject with the same email was admitted'
    fx.subject = 'owner'
    assert fx.request('/api/v1/status.json', browser=False).status == 200
    for path in ('status', 'graph.dot', 'reload', 'reconcile', 'units/p/t/retry', 'units/p/t/rebuild', 'builds/id/report'):
        for body in (None, b''):
            assert fx.request('/api/v1/' + path, body, browser=False).status == 404
    for operation in ('retry', 'rebuild', 'reload', 'reconcile'):
        try:
            opener.open(urllib.request.Request(fx.app + '/api/' + operation, data=b"{}", headers={'Content-Type': 'application/json', 'Origin': fx.app}))
            raise AssertionError('unauthenticated operation succeeded')
        except urllib.error.HTTPError as error:
            assert error.code == 401
    assert fx.request('/api/v1/reload', b'', browser=False).status == 404
    stream = Stream(fx)
    stream.next()
    fx.revoked.add('owner')
    invalidated = time.monotonic()
    fx.advance(60)
    assert fx.status()['discovery_ready'] and stream.closed.wait(3)
    assert stream.error is None, stream.error
    elapsed = time.monotonic() - invalidated
    assert elapsed <= 60.5
    print('S24: PKCE/state/nonce, subject allowlist, same-email denial, secure 12h cookie, public status and removed route isolation passed; revoked stream closed after %.3f s' % elapsed)
