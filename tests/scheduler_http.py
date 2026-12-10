"""Qualify the HTTP claim, ownership, run polling, restart, and dashboard boundaries."""

from contextlib import contextmanager
import hashlib
import hmac
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time
from unittest.mock import patch
from urllib.parse import quote, urlencode

sys.path.insert(0, str(Path(__file__).parent / "dashboard"))
from fixture import Provider, fixture
from checks import Stream, auth_checks
from database import database, eventually


def rendered(model):
    script = Path(__file__).parent / "dashboard/read_rows.cjs"
    return json.loads(subprocess.check_output(["node", script], input=json.dumps(model), text=True))


def restart(fx, *documents, hard=False):
    def identities():
        status = fx.status()
        items = [(item["id"], item.get("request"), item.get("attempt"), item.get("run"), item["state"])
                 for item in status["items"]]
        return status["paused"], status["reservations"], items, status["publications"]

    before = identities()
    frozen = [fx.plan_bytes(values) for values in documents]
    fx.restart(hard=hard)
    assert eventually(lambda: fx.status()["discovery_ready"])
    assert identities() == before
    assert [fx.plan_bytes(values) for values in documents] == frozen


def item_state(fx, values):
    return next(item["state"] for item in fx.status()["items"] if item.get("request") == values["request_id"])


@contextmanager
def sse_clock(fx):
    wall, steady = time.time_ns(), time.monotonic_ns()
    current = wall

    def freeze(at=wall):
        nonlocal current
        current = at
        path = fx.clock_path.with_suffix(".next")
        path.write_text(f"freeze {at} {steady + at - wall}")
        path.replace(fx.clock_path)
        assert fx.request("/api/v1/status.json", browser=False).status == 200

    try:
        yield freeze, wall
    finally:
        fx.advance(max(0, (current - time.time_ns() + 999_999_999) // 1_000_000_000))


def check_sse_coalescing(fx, cli):
    assert fx.request("/").status == 200
    streams = []
    try:
        with sse_clock(fx) as (freeze, wall):
            freeze()
            started = []
            for _ in range(2):
                start = time.monotonic()
                streams.append(Stream(fx))
                _, kind, model = streams[-1].next()
                assert kind == "snapshot" and model["daemon_version"] == (Path(__file__).resolve().parents[1] / "VERSION").read_text().strip()
                assert 0 < model["daemon_started_at"] <= model["generated_at"]
                started.append(model["daemon_started_at"])
                assert time.monotonic() - start < .750
            assert started[0] == started[1]
            paused = fx.status()["paused"]
            for _ in range(100):
                paused = not paused
                assert fx.post("/api/dispatch-paused", {"paused": paused})[0] == 200
            persisted = subprocess.check_output([*cli, "probe", "-e", "SELECT paused FROM dispatch_changes ORDER BY id DESC LIMIT 1"], text=True)
            assert int(persisted.strip()) == int(paused)
            freeze(wall + 249_000_000)
            assert all(stream.messages.empty() for stream in streams)
            freeze(wall + 251_000_000)
            for stream in streams:
                commits = [stream.next() for _ in range(100)]
                assert all(kind == "patch" and set(model["rows"]) == {"dispatch_changes"} for _,kind,model in commits)
                assert [m["version"] for _,_,m in commits] == list(range(commits[0][2]["version"], commits[0][2]["version"]+100))
                assert [m["rows"]["dispatch_changes"][0][1]["paused"] for _,_,m in commits] == [not paused,paused]*50
                assert all({"daemon_version","daemon_started_at"}.isdisjoint(m) for _,_,m in commits)
            freeze(wall + 1_000_000_000)
            assert all(stream.messages.empty() for stream in streams)
    finally:
        for stream in streams:
            stream.close()


def check_sse_unchanged_run(fx, cli):
    fx.sources["owner/a"]["targets"] = ["t1"]
    assert fx.webhook("owner/a") == 200
    run, build = fx.dispatches.get(timeout=12)
    owner = dict(attempt=int(build["attempt"]), run_id=run, run_attempt=1)
    assert fx.callback(build, "claim", **owner).status == 200
    fx.runs[run].update(status="in_progress")
    path = f"/repos/Fixture/Workflows/actions/runs/{run}/attempts/1"
    with sse_clock(fx) as (freeze, wall):
        wall += 3_000_000_000  # Issue and verify the first token away from the host clock.
        freeze(wall)
        stream = Stream(fx)
        try:
            assert stream.next()[1] == "snapshot"
            assert next(iter(fx.tokens.values()))["nbf"] == wall // 1_000_000_000
            for second in (2, 4):
                before = fx.api_requests.count(path)
                freeze(wall + second * 1_000_000_000)
                assert eventually(lambda: fx.api_requests.count(path) > before)
                freeze(wall + second * 1_000_000_000 + 251_000_000)
                _, kind, delta = stream.next()
                assert kind=="patch" and set(delta["rows"])=={"attempts"}
                assert set(delta["rows"]["attempts"][0][1])=={"poll_at"}
            def poll_deadline():
                return subprocess.check_output([*cli, "probe", "-Nse", "SELECT poll_at FROM attempts LIMIT 1"], text=True).strip()

            before, deadline = fx.api_requests.count(path), poll_deadline()
            with fx.run_lock:
                freeze(wall + 6_000_000_000)
                assert eventually(lambda: fx.api_requests.count(path) > before)
                assert fx.post("/api/dispatch-paused", {"paused": True})[0] == 200
                joined = Stream(fx)
            try:
                cutoff = joined.next()[2]
                assert cutoff["rows"]["dispatch_changes"][-1][1]["paused"]
                assert eventually(lambda: poll_deadline() != deadline)
                freeze(wall + 6_251_000_000)
                commits = []
                while not commits or commits[-1]["version"] < cutoff["version"]:
                    commits.append(stream.next()[2])
                assert [v for c in commits for _, v in c["rows"].get("dispatch_changes", [])] == [
                    cutoff["rows"]["dispatch_changes"][-1][1]]
                assert all(set(fields) == {"poll_at"} for c in commits for _, fields in c["rows"].get("attempts", []))
                assert all(set(c["rows"]) <= {"attempts", "dispatch_changes"} for c in commits)
            finally:
                joined.close()
            assert fx.callback(build, "report", **owner, status="finished", outcome="failed", reason="compiler failed",
                               timings=json.dumps({"compile_probe": 17})).status == 200
            freeze(wall + 7_000_000_000)
            _, kind, data = stream.next()
            while set(data["rows"]) == {"attempts"}:
                assert all(set(fields) == {"poll_at"} for _, fields in data["rows"]["attempts"])
                _, kind, data = stream.next()
            assert kind == "patch"
            assert [row["state"] for _,row in data["rows"]["item_state_changes"]] == ["failed"]
            assert data["rows"]["attempt_timings"][0][0][1]=="compile_probe"
            assert data["rows"]["attempt_timings"][0][1]=={"seconds":17}
        finally:
            stream.close()


def check_sse_expiry(fx, _):
    fx.token_lifetime = 10
    assert fx.request("/").status == 200
    token, claims = next(iter(fx.tokens.items()))
    streams = []
    try:
        with sse_clock(fx) as (freeze, _):
            freeze()
            streams.append(Stream(fx))
            streams.append(Stream(fx, {"Authorization": f"Bearer {token}"}))
            assert all(stream.next()[1] == "snapshot" for stream in streams)
            expiry = claims["exp"] * 1_000_000_000
            fx.unavailable = True  # Leave the cookie's verified access token unrenewed.
            freeze(expiry - 100_000_000)
            assert all(not stream.closed.wait(.1) for stream in streams)
            freeze(expiry)
            assert all(stream.closed.wait(2) and stream.error is None for stream in streams), [
                (stream.closed.is_set(), stream.error) for stream in streams]
    finally:
        for stream in streams:
            stream.close()


def check_sse_revocation(fx, _):
    fx.token_lifetime = 120
    assert fx.request("/").status == 200
    streams = [Stream(fx)]
    try:
        assert streams[0].next()[1] == "snapshot"
        for renewal in range(1, 4):
            fx.advance(99 if renewal == 1 else 74)
            assert eventually(lambda: fx.status() and len(fx.renewals) == renewal, seconds=4)
            fx.advance(25)  # Cross the preceding deadline on the same connection.
            assert fx.status()["discovery_ready"] and not streams[0].closed.wait(.1)
        token = max(fx.tokens, key=lambda token: fx.tokens[token]["exp"])
        streams.append(Stream(fx, {"Authorization": f"Bearer {token}"}))
        assert streams[1].next()[1] == "snapshot"
        fx.revoked.add("owner")
        revoked = fx.now()
        fx.advance(59)
        assert fx.status()["discovery_ready"]
        assert all(stream.closed.wait(2) and stream.error is None for stream in streams)
        assert fx.now() - revoked <= 60
    finally:
        for stream in streams:
            stream.close()


def check_sse_keepalive(fx, _):
    stream = Stream(fx)
    held = []
    try:
        assert stream.next()[1] == "snapshot"
        held = [fx.request("/events") for _ in range(63)]
        assert all(response.status == 200 for response in held)
        assert fx.request("/events").status == 503
        for response in held:
            response.close()
        held.clear()
        fx.advance(30)
        assert fx.status()["discovery_ready"]
        stream.comments.get(timeout=3)
        held = [fx.request("/events") for _ in range(63)]
        assert all(response.status == 200 for response in held)
        assert fx.request("/events").status == 503
    finally:
        for response in held:
            response.close()
        stream.close()


def check_listener_recovery(build):
    import http.client
    import socket
    with database() as (_, _, environment, _), patch.dict(os.environ, environment), fixture(build, small=True) as fx:
        fx.ready()
        def redirect():
            connection = http.client.HTTPConnection('127.0.0.1', fx.redirect_port, timeout=1)
            try:
                connection.request('GET', '/test')
                response = connection.getresponse()
                result = response.status == 308 and response.getheader('Location') == fx.app + '/test'
            finally:
                connection.close()
            return result
        for https in (True, False):
            with socket.socket() as blocker:
                blocker.bind(('127.0.0.1', 0))
                blocker.listen()
                port = blocker.getsockname()[1]
                if https:
                    fx.app = 'https://localhost:' + str(port)
                    fx.settings['coreci']['callback-base-url'] = fx.app
                else:
                    fx.redirect_port = port
                section = 'coreci.local' if https else 'coreci-redirect.local'
                fx.settings[section]['port'] = port
                fx.settings['coreci.socket']['reuse-address'] = False
                fx.write_config()
                fx.restart()
                pid = fx.process.pid
                assert eventually(lambda: any('Address already in use' in line and f':{port} ' in line
                                              for line in (fx.work/'daemon.log').read_text().splitlines()))
                assert eventually(redirect if https else lambda: fx.status()['discovery_ready'])
            assert eventually(lambda: fx.status()['discovery_ready']) and eventually(redirect)
            assert fx.process.pid == pid and fx.process.poll() is None
        with socket.socket() as blocker:
            blocker.bind(('127.0.0.1',0))
            blocker.listen()
            fx.settings['coreci.local']['port'] = blocker.getsockname()[1]
            fx.settings['coreci-redirect'] = {'disabled': True}
            fx.write_config()
            fx.restart()
            assert eventually(lambda: any('Address already in use' in line and f':{blocker.getsockname()[1]} ' in line
                                          for line in (fx.work/'daemon.log').read_text().splitlines()))
            with socket.socket() as probe:
                assert probe.connect_ex(('127.0.0.1',fx.redirect_port)) != 0
            fx.process.terminate()
            assert fx.process.wait(timeout=5) == 0


def check_dashboard(build):
    assets = Path(__file__).resolve().parents[1] / "app" / "dashboard"
    screenshots = os.environ.get("CORECI_DASHBOARD_SCREENSHOTS")
    options = {"github_slots": "3", "batch-delay": "0", "callback-grace": "30"} if screenshots else {}
    with database() as (_, _, environment, _), patch.dict(os.environ, environment), \
            fixture(build, small=True, coreci_options=options) as fx:
        if screenshots:
            fx.catalog["distribution_labels"] = {"test": "Test Linux"}
            fx.catalog["targets"].extend(dict(fx.catalog["targets"][0], id=f"t{index}") for index in range(3, 13))
            for target in fx.catalog["targets"]:
                target["arch"] = target["id"]
            for package in ("owner/a", "owner/b", "owner/c"):
                fx.sources[package]["targets"] = [row["id"] for row in fx.catalog["targets"]]
        fx.ready()
        assert b'id="dbody"' in fx.request("/").read()
        assert fx.request("/style.css").headers.get_content_type() == "text/css"
        assert fx.request("/app.js").headers.get_content_type() == "application/javascript"
        assert fx.webhook("owner/a") == fx.webhook("owner/b") == 200
        run, values = fx.dispatches.get(timeout=12)
        assert fx.callback(values, "claim", attempt=1, run_id=run, run_attempt=1).status == 200
        item = next(row for row in fx.status()["items"] if row.get("request") == values["request_id"])
        path = "/api/v1/items/" + quote(item["id"], safe="")
        response = fx.request(path, browser=False)
        assert response.status == 200 and response.headers["Cache-Control"] == "no-store"
        history = json.loads(response.read())
        assert history["attempts"][0]["revision"] == item["revision"]
        assert history["attempts"][0]["run"] == run and history["attempts"][0]["run_state"] == "claimed"
        timings = history["attempts"][0]["timings"]
        assert 0 < timings["claimed_at"] <= fx.now() and "started_at" not in timings
        assert history["attempts"][0]["bindings"] == []
        assert fx.request(path, b"", browser=False).status == 405
        assert fx.request("/api/v1/items/missing", browser=False).status == 404
        assert eventually(lambda: any(item.get("blocker") for item in fx.status()["items"]))
        with fx.request("/events") as stream:
            assert stream.readline().strip() == b"event: snapshot"
            snapshot = json.loads(stream.readline().removeprefix(b"data: "))
            assert snapshot["rows"]["attempts"] and any(r["blocker_id"] for _,r in snapshot["rows"]["item_state_changes"])
            assert not snapshot["rows"].get("publications")
            assert all("body" not in row for _,row in snapshot["rows"]["documents"])
            page = json.loads(fx.request("/api/dashboard/repository/owner%2Fa").read())
            expected = [r for r in fx.status()["items"] if r["repo"] == "owner/a"]
            assert {r["id"] for r in page["items"]} == {r["id"] for r in expected}
            assert all(r["repo"] == "owner/a" and "identity" in r for r in page["items"])

        if screenshots:
            assert fx.webhook("owner/c") == 200
            assert fx.post("/api/dispatch-paused", {"paused": True})[0] == 200
            failed_run, failed_values = fx.dispatches.get(timeout=12)
            facts = dict(attempt=1, run_id=failed_run, run_attempt=1)
            assert fx.callback(failed_values, "claim", **facts).status == 200
            assert fx.callback(failed_values, "report", **facts, status="finished", outcome="failed",
                               reason="Package tests failed").status == 200
            fx.runs[failed_run].update(status="completed", conclusion="failure")
            built_run, built_values = fx.dispatches.get(timeout=12)
            finish_build(fx, built_run, built_values)

            def settled():
                snapshot = fx.status()
                by_request = {row.get("request"): row for row in snapshot["items"]}
                failed, built = [by_request[values["request_id"]] for values in (failed_values, built_values)]
                return (failed["state"] == "failed" and built["state"] == "built"
                        and max(failed["eligible"], built["eligible"]) <= snapshot["pass"])

            assert eventually(settled)
            assert fx.post("/api/dispatch-paused", {"paused": False})[0] == 200

            def publication_slot(stage):
                return next((slot for slot in fx.status()["slots"] if slot["kind"] == "publication"
                             and slot["stage"] == stage), None)

            publication_run, publication = fx.dispatches.get(timeout=12)
            while "publication_id" not in publication:
                publication_run, publication = fx.dispatches.get(timeout=12)
            publication_id = publication["publication_id"]
            dispatched = eventually(lambda: publication_slot("queued_on_github"))
            assert dispatched and dispatched["item"] == publication_id and dispatched["item_count"] == 1
            assert fx.callback(publication, "claim", attempt=1, run_id=publication_run, run_attempt=1).status == 200
            assert fx.webhook("owner/a", "v0.9.0") == 200
            assert fx.post("/api/admit-tag", {"repo": "owner/a", "tag": "v0.9.0"})[0] == 200
            assert eventually(lambda: fx.status()["ready"] and len(fx.status()["slots"]) == 3
                              and any(slot["stage"] == "queued_on_github" and slot["run"] for slot in fx.status()["slots"])
                              and item_state(fx, failed_values) == "failed"
                              and any(row["version"] == "0.9.0" and row.get("condition") == "unsupported"
                                      for row in fx.status()["items"]))
            assert fx.webhook("owner/a", "v1.1.0") == 200
            assert eventually(lambda: any(i["repo"] == "owner/a" and i["version"] == "1.1.0" for i in fx.status()["items"]))
            subprocess.run(["node", str(Path(__file__).parent / "dashboard" / "browser.mjs"),
                            fx.app, str(fx.work / "chrome"), screenshots, item["id"], publication_id, str(publication_run)],
                           check=True, timeout=100)
            fx.runs[publication_run].update(status="completed", conclusion="success")
            pending = eventually(lambda: fx.status()["publication_awaiting_report"])
            assert pending and pending["stage"] == "awaiting_report" and pending["item"] == publication_id
            assert pending["run"] == publication_run and pending["item_count"] == 1
            assert fx.status()["reservations"]["publication"] == 0
            assert all(slot["item"] != publication_id for slot in fx.status()["slots"])

        custom = fx.work / "custom"
        custom.mkdir()
        shutil.copyfile(assets / "index.html", custom / "index.html")
        (custom / "style.css").write_bytes((assets / "style.css").read_bytes() + b"\n/* custom fixture */\n")
        for script in ("app.js", "timeline.js", "rows.js"):
            shutil.copyfile(assets / script, custom / script)
        (custom / "icon.svg").write_text('<svg xmlns="http://www.w3.org/2000/svg"/>')
        (custom / "symlink.txt").symlink_to(fx.work / "fixture.crt")
        fx.settings["coreci"]["dashboard-assets"] = str(custom)
        fx.write_config()
        fx.restart()
        assert eventually(lambda: fx.request("/api/v1/status.json", browser=False).status == 200)
        assert fx.request("/").read() == (custom / "index.html").read_bytes()
        assert fx.request("/style.css").read() == (custom / "style.css").read_bytes()
        assert fx.request("/app.js").read() == (custom / "app.js").read_bytes()
        icon = fx.request("/dashboard-assets/icon.svg")
        assert icon.headers.get_content_type() == "image/svg+xml" and b"<svg" in icon.read()
        for invalid in ("", "symlink.txt", "../fixture.crt", "%2e%2e%2ffixture.crt", "%2Fetc%2Fpasswd"):
            assert fx.request("/dashboard-assets/" + invalid).status == 404, invalid
        (custom / "index.html").unlink()
        assert fx.request("/").status == 404
        assert fx.request(path, browser=False).status == 200
        assert eventually(lambda: fx.status()["discovery_ready"])
        rejected = subprocess.run(fx.command, env=fx.env, capture_output=True, text=True, timeout=10)
        assert rejected.returncode and "dashboard-assets" in rejected.stdout + rejected.stderr


def check(build):
    with database() as (_, _, environment, _), patch.dict(os.environ, environment), fixture(build, small=True, coreci_options={"batch-delay": "1"}) as fx:
        fx.ready()
        invalid = fx.work / "invalid.conf"
        invalid.write_text(fx.config_path.read_text().replace(
            "[coreci]\n", '[coreci]\ndispatch-paused="invalid"\n', 1))
        rejected = subprocess.run(fx.command[:2] + [str(invalid)] + fx.command[3:], env=fx.env,
                                  capture_output=True, text=True, timeout=10)
        assert rejected.returncode and "dispatch-paused" in rejected.stdout + rejected.stderr
        assert fx.request("/api/v1/waves/w1/plan.json", browser=False).status == 404
        assert fx.request("/api/v1/requests/unknown/claim", b"", browser=False).status == 401
        assert fx.request("/api/v1/requests/unknown/attempts/1", browser=False).status == 404
        unauthenticated = fx.request("/api/dispatch-paused", b'{"paused":true}',
                                     {"Content-Type": "application/json", "Origin": fx.app}, browser=False)
        assert unauthenticated.status == 401, (unauthenticated.status, unauthenticated.read())
        assert fx.request("/").status == 200
        assert fx.mints == 1
        assert fx.webhook("owner/a") == 200
        run, values = fx.dispatches.get(timeout=12)
        second_run, second = fx.dispatches.get(timeout=12)
        assert run != second_run
        assert fx.status()["reservations"]["queued"] == 2
        frozen = fx.plan_bytes(values)
        facts = dict(attempt=int(values["attempt"]), run_id=run, run_attempt=1)
        request = values["request_id"]
        grant = fx.callback(values, "claim", **facts)
        assert grant.status == 200
        stamp = grant.headers["X-CoreCI-Timestamp"]
        raw = grant.read()
        expected = hmac.new(b"fixture-callback", stamp.encode() + b"." + raw, hashlib.sha256).hexdigest()
        assert grant.headers["X-CoreCI-Signature-256"] == "sha256=" + expected
        assert json.loads(raw) == dict(facts, id=request, granted=True, document=frozen.decode(), document_sha256=hashlib.sha256(frozen).hexdigest())
        assert fx.request(fx.workflow_path(values) + "/attempts/1", browser=False).status == 404
        assert fx.callback(values, "claim", **dict(facts, run_id=run + 1000)).status == 409
        assert fx.callback(values, "claim", **dict(facts, run_attempt=2)).status == 409
        assert fx.callback(values, "claim", **facts).status == 200
        with fx.request("/events", headers={"Accept": "text/event-stream"}) as stream:
            assert stream.readline().strip() == b"event: snapshot"
            payload = stream.readline()
            model = json.loads(payload.removeprefix(b"data: "))
            assert any(row["run_id"] == run and row["run_state"] == "claimed" for _,row in model["rows"]["attempts"])
        assert fx.post("/api/dispatch-paused", {"paused": True})[0] == 200
        assert fx.callback(values, "report", **facts, status="finished", outcome="built", artifact_id=5,
                           artifact_digest="a" * 64, inventory=native_inventory(fx, values)).status == 200
        assert fx.callback(values, "report", **dict(facts, run_id=run + 1000), status="finished", outcome="failed").status == 409
        assert fx.callback(values, "report", **facts, status="finished", outcome="failed").status == 409
        assert fx.callback(values, "report", **facts, status="started").status == 400
        status = fx.status()
        assert next(i for i in status["items"] if i.get("request") == request)["state"] == "built"
        assert not any(slot.get("run") == run for slot in status["slots"])
        fx.restart()
        assert eventually(lambda: fx.request("/api/v1/status.json", browser=False).status == 200)
        assert fx.plan_bytes(values) == frozen
        assert fx.callback(values, "claim", **facts).status == 200
        assert fx.request("/").status == 200
        fx.ambiguous_publication = True
        assert fx.post("/api/dispatch-paused", {"paused": True})[0] == 200
        fx.runs[run].update(status="completed", conclusion="success")
        assert eventually(lambda: item_state(fx, values) == "built")
        assert fx.status()["publications"] == []
        restart(fx, values, second)
        assert fx.request("/").status == 200
        assert fx.post("/api/dispatch-paused", {"paused": False})[0] == 200
        assert eventually(lambda: fx.status()["reservations"]["publication"] == 1)
        publication_run, publication = fx.dispatches.get(timeout=16)
        assert publication["attempt"] == "1"
        assert not any(path.endswith("/actions/workflows/publish.yml/runs") for path in fx.api_requests)
        assert fx.plan(publication)["items"][0]["request"] == request
        fields = publication_fields(fx, publication, publication_run)
        restart(fx, values, second, publication)
        assert fx.callback(publication, "report", **fields).status == 200
        assert fx.callback(publication, "report", **fields).status == 200
        assert fx.callback(publication, "report", **dict(fields, commit="9" * 40)).status == 409
        fx.runs[publication_run].update(status="completed", conclusion="success")
        assert eventually(lambda: item_state(fx, values) == "published")
        second_fact = dict(attempt=int(second["attempt"]), run_id=second_run, run_attempt=1)
        assert fx.callback(second, "claim", **second_fact).status == 200
        fx.runs[second_run].update(status="completed", conclusion="cancelled")
        assert eventually(lambda: any(item["request"] == second["request_id"] and
                                      item["reason"] == "run ended without final report" for item in fx.status()["items"]))
        retry = next(item for item in fx.status()["items"] if item["request"] == second["request_id"])
        assert fx.request("/").status == 200
        assert fx.post("/api/retry", {"item": retry["id"]})[0] == 200
        again, retried = fx.dispatches.get(timeout=12)
        assert again != second_run and retried["attempt"] == "2" and retried["request_id"] == second["request_id"]
        original = fx.plan(second)
        assert fx.plan(retried) == original
        assert fx.post("/api/dispatch-paused", {"paused": True})[0] == 200
        assert fx.status()["paused"]
        assert fx.request("/api/v1/badge/a/t1.svg", browser=False).status == 200
        check_arrivals(fx, again, retried, values)
    return None


def check_arrivals(fx, active_run, active, published):
    frozen = fx.plan_bytes(active)
    facts = dict(attempt=int(active["attempt"]), run_id=active_run, run_attempt=1)
    assert fx.callback(active, "claim", **facts).status == 200
    for name in ("f", "g"):
        repo = f"owner/{name}"
        fx.sources[repo] = dict(fx.sources["owner/e"], package=name, title=name,
                                depends_on=[dict(package="a", version=">=2")])
        fx.tags[repo] = {"v1.9.0": "c" * 40, "v1.10.0": "d" * 40, "v2.0.0-rc.1": "e" * 40}
        fx.registry["repositories"].append(repo)
    fx.tags["owner/a"].update({"v2.0.0": "2" * 40, "v3.0.0": "3" * 40})
    assert fx.post("/api/reconcile", {})[0] == 200
    fx.sources["owner/g"]["releases"] = ">=1,,<9"
    assert fx.post("/api/reconcile", {})[0] == 503
    fx.sources["owner/g"]["releases"] = ">=1,<9"
    assert fx.post("/api/admit-tag", {"repo": "owner/f", "tag": "v1.9.0"})[0] == 200
    assert fx.post("/api/reconcile", {})[0] == 200

    def arrivals():
        items = fx.status()["items"]
        return {item["id"]: item for item in items if item["version"] != "1.0.0"}

    expected = {"a/2.0.0/t1", "a/2.0.0/t2", "a/3.0.0/t1", "a/3.0.0/t2",
                "f/1.9.0/t1", "f/1.10.0/t1", "g/1.10.0/t1"}
    assert set(arrivals()) == expected
    assert eventually(lambda: all(item.get("condition") == "waiting"
                                 for name, item in arrivals().items() if not name.startswith("a/")))
    assert fx.status()["reservations"] == dict(slots=2, queued=0, running=1, publication=0)
    assert fx.dispatches.empty()

    restart(fx, active)
    assert fx.status()["paused"]
    assert set(arrivals()) == expected
    assert fx.plan_bytes(active) == frozen
    assert fx.callback(active, "claim", **facts).status == 200
    assert fx.request("/").status == 200
    assert fx.post("/api/dispatch-paused", {"paused": False})[0] == 200
    run, values = fx.dispatches.get(timeout=12)
    inputs = fx.plan(values)
    assert (inputs["package"], inputs["version"], inputs["target"]["id"]) == ("a", "2.0.0", "t1")
    assert fx.status()["reservations"] == dict(slots=2, queued=1, running=1, publication=0)
    assert fx.callback(values, "claim", attempt=1, run_id=run, run_attempt=1).status == 200
    assert fx.plan_bytes(active) == frozen
    assert fx.dispatches.empty()

    old = fx.plan(published)
    fx.revisions["owner/a"] = ("5" * 40, "6" * 40)
    branch_push = dict(ref="refs/heads/main", deleted=False, repository=dict(full_name="owner/a", default_branch="main"))
    assert fx.push(branch_push, "owner/a main changed ci tree") == 200
    assert item_state(fx, published) == "published"
    assert ("owner/a", "5" * 40) in fx.contents
    assert fx.callback(values, "report", attempt=1, run_id=run, run_attempt=1, status="finished", outcome="failed").status == 200
    fx.runs[run].update(status="completed", conclusion="failure")
    _, queued = fx.dispatches.get(timeout=12)
    assert fx.plan(queued)["ci_commit"] == old["ci_commit"]
    assert item_state(fx, published) == "published"
    assert fx.plan_bytes(active) == frozen


def check_recovery(build):
    # Give this scenario a separate database so its attempts and pause are independent.
    with database() as (_, _, environment, _), patch.dict(os.environ, environment):
        with fixture(build, small=True, coreci_options={"queue-deadline": "7"}) as fx:
            fx.drop_build = True
            fx.hold_cancellation = True
            fx.ready()
            assert fx.webhook("owner/a") == 200
            lost = fx.dropped.get(timeout=10)
            known_run, known = fx.dispatches.get(timeout=10)
            assert fx.callback(known, "claim", attempt=1, run_id=known_run, run_attempt=1).status == 200
            second_run, replacement = fx.dispatches.get(timeout=15)
            assert replacement["request_id"] == lost["request_id"] and replacement["attempt"] == "2"
            assert fx.plan(replacement) == fx.plan(lost)
            assert fx.callback(lost, "claim", attempt=1, run_id=200, run_attempt=1).status == 409
            assert fx.status()["reservations"] == dict(slots=2, queued=1, running=1, publication=0)
            restart(fx, lost, known, replacement)
            assert fx.callback(lost, "claim", attempt=1, run_id=200, run_attempt=1).status == 409
            # Even a known GitHub run must claim before its queue reservation expires.
            third_run, third = fx.dispatches.get(timeout=15)
            assert third["request_id"] == lost["request_id"] and third["attempt"] == "3"
            facts = dict(attempt=3, run_id=third_run, run_attempt=1)
            assert fx.callback(replacement, "claim", attempt=2, run_id=second_run, run_attempt=1).status == 409
            assert fx.callback(third, "claim", **facts).status == 200
            restart(fx, known, third, hard=True)
            assert fx.callback(third, "claim", **facts).status == 200
            assert fx.callback(known, "claim", attempt=1, run_id=known_run, run_attempt=1).status == 200
            assert fx.cancellations == [second_run] and fx.dispatches.empty()
            assert fx.status()["reservations"] == dict(slots=2, queued=0, running=2, publication=0)



def check_dashboard_guidance(build):

    def snapshot(fx):
        stream = Stream(fx)
        try:
            _, kind, model = stream.next()
            assert kind == 'snapshot'
        finally:
            stream.close()
        return rendered(model)

    def setup(fx, dependencies):
        fx.registry['repositories'] = ['owner/' + publication for publication in dependencies]
        for name, depends in dependencies.items():
            fx.sources['owner/' + name].update(targets=['t1'], depends_on=depends)
        fx.ready()
        assert fx.request('/').status == 200

    def claim(fx, run, dispatch):
        facts = dict(attempt=int(dispatch['attempt']), run_id=run, run_attempt=1)
        assert fx.callback(dispatch, 'claim', **facts).status == 200
        return facts
    options = {'github_slots': '1', 'batch-delay': '0', 'callback-grace': '900'}
    with database() as (_, _, environment, _), patch.dict(os.environ, environment), \
            fixture(build, small=True, virtual_clock=True, coreci_options=options) as fx:
        setup(fx, {'a': []})
        assert fx.webhook('owner/a') == 200
        run, dispatch = fx.dispatches.get(timeout=12)
        owner = claim(fx, run, dispatch)
        previous_duration = 60  # A successful run, within the fixture's 120-second execution deadline.
        fx.advance(previous_duration)
        report = fx.callback(dispatch, 'report', **owner, status='finished', outcome='built', artifact_id=11,
                             artifact_digest='a' * 64, inventory=native_inventory(fx, dispatch))
        assert report.status == 200, (report.status, report.read())
        settled_run = f'/repos/Fixture/Workflows/actions/runs/{run}/attempts/1'
        observations = fx.api_requests.count(settled_run)
        assert item_state(fx, dispatch) == 'built'
        assert all(slot['item'] != 'a/1.0.0/t1' for slot in fx.status()['slots'])
        fx.runs[run].update(status='completed', conclusion='success')
        publisher, publication = fx.dispatches.get(timeout=12)
        assert fx.callback(publication, 'report', **publication_fields(fx, publication, publisher)).status == 200
        assert eventually(lambda: not fx.status()['slots'] and item_state(fx, dispatch) == 'published')
        assert run not in fx.cancellations
        last = snapshot(fx)['last_publication']
        assert last['id'] == 1 and ' · publication 1 · ' in publication['title'] and last['at'] > 0
        assert fx.post('/api/dispatch-paused', {'paused': True})[0] == 200
        fx.restart(hard=True)
        assert eventually(lambda: fx.status()['discovery_ready'])
        assert fx.request('/').status == 200
        paused = snapshot(fx)
        assert paused['paused'] and paused['paused_by'] == 'Fixture' and paused['paused_at'] > 0
        assert fx.post('/api/dispatch-paused', {'paused': True, 'paused_by': 'forged', 'paused_at': 1})[0] == 200
        assert snapshot(fx)['history'] == paused['history']
        assert fx.post('/api/dispatch-paused', {'paused': False})[0] == 200
        assert fx.post('/api/dispatch-paused', {'paused': True})[0] == 200
        history = snapshot(fx)['history']
        assert [(history[str(i)]['changed_by'], history[str(i)]['paused']) for i in range(1,4)] == [
            ('Fixture', True), ('Fixture', False), ('Fixture', True)]
        assert len(history) == 3
        fx.restart(hard=True)
        assert eventually(lambda: fx.status()['discovery_ready'])
        assert fx.request('/').status == 200
        assert snapshot(fx)['history'] == history and fx.status()['paused']
        assert fx.api_requests.count(settled_run) == observations
        assert fx.post('/api/dispatch-paused', {'paused': False})[0] == 200
        assert fx.webhook('owner/a', 'v1.1.0') == 200
        run, dispatch = fx.dispatches.get(timeout=12)
        assert fx.webhook('owner/a', 'v1.2.0') == 200
        assert fx.webhook('owner/a', 'v1.3.0') == 200
        assert eventually(lambda: len(fx.status()['ready']) == 2)
        model = snapshot(fx)
        queued = sorted((i for i in model['items'].values() if i['stage'] == 'queued'), key=lambda i: (i['release_id'],i['item_id']))
        assert [i['id'] for i in queued] == ['a/1.2.0/t1', 'a/1.3.0/t1']
        pending = next((first for first in model['slots'] if first and first['item'] == 'a/1.1.0/t1'))
        assert pending['stage'] == 'queued_on_github' and pending['previous_seconds'] >= previous_duration
        owner = claim(fx, run, dispatch)
        fx.advance(37)
        assert fx.post('/api/reconcile', {})[0] == 200
        model = snapshot(fx)
        current = next((first for first in model['slots'] if first and first['item'] == 'a/1.1.0/t1'))
        assert current['stage'] == 'running' and current['previous_seconds'] == pending['previous_seconds']
        assert 37 <= model['generated_at'] - current['since'] < current['previous_seconds']
        fx.runs[run].update(status='completed', conclusion='failure')
        assert eventually(lambda: item_state(fx, dispatch) == 'failed')
        first = next(i for i in fx.status()['items'] if i.get('request') == dispatch['request_id'])
        assert first['reason'] == 'run ended without final report'
        assert fx.callback(dispatch,'report',**owner,status='finished',outcome='built',artifact_id=9,
                           artifact_digest='a'*64,inventory=native_inventory(fx,dispatch)).status == 409
        assert next(i for i in fx.status()['items'] if i.get('request') == dispatch['request_id']) == first
        next_run, next_build = fx.dispatches.get(timeout=12)
        assert fx.plan(next_build)['version'] == '1.2.0'
        next_slot = next(a for a in snapshot(fx)['slots'] if a and a['item'] == 'a/1.2.0/t1')
        assert next_slot['previous_seconds'] == pending['previous_seconds']
        assert all(not job or job['item'] != first['id'] for job in snapshot(fx)['slots'])
    with database() as (_, _, environment, _), patch.dict(os.environ, environment), \
            fixture(build, small=True, coreci_options={'github_slots': '3', 'batch-delay': '0'}) as fx:
        fx.sources['owner/f'] = dict(fx.sources['owner/d'], package='f')
        setup(fx, {'a': [], 'b': [], 'c': ['a'], 'd': [], 'e': ['d'], 'f': []})
        for name in ['a', 'b', 'c']:
            assert fx.webhook('owner/' + name) == 200
        pending = [fx.dispatches.get(timeout=12) for _ in range(2)]
        (first_run, first), (second_run, second) = sorted(pending, key=lambda pair: fx.plan(pair[1])['package'])
        finish_build(fx, first_run, first)
        pubrun, publication = fx.dispatches.get(timeout=12)
        claim(fx, pubrun, publication)
        finish_build(fx, second_run, second)
        for name in ['d', 'e']:
            assert fx.webhook('owner/' + name) == 200
        run, dispatch = fx.dispatches.get(timeout=12)
        assert fx.plan(dispatch)['package'] == 'd'
        owner = claim(fx, run, dispatch)
        assert fx.callback(dispatch, 'report', **owner, status='finished', outcome='failed', reason='Package tests failed').status == 200
        assert eventually(lambda: any((i['stage'] == 'blocked' for i in fx.status()['items'])))
        model = snapshot(fx)
        rows = {i['id']: i for i in model['items'].values()}
        slot = next(first for first in model['publications'] if first['completed_at'] is None)
        assert [entry['item'] for entry in slot['plan']] == ['a/1.0.0/t1']
        assert rows['b/1.0.0/t1']['stage'] == 'built'
        assert rows['c/1.0.0/t1']['blocker'] == 'a/1.0.0/t1'
        assert rows['d/1.0.0/t1']['reason'] == 'Package tests failed'
        assert rows['e/1.0.0/t1']['blocker'] == 'd/1.0.0/t1'
        assert rows['e/1.0.0/t1']['actions'] == ['acknowledge']
        group = [rows[name+'/1.0.0/t1'] for name in ('d', 'e')]
        live = {item['id']:item for item in fx.status()['items']}
        selected = [{'item':item['id'], 'state_change':live[item['id']]['state_change']} for item in group]
        assert fx.webhook('owner/f') == 200
        run, dispatch = fx.dispatches.get(timeout=12)
        assert fx.plan(dispatch)['package'] == 'f'
        owner = claim(fx, run, dispatch)
        assert fx.callback(dispatch, 'report', **owner, status='finished', outcome='failed', reason='compile failed').status == 200
        failed = eventually(lambda: next((i for i in fx.status()['items'] if i['package'] == 'f' and i.get('state_change')), None))
        stale = {'item': failed['id'], 'state_change': failed['state_change']}
        assert fx.post('/api/retry', {'item': failed['id'], 'attempt': failed['attempt'], 'request': failed['request']})[0] == 200
        stream = Stream(fx)
        try:
            stream.next()
            status, result = fx.post('/api/acknowledge', {'items': [stale, *selected]})
            assert status == 200 and result['acknowledged'] == 2 and result['skipped'] == [stale], result
            assert result['message'] == '2 acknowledged, 1 skipped (state changed)'
            expected = {pair['state_change'] for pair in selected}
            while True:
                _, event, delta = stream.next()
                records = delta.get('rows', {}).get('state_acknowledgements', [])
                if records:
                    assert event == 'patch' and {key[0] for key, fields in records} == expected
                    assert len({fields['acknowledged_at'] for key, fields in records}) == 1
                    break
        finally:
            stream.close()


def check_titles(build, names, omitted):
    with database() as (_, _, environment, _), patch.dict(os.environ, environment), \
            fixture(build, small=True, coreci_options={"github_slots": "10", "batch-delay": "0"}) as fx:
        fx.catalog["distribution_labels"] = {"test": "Test Linux"}
        fx.registry["repositories"] = ["owner/"+name for name in names]
        for name in names:
            repo = "owner/"+name
            fx.sources[repo] = dict(fx.sources["owner/a"], package=name, depends_on=[],targets=["t1","t2"] if name=="beta" else ["t1"])
            fx.tags[repo] = {"v1.0.0": "a"*40}
        fx.ready()
        builds = [fx.dispatches.get(timeout=12) for _ in range(len(names) + 1)]
        assert fx.request("/").status == 200
        # The title describes one publication containing all these builds.
        assert fx.post("/api/dispatch-paused", {"paused": True})[0] == 200
        for run, request in builds:
            wire = fx.plan(request)
            name = wire["repository"].split("/")[1]
            assert request["title"] == f"Build package · {name} 1.0.0 · Test Linux stable · test · attempt 1"
            finish_build(fx,run,request)
        requests = {request["request_id"] for _, request in builds}

        def eligible_batch():
            status = fx.status()
            return requests == {item["request"] for item in status["items"]
                                if item["state"] == "built" and item["eligible"] <= status["pass"]}

        assert eventually(eligible_batch)
        assert fx.post("/api/dispatch-paused", {"paused": False})[0] == 200
        _, publication = fx.dispatches.get(timeout=12)
        plan = fx.plan(publication)["items"]
        items = [(row["repository"], row["target"]["id"]) for row in plan]
        expected = [(repo, target) for repo in fx.registry["repositories"] for target in fx.sources[repo]["targets"]]
        assert sorted(items) == sorted(expected), [(row["item"], item) for row, item in zip(plan, items, strict=True)]
        title = publication["title"]
        assert title.startswith("Publish packages · publication 1 · ") and title.endswith(" · attempt 1")
        shown = [name for name in names if name+" 1.0.0" in title]
        assert len(shown) == 3 and omitted in title
        assert "Test Linux stable" not in title


def check_deadline_race(build):
    with database() as (_, cli, environment, _), patch.dict(os.environ, environment), \
            fixture(build, small=True, coreci_options={"queue-deadline": "6"}) as fx:
        fx.sources["owner/a"]["targets"] = ["t1"]
        fx.ready()
        fx.dispatch_response.clear()
        assert fx.webhook("owner/a") == 200
        old_run, old = fx.dispatches.get(timeout=10)
        try:
            def generations():
                return subprocess.check_output([*cli, "probe", "-e",
                    "SELECT number,run_state FROM attempts ORDER BY number"], text=True).splitlines()
            assert eventually(lambda: len(generations()) == 2)
            assert generations()[0] == "1\tsuperseded"
            for _ in range(2):
                rejected = fx.callback(old, "claim", attempt=1, run_id=old_run, run_attempt=1)
                assert rejected.status == 409 and b"document" not in rejected.read()
        finally:
            fx.dispatch_response.set()
        run, replacement = fx.dispatches.get(timeout=10)
        assert old["request_id"] == replacement["request_id"] and replacement["attempt"] == "2"
        assert fx.plan_bytes(old) == fx.plan_bytes(replacement)
        facts = dict(attempt=2, run_id=run, run_attempt=1)
        assert fx.callback(replacement, "claim", **facts).status == 200
        restart(fx, replacement, hard=True)
        assert fx.callback(replacement, "claim", **facts).status == 200
        assert fx.callback(replacement, "claim", **dict(facts,run_id=old_run)).status == 409
        time.sleep(6)
        assert len(generations()) == 2 and fx.status()["reservations"]["running"] == 1
        finish_build(fx, run, replacement)
        writer_run, publication = fx.dispatches.get(timeout=12)
        report = publication_fields(fx, publication, writer_run)
        assert fx.callback(publication, "report", **report).status == 200
        fx.runs[writer_run].update(status="completed", conclusion="success")
        assert eventually(lambda: fx.status()["slots"] == [] and item_state(fx,replacement) == "published")
        assert len(fx.dispatch_posts) == 3 and fx.dispatches.empty()


class PersistentProvider(Provider):
    protocol_version = "HTTP/1.1"

    def respond(self, status, body=None, headers=None):
        if self.path.startswith(("/app/", "/repos/")):
            port = self.client_address[1]
            close = self.path.endswith("/ci/registry.json") or "/contents/ci/registry.json?" in self.path
            self.server.exchanges.append((port, self.command, self.path, close))
            if self.path.startswith("/repos/"):
                assert self.headers["Authorization"] == "Bearer fixture-installation"
            if close:
                headers = dict(headers or {}, Connection="close")
        super().respond(status, body, headers)


def check_dispatch(build, failure):
    with database() as (_, _, environment, _), patch.dict(os.environ, environment):
        with fixture(build, small=True, provider=PersistentProvider, coreci_options={"queue-deadline": "45"}) as fx:
            fx.sources["owner/a"]["targets"] = ["t1"]
            if failure == 422:
                fx.dispatch_status = failure
            else:
                fx.dispatch_responses.append(failure)
            fx.ready()
            assert fx.webhook("owner/a") == 200
            assert eventually(lambda: len(fx.dispatch_posts) >= 1)
            exchanges = list(fx.server.exchanges)
            assert len({port for port, *_ in exchanges}) < len(exchanges)
            assert any(row[3] for row in exchanges)
            for i, (port, _, _, closed) in enumerate(exchanges):
                if closed:
                    assert all(row[0] != port for row in exchanges[i + 1:])
            original, started_at = fx.dispatch_posts[0]
            original_bytes = fx.plan_bytes(original)
            if failure == 422:
                def rejected():
                    items = fx.status()["items"]
                    return len(items) == 1 and items[0]["state"] == "failed"
                assert eventually(rejected, seconds=16), (fx.dispatch_posts, fx.status())
                assert fx.status()["items"][0]["reason"] == "dispatch rejected 422"
                assert len(fx.dispatch_posts) == 4
                assert len(fx.runs) == 0
                assert fx.status()["reservations"] == dict(slots=2, queued=0, running=0, publication=0)
            else:
                assert eventually(lambda: len(fx.dispatch_posts) >= 2, seconds=12), fx.dispatch_posts
                run, recovered = fx.dispatches.get(timeout=5)
                assert recovered == original and recovered["attempt"] == "1"
                assert fx.callback(recovered, "claim", attempt=1, run_id=run, run_attempt=1).status == 200
                assert len(fx.dispatch_posts) == 2
                assert len(fx.runs) == 1
                assert fx.status()["reservations"] == dict(slots=2, queued=0, running=1, publication=0)
            assert all(values == original for values, _ in fx.dispatch_posts)
            timestamps = [t for _, t in fx.dispatch_posts]
            assert timestamps[-1] > started_at
            assert all(later - earlier >= 0.4 for earlier, later in zip(timestamps, timestamps[1:]))
            assert fx.plan_bytes(original) == original_bytes


def check_claimed_cancellation(build, observe_first):
    with database() as (_, _, environment, _), patch.dict(os.environ, environment):
        with fixture(build, small=True, virtual_clock=True) as fx:
            fx.sources["owner/a"]["targets"] = ["t1"]
            fx.hold_cancellation = not observe_first
            fx.ready()
            assert fx.webhook("owner/a") == 200
            run, values = fx.dispatches.get(timeout=10)
            facts = dict(attempt=1, run_id=run, run_attempt=1)
            assert fx.callback(values, "claim", **facts).status == 200
            fx.runs[run]["status"] = "in_progress"
            fx.advance(121)  # Cross the fixture's 120-second execution deadline.
            assert eventually(lambda: run in fx.cancellations)
            if observe_first:
                assert eventually(lambda: item_state(fx, values) == "failed")
            response = fx.callback(values, "report", **facts, status="finished", outcome="failed", reason="cancelled")
            received = (response.status, response.read())
            assert received == ((409, b"late final report") if observe_first else (200, b"")), received
            assert item_state(fx, values) == "failed"
            assert fx.status()["reservations"]["running"] == 0
            fx.runs[run].update(status="completed", conclusion="cancelled")
            assert eventually(lambda: item_state(fx, values) == "failed")
            before = fx.status()
            item = before["items"][0]
            assert item["reason"] == ("run ended without final report" if observe_first else "cancelled")
            assert before["reservations"]["running"] == 0
            fx.runs[run].update(status="in_progress", conclusion=None, run_attempt=2)
            assert fx.callback(values, "claim", **dict(facts, run_attempt=2)).status == 409
            fx.runs[run].update(status="completed", conclusion="success")
            assert fx.callback(values, "report", **dict(facts, run_attempt=2), status="finished", outcome="failed").status == 409
            restart(fx, values, hard=True)
            assert fx.status()["items"] == before["items"]
            assert fx.status()["reservations"] == before["reservations"]
            assert len(fx.dispatch_posts) == 1


def check_hard_restart(build, checkpoint):
    with database() as (proxy, cli, environment, _), patch.dict(os.environ, environment):
        with fixture(build, small=True, coreci_options={"queue-deadline": "7"}) as fx:
            fx.sources["owner/a"]["targets"] = ["t1"]
            fx.ready()
            if checkpoint in ("pending", "sent"):
                needle = "INSERT INTO attempts" if checkpoint == "pending" else "`dispatch_state`=_utf8mb4 X'73656e74'"
                proxy.arm(needle, "commit")
            assert fx.webhook("owner/a") == 200
            if checkpoint in ("pending", "sent"):
                assert proxy.fired.wait(10), f"commit boundary for {checkpoint} was not reached"
                raw = subprocess.check_output([*cli, "probe", "-e",
                    "SELECT dispatch_state, run_id, operation, HEX(body) FROM attempts JOIN documents ON documents.id=document_id"], text=True)
                mode, run_id, op, body = raw.strip().split("\t")
                assert mode == checkpoint and run_id == "NULL" and not fx.dispatch_posts
                original = dict(request_id=op, attempt="1")
                fx.restart(hard=True)
                proxy.release_commit.set()
                run, resumed = fx.dispatches.get(timeout=18)
                assert resumed["request_id"] == original["request_id"]
                assert resumed["attempt"] == ("1" if checkpoint == "pending" else "2")
                assert fx.plan_bytes(original) == bytes.fromhex(body)
                assert fx.plan(resumed) == fx.plan(original)
                assert fx.callback(resumed, "claim", attempt=int(resumed["attempt"]), run_id=run, run_attempt=1).status == 200
                assert fx.status()["reservations"] == dict(slots=2, queued=0, running=1, publication=0)
                assert len(fx.dispatch_posts) == 1
                if checkpoint == "sent":
                    assert fx.callback(original, "claim", attempt=1, run_id=run + 100, run_attempt=1).status == 409
            else:
                run, values = fx.dispatches.get(timeout=10)
                facts = dict(attempt=1, run_id=run, run_attempt=1)
                assert fx.callback(values, "claim", **facts).status == 200
                restart(fx, values, hard=True)
                assert fx.callback(values, "claim", **facts).status == 200
                assert len(fx.dispatch_posts) == 1


def check_pagination(build):
    with database() as (_, _, environment, _), patch.dict(os.environ, environment):
        with fixture(build, small=True) as fx:
            fx.sources["owner/a"]["targets"] = ["t1"]
            tag_path = "/repos/owner/a/tags"
            run_path = "/repos/Fixture/Workflows/actions/workflows/build.yml/runs"
            fx.tags["owner/a"] = {f"v1.{minor}.0": "2" * 40 for minor in range(101)}
            fx.tags["owner/a"]["v2.0.0"] = "3" * 40
            fx.ambiguous_build = True
            fx.ready()
            run, dispatch = fx.dispatches.get(timeout=12)
            assert (tag_path, 1) in fx.page_requests and (tag_path, 2) in fx.page_requests
            assert fx.plan(dispatch)["version"] == "2.0.0"
            # A second delivery may render precisely the same caption.
            other = fx.create_run(dispatch["title"])
            restart(fx, dispatch, hard=True)
            assert run_path not in fx.api_requests
            assert fx.status()["items"][0]["run"] is None
            assert fx.callback(dispatch, "claim", attempt=1, run_id=run, run_attempt=1).status == 200
            assert fx.callback(dispatch, "claim", attempt=1, run_id=other, run_attempt=1).status == 409
            assert len(fx.dispatch_posts) == 1


def check_catalog_waves(build):
    with database() as (_, cli, environment, _), patch.dict(os.environ, environment), fixture(build, small=True) as fx:
        def sql(query):
            return subprocess.check_output([*cli, "probe", "-e", query], text=True).splitlines()

        def reconcile(revision):
            fx.revisions["Fixture/Registry"] = (revision, "e" * 40)
            assert fx.post("/api/reconcile", {})[0] == 200
            (row,) = sql("SELECT id,kind FROM wave_events WHERE catalog_commit='" + revision + "'")
            event, kind = row.split("\t")
            assert kind == "catalog or registration change"
            return event

        def subjects(event):
            targets = sql("SELECT t.name FROM wave_event_targets w JOIN targets t ON t.id=w.target_id WHERE w.event_id=" + event)
            repos = sql("SELECT r.name,w.registered FROM wave_event_registrations w JOIN repositories r ON r.id=w.repository_id "
                        "WHERE w.event_id=" + event)
            return targets, repos

        fx.registry["repositories"] = ["owner/a"]
        extra = fx.catalog["targets"].pop()
        fx.ready()
        assert fx.request("/").status == 200 and fx.webhook("owner/a") == 200
        run, request = fx.dispatches.get(timeout=12)
        finish_build(fx, run, request)
        run, publication = fx.dispatches.get(timeout=12)
        assert fx.callback(publication, "report", **publication_fields(fx, publication, run)).status == 200
        fx.catalog["targets"].append(extra)
        target_event = reconcile("c" * 40)
        assert subjects(target_event) == (["t2"], [])
        fx.dispatches.get(timeout=12)
        fx.registry["repositories"].clear()
        removed = reconcile("d" * 40)
        assert subjects(removed) == ([], ["owner/a\t0"])
        fx.registry["repositories"].append("owner/a")
        registered = reconcile("f" * 40)
        assert subjects(registered) == ([], ["owner/a\t1"])
        fx.dispatches.get(timeout=12)
        assert sql("SELECT t.name,q.revision,q.event_id FROM requests q JOIN items i ON i.id=q.item_id "
                   "JOIN targets t ON t.id=i.target_id JOIN wave_events w ON w.id=q.event_id "
                   "WHERE w.kind='catalog or registration change' ORDER BY q.document_id") == [
                       f"t2\t1\t{target_event}", f"t1\t2\t{registered}"]
        stream = Stream(fx)
        try:
            builds = rendered(stream.next()[2])["items"].values()
            labels = {a["cause"] for b in builds for a in b["attempts"]}
            for event, revision, subject in ((target_event, "c", "target t2"), (registered, "f", "registered owner/a")):
                assert f"wave №{event} · catalog or registration change · Packages {revision * 40} · {subject}" in labels
        finally:
            stream.close()


def check_wave_upgrade(build):
    with database() as (_, cli, environment, _), patch.dict(os.environ, environment), fixture(build, small=True) as fx:
        def sql(query):
            return subprocess.check_output([*cli, "probe", "-e", query], text=True).strip()

        fx.sources["owner/a"]["targets"] = ["t1"]
        fx.sources["owner/b"].update(targets=["t1"], depends_on=[])
        fx.ready()
        assert fx.webhook("owner/a") == 200
        fx.dispatches.get(timeout=12)
        assert fx.request("/").status == 200
        assert fx.post("/api/dispatch-paused", {"paused": True})[0] == 200
        assert fx.webhook("owner/b") == 200
        assert eventually(lambda: sql("SELECT COUNT(*) FROM items") == "2")
        epoch = sql("SELECT epoch FROM control")
        fx.process.terminate()
        fx.process.wait(timeout=10)
        # Recreate the preceding DDL, with one request taken and one item still awaiting take-on.
        for table, field in (("requests","event_id"),("items","pending_event_id")):
            key = sql("SELECT constraint_name FROM information_schema.key_column_usage "
                      f"WHERE table_schema=DATABASE() AND table_name='{table}' AND column_name='{field}' "
                      "AND referenced_table_name='wave_events'")
            sql(f"ALTER TABLE {table} DROP FOREIGN KEY `{key}`, DROP COLUMN {field}")
        sql("ALTER TABLE frozen_bindings DROP COLUMN triggered_refresh; DROP TABLE wave_event_targets,wave_event_registrations; "
            "DROP TABLE wave_events; UPDATE control SET version=24")
        fx.restart()
        assert eventually(lambda: fx.status()["discovery_ready"])
        assert sql("SELECT epoch FROM control WHERE version=25") == epoch
        assert sql("SELECT event_id FROM requests") == "NULL"
        assert sql("SELECT COUNT(*) FROM wave_events") == "0"
        assert fx.request("/").status == 200
        assert fx.post("/api/dispatch-paused", {"paused": False})[0] == 200
        fx.dispatches.get(timeout=12)
        assert sql("SELECT event_id FROM requests ORDER BY document_id").splitlines() == ["NULL","NULL"]
        assert fx.webhook("owner/b", "v2.0.0") == 200
        assert eventually(lambda: sql("SELECT COUNT(*) FROM items i JOIN wave_events w ON w.id=i.pending_event_id "
                                      "JOIN releases r ON r.id=w.release_id WHERE r.version='2.0.0'") == "1")
        fx.restart(hard=True)
        assert eventually(lambda: fx.status()["discovery_ready"])
        assert sql("SELECT COUNT(*) FROM items i JOIN wave_events w ON i.pending_event_id=w.id AND i.release_id=w.release_id") == "1"


def check_rerun(build):
    with database() as (proxy, cli, environment, _), patch.dict(os.environ, environment):
        with fixture(build, small=True) as fx:
            fx.sources["owner/a"]["targets"] = ["t1"]
            fx.ready()
            assert fx.webhook("owner/a") == 200
            run, values = fx.dispatches.get(timeout=10)
            facts = dict(attempt=1, run_id=run, run_attempt=1)
            assert fx.callback(values, "claim", **facts).status == 200
            with fx.run_lock:
                fx.run_attempts[run, 1] = dict(fx.runs[run], status="completed", conclusion="cancelled")
                fx.runs[run].update(run_attempt=2, status="in_progress")
            assert eventually(lambda: item_state(fx, values) == "failed", seconds=8)
            before = fx.status()["items"]
            assert before[0]["reason"] == "run ended without final report"
            assert fx.status()["reservations"]["running"] == 0
            assert fx.callback(values, "claim", **dict(facts, run_attempt=2)).status == 409
            fx.runs[run].update(status="completed", conclusion="success")
            restart(fx, values, hard=True)
            assert fx.status()["items"] == before
            assert len(fx.dispatch_posts) == 1
            # Reopen the populated database as it would be left by the previous release.
            fx.process.terminate()
            fx.process.wait(timeout=10)
            epoch = subprocess.check_output([*cli, "probe", "-e", "SELECT epoch FROM control"], text=True)
            def sql(query):
                return subprocess.check_output([*cli, "probe", "-e", query], text=True)

            def legacy_control():
                sql("DROP TABLE dispatch_changes; ALTER TABLE control ADD paused BOOLEAN NOT NULL DEFAULT FALSE, "
                    "ADD paused_at BIGINT, ADD paused_by VARCHAR(255)")

            legacy_control()
            for version in range(13, 18):
                sql(f"UPDATE control SET version={version}")
                fx.restart()
                assert eventually(lambda: fx.process.poll() is not None)
                assert "upgrade through core-ci v2.0.6 first" in (fx.work / "daemon.log").read_text()
                assert sql("SELECT version FROM control").strip() == str(version)
                assert sql("SHOW TABLES LIKE 'dispatch_changes'") == "" and len(fx.dispatch_posts) == 1
            sql("UPDATE control SET version=18")
            proxy.arm("UPDATE control SET version=19", "before")
            fx.restart()
            assert proxy.fired.wait(15)
            assert eventually(lambda: fx.status()["discovery_ready"])
            assert not fx.status()["paused"] and len(fx.dispatch_posts) == 1
            assert sql("SELECT version FROM control").strip() == "25"
            assert sql("SELECT COUNT(*) FROM dispatch_changes").strip() == "0"
            fx.process.terminate()
            fx.process.wait(timeout=10)
            legacy_control()
            sql("UPDATE control SET version=18,paused=1")
            fx.restart()
            assert eventually(lambda: fx.status()["discovery_ready"])
            assert sql("SELECT epoch FROM control WHERE version=25") == epoch
            assert sql("SHOW COLUMNS FROM control LIKE 'paused%'") == ""
            assert fx.status()["items"] == before and len(fx.dispatch_posts) == 1
            assert fx.request("/").status == 200
            stream = Stream(fx)
            try:
                legacy = stream.next()[2]
                assert legacy["rows"]["dispatch_changes"] == [[[1],{"changed_at": None,"changed_by":"unavailable","paused":True}]]
            finally:
                stream.close()
            item = before[0]["id"]
            action = {"item": item, "request": values["request_id"], "attempt": 1}
            unauthenticated = fx.request("/api/acknowledge", json.dumps(action).encode(),
                                         {"Content-Type": "application/json", "Origin": fx.app}, browser=False)
            assert unauthenticated.status == 401
            assert fx.request("/").status == 200
            route = "/api/dashboard/items/" + quote(item, safe="")
            public = fx.status()["items"][0]
            assert "actions" not in public
            assert "actions" not in json.load(fx.request("/api/v1/items/" + quote(item,safe=""),browser=False))["attempts"][0]
            stream = Stream(fx)
            try:
                snap = stream.next()[2]
                key = next(k for k,r in rendered(snap)["items"].items() if r["id"]==item)
                allowed = snap["actions"][key]
                assert allowed == ["retry","acknowledge"] and public["attention"]
                item_detail = json.load(fx.request(route))
                assert item_detail["actions"] == allowed and item_detail["state_change"] == public["state_change"]
                assert item_detail["attempts"][0]["actions"] == ["retry"]
                detail = json.load(fx.request("/api/dashboard/repository/owner%2Fa"))
                assert detail["items"][0]["actions"] == allowed
                assert fx.post("/api/retry",dict(action,attempt=2))[0] == 409
                assert fx.post("/api/acknowledge",{"item":item,"state_change":public["state_change"]+1})[0] == 409
                assert fx.post("/api/acknowledge",{"item":item,"state_change":public["state_change"]})[0] == 200
                _, event, delta = stream.next()
                assert event == "patch" and delta["actions"] == {key:["retry"]} and delta["rows"]["state_acknowledgements"][0][0]==[public["state_change"]]
                assert json.load(fx.request(route))["attempts"][0]["actions"] == ["retry"]
            finally:
                stream.close()
            restart(fx, values, hard=True)
            assert fx.request("/").status == 200
            with fx.request("/events") as stream:
                assert stream.readline().strip() == b"event: snapshot"
                snapshot = json.loads(stream.readline().removeprefix(b"data: "))
                failure = next(row for row in rendered(snapshot)["items"].values() if row["id"] == item)
                assert failure["stage"] == "failed" and failure["acknowledged"] and not failure["attention"]
            history = json.loads(fx.request("/api/v1/items/" + quote(item, safe=""), browser=False).read())
            assert len(history["attempts"]) == 1 and not history["attempts"][0]["acknowledged"]
            assert len(fx.dispatch_posts) == 1
            assert sql("SELECT COUNT(*) FROM state_acknowledgements WHERE acknowledged_at IS NOT NULL AND acknowledged_by IS NOT NULL").strip() == "1"
            fx.process.terminate()
            fx.process.wait(timeout=10)
            sql("ALTER TABLE attempts ADD acknowledged BOOLEAN NOT NULL DEFAULT FALSE; UPDATE attempts SET acknowledged=TRUE; "
                "DROP TABLE state_acknowledgements; DROP TABLE item_state_changes; DROP TABLE availability_changes; ALTER TABLE publication_items DROP result, DROP failure, DROP reason; DROP TABLE attempt_actions; ALTER TABLE releases DROP admitted_at, DROP admitted_by; "
                "ALTER TABLE items DROP enrolled_at; UPDATE control SET version=19")
            proxy.arm("UPDATE control SET version=20", "before")
            fx.restart()
            assert proxy.fired.wait(15)
            assert eventually(lambda: fx.status()["discovery_ready"])
            assert sql("SELECT epoch FROM control WHERE version=25") == epoch
            assert sql("SELECT action,acted_at,acted_by FROM attempt_actions").strip() == "acknowledge\tNULL\tNULL"
            assert sql("SELECT admitted_at,admitted_by FROM releases").strip() == "NULL\tNULL"
            assert sql("SELECT COUNT(*) FROM item_state_changes h JOIN items i ON h.item_id=i.id "
                       "WHERE h.state=i.state AND h.attempt_id=i.attempt_id AND h.at IS NOT NULL").strip() == "1"
            assert sql("SELECT enrolled_at FROM items").strip() == "NULL"
            assert not sql("SHOW COLUMNS FROM attempts LIKE 'acknowledged'")
            assert not fx.status()["items"][0]["attention"]


def native_inventory(fx, values):
    doc = fx.plan(values)
    package = doc["package"]
    return json.dumps([dict(file=package + ".deb", name=package, version=doc["version"] + "-1~stable",
                            arch=doc["target"]["arch"], sha256="a" * 64, provides=[], runtime_dependencies=[])])


def publication_fields(fx, values, run, outcome="published"):
    plan = fx.plan(values)
    owner = dict(attempt=int(values["attempt"]), run_id=run, run_attempt=1)
    assert fx.callback(values, "claim", **owner).status == 200
    items = []
    for item in plan["items"]:
        splits = []
        for source in item["inventory"]:
            split = dict(source)
            split["path"] = "/".join(("apt", item["target"]["distribution"], "pool/main", item["package"],
                                      item["target"]["id"], split.pop("file")))
            split["served_sha256"] = split["sha256"]
            splits.append(split)
        items.append(dict(request=item["request"], outcome=outcome, inventory=splits))
    return dict(owner, status="finished", outcome="published", commit=hashlib.sha1(values["publication_id"].encode()).hexdigest(),
                result=json.dumps(dict(publication=values["publication_id"], items=items, retirements=plan["retirements"])))


def finish_build(fx, run, values):
    facts = dict(attempt=int(values["attempt"]), run_id=run, run_attempt=1)
    assert fx.callback(values, "claim", **facts).status == 200
    assert fx.callback(values, "report", **facts, status="finished", outcome="built", artifact_id=5,
                       artifact_digest="a" * 64, inventory=native_inventory(fx, values)).status == 200
    fx.runs[run].update(status="completed", conclusion="success")


def check_report_size(build):
    with database() as (_, _, environment, _), patch.dict(os.environ, environment), fixture(build, small=True) as fx:
        fx.ready()
        assert fx.webhook("owner/a") == 200
        run, values = fx.dispatches.get(timeout=12)
        owner = dict(attempt=int(values["attempt"]), run_id=run, run_attempt=1)
        assert fx.callback(values, "claim", **owner).status == 200
        inventory = [{"name": f"split-{index}", "file": f"split-{index}.deb", "provides": [], "version": "3.3.2-1.fc44", "arch": "aarch64", "sha256": "a" * 64,
                      "runtime_dependencies": [f"library-{number:02d}(ABI_VERSION)(64bit)" for number in range(45)]}
                     for index in range(79)]
        report = dict(owner, status="finished", outcome="built", artifact_id=5, artifact_digest="b" * 64,
                      inventory=json.dumps(inventory, separators=(",", ":")))
        assert 150_000 < len(urlencode(report).encode()) < 200_000
        assert fx.callback(values, "report", **report).status == 200
        padding = 1024 * 1024 - len(urlencode(dict(report, padding="")).encode())
        assert fx.callback(values, "report", **report, padding="x" * padding).status == 200
        assert fx.callback(values, "report", **report, padding="x" * (padding + 1)).status == 413
        oversized = b"x" * (64 * 1024 + 1)
        assert fx.request(fx.workflow_path(values) + "/report", oversized, browser=False).status == 401
        assert fx.request("/api/v1/publications/unknown/report", oversized, browser=False).status == 401
        for path in (fx.workflow_path(values) + "/claim", "/api/v1/requests/unknown/nested/report", "/api/dispatch-paused"):
            assert fx.request(path, oversized, browser=False).status == 413
    return None


def check_atomic_publication(build, apply_failure=False):
    executable = "coreci-test-apply-failure" if apply_failure else "core-ci"
    with database() as (proxy, cli, environment, _), patch.dict(os.environ, environment), fixture(build, small=True, executable=executable) as fx:
        fx.sources["owner/a"]["targets"] = ["t1"]
        fx.ready()
        assert fx.webhook("owner/a") == 200
        run, request = fx.dispatches.get(timeout=10)
        finish_build(fx, run, request)
        publisher, publication = fx.dispatches.get(timeout=10)
        fields = publication_fields(fx, publication, publisher)
        malformed = json.loads(fields["result"])
        malformed["items"][0]["inventory"][0]["path"] = "elsewhere/file"
        assert fx.callback(publication, "report", **dict(fields, result=json.dumps(malformed))).status == 400
        def facts():
            return subprocess.check_output([*cli, "probe", "-e",
                "SELECT COUNT(*) FROM outputs; SELECT COUNT(*) FROM inventory; SELECT COUNT(*) FROM rollback_points"], text=True).splitlines()
        assert facts() == ["0", "0", "0"]
        if not apply_failure:
            proxy.arm("INSERT INTO inventory", "before")
        assert fx.callback(publication, "report", **fields).status == 503
        if apply_failure:
            assert facts() == ["1", "1", "1"]
        else:
            assert proxy.fired.wait(5) and facts() == ["0", "0", "0"]
        assert eventually(lambda: fx.status()["discovery_ready"])
        assert fx.callback(publication, "report", **fields).status == 200
        assert facts() == ["1", "1", "1"]
        # Accepted reports release the writer while GitHub can still show the job running.
        path = f"/repos/Fixture/Workflows/actions/runs/{publisher}/attempts/1"
        probes = fx.api_requests.count(path)
        assert fx.runs[publisher]["status"] != "completed"
        assert fx.status()["reservations"]["publication"] == 0
        time.sleep(2.1)
        assert fx.api_requests.count(path) == probes
        restart(fx, request, publication, hard=True)
        assert facts() == ["1", "1", "1"] and item_state(fx, request) == "published"
        assert len(fx.dispatch_posts) == 2


def check_pending_publication(build):
    with database() as (_, _, environment, _), patch.dict(os.environ, environment), \
            fixture(build, small=True, coreci_options={"execution-deadline": "120"}) as fx:
        fx.sources["owner/a"]["targets"] = ["t1"]
        fx.ready()
        assert fx.webhook("owner/a") == 200
        run, request = fx.dispatches.get(timeout=10)
        finish_build(fx, run, request)
        publisher, publication = fx.dispatches.get(timeout=10)
        frozen = fx.plan_bytes(publication)
        assert fx.callback(publication, "claim", attempt=1, run_id=publisher, run_attempt=1).status == 200
        assert fx.callback(publication, "claim", attempt=1, run_id=publisher + 10, run_attempt=1).status == 409
        fx.runs[publisher].update(status="completed", conclusion="failure")
        assert eventually(lambda: fx.status()["publication_awaiting_report"] and fx.status()["reservations"]["publication"] == 0)
        run, retried = fx.dispatches.get(timeout=10)
        assert retried == dict(publication, attempt="2", title=publication["title"].removesuffix("attempt 1")+"attempt 2")
        assert fx.plan_bytes(retried) == frozen
        assert fx.status()["reservations"]["publication"] == 1
        fields = publication_fields(fx, retried, run, "already published")
        assert fx.callback(retried, "report", **fields).status == 200
        assert item_state(fx, request) == "published"
        path = f"/repos/Fixture/Workflows/actions/runs/{run}/attempts/1"
        probes = fx.api_requests.count(path)
        assert fx.runs[run]["status"] != "completed"
        assert fx.status()["reservations"]["publication"] == 0
        time.sleep(2.1)
        assert fx.api_requests.count(path) == probes
        assert len(fx.dispatch_posts) == 3


def check_restore(build):
    with database() as (_, cli, environment, _), patch.dict(os.environ, environment), fixture(build, small=True, virtual_clock=True) as fx:
        def fence(run, values):
            old = dict(attempt=int(values["attempt"]), run_id=run, run_attempt=1)
            fx.advance(121)
            fx.status()
            new_run, replacement = fx.dispatches.get(timeout=12)
            assert fx.workflow_path(replacement) == fx.workflow_path(values)
            assert int(replacement["attempt"]) == old["attempt"] + 1
            assert fx.plan_bytes(replacement) == fx.plan_bytes(values)
            for _ in range(2):
                rejected = fx.callback(values, "claim", **old)
                assert rejected.status == 409 and b"document" not in rejected.read()
                assert fx.callback(values, "report", **old, status="finished", outcome="failed").status == 409
            return new_run, replacement
        fx.sources["owner/a"]["targets"] = ["t1"]
        fx.ready()
        assert fx.webhook("owner/a") == 200
        build1, request1 = fx.dispatches.get(timeout=10)
        finish_build(fx, build1, request1)
        run1, pub1 = fx.dispatches.get(timeout=10)
        run1, pub1 = fence(run1, pub1)
        first = publication_fields(fx, pub1, run1)
        assert fx.callback(pub1, "report", **first).status == 200
        fx.runs[run1].update(status="completed", conclusion="success")
        assert fx.webhook("owner/a", "v2.0.0") == 200
        build2, request2 = fx.dispatches.get(timeout=10)
        finish_build(fx, build2, request2)
        run2, pub2 = fx.dispatches.get(timeout=10)
        second = publication_fields(fx, pub2, run2)
        assert fx.request("/").status == 200
        assert fx.post("/api/restore", {"target": "unknown"})[0] == 409
        assert fx.post("/api/restore", {"target": pub1["publication_id"]})[0] == 200
        assert fx.status()["paused"] and fx.dispatches.empty()
        stream = Stream(fx)
        try:
            paused = rendered(stream.next()[2])
            assert paused["paused_by"] == "restore" and paused["paused_at"] > 0
        finally:
            stream.close()
        assert fx.callback(pub2, "report", **second).status == 200
        fx.runs[run2].update(status="completed", conclusion="success")
        for pub, fields, state in ((pub1, first, "built"), (pub2, second, "published")):
            if pub == pub2:
                assert fx.post("/api/restore", {"target": pub2["publication_id"]})[0] == 200
            run, restore = fx.dispatches.get(timeout=10)
            assert set(restore) == {"restore_id", "attempt", "title"}
            assert f" · to publication {1 if pub == pub1 else 2} · attempt 1" in restore["title"]
            doc = fx.plan(restore)
            assert doc == dict(target=pub["publication_id"], commit=fields["commit"])
            assert any(r["target"] == doc["target"] and r["status"] == "active" for r in fx.status()["restores"].values())
            run, restore = fence(run, restore)
            owner = dict(attempt=int(restore["attempt"]), run_id=run, run_attempt=1)
            assert fx.callback(restore, "claim", **owner).status == 200
            report = dict(owner, status="finished", outcome="restored", **doc)
            assert fx.callback(restore, "report", **report).status == 200
            assert fx.callback(restore, "report", **report).status == 200
            fx.runs[run].update(status="completed", conclusion="success")
            assert eventually(lambda: fx.status()["reservations"]["publication"] == 0)
            assert fx.status()["paused"] and item_state(fx, request1) == "published" and item_state(fx, request2) == state
        restart(fx, pub1, pub2, request2, hard=True)
        assert fx.request("/").status == 200
        assert fx.post("/api/dispatch-paused", {"paused": False})[0] == 200
        assert not fx.status()["paused"] and fx.status()["slots"] == []
        assert [int(dispatch["attempt"]) for dispatch, _ in fx.dispatch_posts] == [1,1,2,1,1,1,2,1,2]
        with sse_clock(fx) as (freeze, _):
            at = int(fx.now()+2) * 1_000_000_000
            freeze(at)
            stream = Stream(fx)
            try:
                assert stream.next()[1] == "snapshot"
                assert fx.post("/api/restore", {"target": pub1["publication_id"]})[0] == 200
                run, restore = fx.dispatches.get(timeout=10)
                owner = dict(attempt=int(restore["attempt"]), run_id=run, run_attempt=1)
                assert fx.callback(restore, "claim", **owner).status == 200
                assert fx.callback(restore, "report", **owner, status="finished", outcome="restored", **fx.plan(restore)).status == 200
                freeze(at + 251_000_000)
                restore_states = []
                while not restore_states or restore_states[-1][1]["state"]!="restored":
                    _,kind,data=stream.next()
                    assert kind=="patch"
                    restore_states.extend(data.get("rows",{}).get("writer_state_changes",[]))
                assert [r["state"] for _,r in restore_states]==["waiting","active","restored"]
                assert [key for key,_ in restore_states]==sorted(key for key,_ in restore_states)
            finally:
                stream.close()
        def writer_history():
            rows=json.load(fx.request("/api/dashboard/timeline/publication?window=all"))["rows"]
            return rows["writer_state_changes"]
        history=writer_history()
        assert [r for r in history if r[0] in [c[0] for c in restore_states]]==restore_states
        pub_docs = {r["document_id"] for _,r in history if r["state"]=="published"}
        assert [r["state"] for _,r in history if r["document_id"] in pub_docs]==["active","published","active","published"]
        fx.restart(hard=True)
        assert eventually(lambda: fx.status()["discovery_ready"])
        fx.request("/").read()
        assert writer_history() == history
        fx.process.terminate()
        fx.process.wait(timeout=10)
        subprocess.run([*cli, "probe", "-e", "DROP TABLE writer_state_changes; UPDATE control SET version=21"], check=True)
        fx.restart()
        assert eventually(lambda: fx.status()["discovery_ready"])
        fx.request("/").read()
        seeded = writer_history()
        assert len(seeded) == len({r["document_id"] for _,r in history})
        assert {("publish" if r["document_id"] in pub_docs else "restore",r["state"]) for _,r in seeded} == {("publish","published"), ("restore","restored")}


def check_legacy_retry_placement(build):
    with database() as (proxy, cli, environment, _), patch.dict(os.environ, environment), fixture(build, small=True) as fx:
        fx.registry["repositories"] = ["owner/a"]
        fx.sources["owner/a"]["targets"] = ["t1"]
        fx.ready()
        assert fx.webhook("owner/a") == 200
        run, first = fx.dispatches.get(timeout=12)
        owner = dict(attempt=1, run_id=run, run_attempt=1)
        assert fx.callback(first, "claim", **owner).status == 200
        assert fx.callback(first, "report", **owner, status="finished", outcome="failed", reason="compiler failure").status == 200
        product = fx.status()["items"][0]["identity"]
        fx.process.terminate()
        fx.process.wait(timeout=10)
        # Schema 17 froze placement in both the request body and the product identity.
        old = "arm." + first["request_id"].split(".", 1)[1]
        stored = dict(fx.plan(first), target=dict(fx.plan(first)["target"], runner="legacy-arm", emulated=False))
        frozen = json.dumps(stored, separators=(",", ":")).encode()
        sql = ("UPDATE documents SET operation=UNHEX('%s'),body=UNHEX('%s') WHERE operation=UNHEX('%s')"
               % (old.encode().hex(), frozen.hex(), first["request_id"].encode().hex()))
        # Schema 18 already migrated the selected identity while preserving the original body.
        subprocess.run([*cli, "probe", "-e", sql], check=True)
        fx.restart()
        assert eventually(lambda: fx.status()["discovery_ready"])
        assert fx.status()["items"][0]["identity"] == product
        assert fx.request("/").status == 200
        target = fx.catalog["targets"][0]
        fx.catalog["runners"]["new-x64"] = dict(runner_arch="X64")
        for field, value in (("runner","new-x64"), ("emulated",True)):
            target[field] = value
            assert fx.post("/api/reconcile", {})[0] == 200
            assert len(fx.dispatch_posts) == 1
        fx.restart(hard=True)
        assert eventually(lambda: fx.status()["discovery_ready"])
        assert fx.request("/").status == 200
        item = fx.status()["items"][0]
        assert item["request"] == old and item["state"] == "failed"
        assert len(fx.dispatch_posts) == 1 and fx.status()["reservations"]["queued"] == 0
        assert fx.post("/api/retry", dict(item=item["id"], request=old, attempt=1))[0] == 200
        run, retry = fx.dispatches.get(timeout=12)
        assert (retry["request_id"], retry["attempt"], retry["target"]) == (old, "2", target["id"])
        assert fx.plan_bytes(retry) == frozen and fx.status()["items"][0]["revision"] == stored["revision"]
        assert fx.callback(retry, "claim", attempt=2, run_id=run, run_attempt=1).status == 200


def check_repository_policy(build):
    with database() as (_, _, environment, _), patch.dict(os.environ, environment):
        with fixture(build, small=True) as fx:
            repo = "owner/unknown-deb-project"
            native = fx.catalog["targets"][0]
            fx.catalog["targets"] = [dict(native, id=family, family=family) for family in ("deb", "rpm", "ipk", "apk")]
            fx.registry["repositories"] = [repo]
            fx.sources[repo] = dict(package="unlisted", title="Unlisted", releases=">=1", depends_on=[],
                                    build=dict(deb="ci/hooks/build-deb.sh"),
                                    build_dependencies={"deb@test-stable-test": ["example-dependency"]},
                                    targets=["deb", "rpm", "ipk", "apk"])
            fx.tags[repo] = {"v1.2.3": "a" * 40}
            fx.ready()
            _, request = fx.dispatches.get(timeout=12)
            assert request["target"] == "deb" and request["request_id"].startswith("b.")
            inputs = fx.plan(request)
            assert inputs["repository"] == repo and inputs["version"] == "1.2.3" and inputs["target"]["family"] == "deb"
            assert {"runner", "runner_prefix", "emulated"}.isdisjoint(inputs["target"])
            statuses = {item["target"]: item for item in fx.status()["items"]}
            for family in ("rpm", "ipk", "apk"):
                item = statuses[family]
                assert item["state"] == "enrolled" and item["condition"] == "unsupported"
                assert item["reason"] == f"no {family} hook declared" and not item.get("attempt")
            assert fx.status()["reservations"]["queued"] == 1
            frozen = fx.plan_bytes(request)
            assert fx.request("/").status == 200
            for malformed in ({}, [{}], [{"name": 1}], "invalid"):
                fx.tag_responses[repo] = malformed
                assert fx.post("/api/reconcile", {})[0] == 503
                assert fx.plan_bytes(request) == frozen

    return None


if __name__ == "__main__":
    build = Path(sys.argv[1]).resolve()
    mode = sys.argv[2] if len(sys.argv) > 2 else "Http"
    failures = {"Http_Dispatch_4xx": 422, "Http_Dispatch_5xx": 503, "Http_Dispatch_Connection": 0}
    streams = {"Http_SseCoalescing": check_sse_coalescing, "Http_SseExpiry": check_sse_expiry,
               "Http_SseUnchangedRun": check_sse_unchanged_run, "Http_SseRevocation": check_sse_revocation, "Http_SseKeepalive": check_sse_keepalive}
    if mode in {"Http_StreamRows", "Http_StreamResume"}:
        from stream_rows import compare, resume_limits
        with database() as (_, cli, environment, _), patch.dict(os.environ, environment), fixture(build, small=True, virtual_clock=True) as fx:
            fx.ready()
            # Issue the real fixture login before freezing the daemon clock at the cutoff.
            with fx.request("/") as page:
                assert page.status == 200
            with sse_clock(fx) as (freeze, wall):
                if mode == "Http_StreamRows":
                    compare(fx, cli, freeze, wall)
                else:
                    resume_limits(fx, freeze, wall)
    elif mode == "Http_Recovery":
        check_recovery(build)
    elif mode == "Http_Auth":
        with database() as (_, _, environment, _), patch.dict(os.environ, environment), fixture(build, small=True, virtual_clock=True) as fx:
            auth_checks(fx)
    elif mode == "ListenerRecovery":
        check_listener_recovery(build)
    elif mode == "Http_Dashboard":
        check_dashboard(build)
    elif mode in streams:
        with database() as (_, cli, environment, _), patch.dict(os.environ, environment), \
                fixture(build, small=True, virtual_clock=True) as fx:
            fx.ready()
            streams[mode](fx, cli)
    elif mode in failures:
        check_dispatch(build, failures[mode])
    elif mode == "Http_Claimed_Cancel":
        for observe_first in (False, True):
            check_claimed_cancellation(build, observe_first)
    elif mode.startswith("Http_Kill_"):
        check_hard_restart(build, mode.removeprefix("Http_Kill_").lower())
    elif mode == "Http_Pagination":
        check_pagination(build)
    elif mode == "Http_CatalogWaves":
        check_catalog_waves(build)
    elif mode == "Http_WaveUpgrade":
        check_wave_upgrade(build)
    elif mode == "Http_Rerun":
        check_rerun(build)
    elif mode == "Http_Report_Size":
        check_report_size(build)
    elif mode in ("Http_Atomic_Publication", "Http_Apply_Recovery"):
        check_atomic_publication(build, mode == "Http_Apply_Recovery")
    elif mode == "Http_Publish_Pending":
        check_pending_publication(build)
    elif mode == "Http_Repository_Policy":
        check_repository_policy(build)
        check_legacy_retry_placement(build)
    elif mode == "DashboardGuidance":
        check_dashboard_guidance(build)
    elif mode == "DispatchTitles":
        check_titles(build, ["alpha","beta","gamma","delta"], "+1 release (1 build)")
        check_titles(build, ["alpha","beta","gamma","delta","epsilon"], "+2 releases (2 builds)")
    elif mode == "ClaimDeadline":
        check_deadline_race(build)
    elif mode == "Http_Restore":
        check_restore(build)
    else:
        check(build)
