"""Opt-in offline integration: python3 -B tests/worker_conformance.py BUILD PACKAGES."""
from contextlib import chdir
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import parse_qsl
import runpy
import time
import hashlib
import json
import os
import sys
from unittest.mock import patch

from dashboard_qualification import local, post, restart, eventually

sys.path.insert(0, str(Path(sys.argv[2]).resolve() / "tests"))
from test_publish import PublisherTests, command, digest, publisher
from build import identity, validate_manifest, validate_native
from common import version
from metadata import metadata


def signed_report(fx, task, run, unit, inventory):
    # Capture the worker's exact bytes at its transport boundary. Send them to
    # the loopback daemon with the fixture's TLS context and no header changes.
    script = Path(publisher.__file__).with_name("common.py")
    with TemporaryDirectory() as work, chdir(work):
        Path(".document").write_bytes(fx.plan_bytes(task))
        Path("artifact").mkdir()
        Path("artifact/manifest.json").write_text('{"timings":{}}')
        Path("artifact/inventory.json").write_text(json.dumps(inventory))
        with patch.dict(os.environ, CORECI_ORIGIN="https://fixture.invalid", CORECI_CALLBACK_SECRET="fixture-callback",
                        REQUEST_ID=task["request_id"], ATTEMPT=task["attempt"], GITHUB_RUN_ID=str(run),
                        GITHUB_RUN_ATTEMPT="1", JOB_STATUS="success", ARTIFACT_ID="7",
                        ARTIFACT_DIGEST="a"*64, UPLOAD_STARTED=str(int(time.time()))), \
                patch("urllib.request.build_opener") as opener, patch.object(sys, "argv", ["common.py", "finished", "requests"]):
            response = opener.return_value.open.return_value.__enter__.return_value
            response.status, response.headers, response.read.return_value = 200, {}, b""
            runpy.run_path(str(script), run_name="__main__")
            opener.return_value.open.assert_called_once()
            wire = opener.return_value.open.call_args.args[0]

    assert wire.selector == fx.workflow_path(task) + "/report"
    fields = dict(parse_qsl(wire.data.decode()))
    assert fields.get("verification") == (None if unit["contract"] == "Y" else "Y-check-1")

    return wire, fields


def proof_vectors(build, packages):
    targets = {"debian-trixie-amd64", "fedora-43-x86_64", "openwrt-24.10-x86_64", "openwrt-25.12-x86_64"}

    def configure(fx):
        fx.catalog = json.loads((packages / "ci/targets.json").read_bytes())
        fx.sources["owner/a"].update(targets=sorted(targets))
        fx.sources["owner/a"]["build"].update(openwrt="ci/openwrt.sh", openwrt_register="ci/register.sh")

    with local(build, configure=configure, **{"batch-delay": "300"}) as fx:
        for contract, tag in (("Y-check-1", "check/v1.0.0"), ("Y", "v1.0.0")):
            assert fx.webhook("owner/a", tag) == 200
            seen = set()
            for _ in targets:
                run, task = fx.dispatches.get(timeout=12)
                unit = fx.plan(task)
                target = unit["target"]
                family = target["family"]
                seen.add(target["id"])
                assert unit["contract"] == contract
                assert fx.callback(task, "claim", attempt=1, run_id=run, run_attempt=1).status == 200
                rows = []
                for arch in (target["arch"], "all", "noarch"):
                    name = "fixture-" + arch
                    rows.append(dict(name=name, file=name + "." + family, version=version(unit, target), arch=arch,
                                     sha256="b"*64, provides=[], runtime_dependencies=[]))

                def validate(records):
                    identities = set()
                    for row in records:
                        validate_native(unit, row, identities)
                    manifest = dict(unit=identity(unit), target=target["id"], request=task["request_id"], attempt=1,
                                    files={row["file"]: row["sha256"] for row in records})
                    item = dict(unit, request=task["request_id"], attempt=1, inventory=records)
                    validate_manifest(item, manifest, records, {"manifest.json", "inventory.json", *manifest["files"]})

                validate(rows)
                wire, body = signed_report(fx, task, run, unit, rows)

                def report(**changes):
                    return fx.callback(task, "report", **dict(body, **changes)).status

                if contract == "Y-check-1":
                    assert fx.callback(task, "report", **{k: v for k, v in body.items() if k != "verification"}).status == 400
                    assert report(verification="Y") == report(outcome="failed") == 400
                    other = "rpm" if family == "deb" else "deb"
                    for change in (dict(file="wrong." + other), dict(version=version(unit, target) + "0"), dict(arch="foreign")):
                        invalid = [*rows[:2], dict(rows[2], **change)]
                        try:
                            validate(invalid)
                        except ValueError:
                            assert report(inventory=json.dumps(invalid)) == 400, change
                        else:
                            raise AssertionError(change)
                else:
                    assert report(verification="Y-check-1") == 400

                for _ in range(2):
                    reply = fx.request(wire.selector, wire.data, wire.headers, browser=False)
                    assert reply.status == 200, (reply.status, reply.read())
                assert report(artifact_id=8) == report(verification="foreign") == 409
                fx.runs[run].update(status="completed", conclusion="success")
                print(contract, target["id"], rows[0]["version"], "signed and replayed", flush=True)

            assert seen == targets
            restart(fx)
            expected = "passed" if contract == "Y-check-1" else "built"
            assert fx.sql(f"SELECT COUNT(*) FROM items WHERE state='{expected}'") == "4"
            assert fx.sql("SELECT COUNT(*) FROM publications") == "0" and fx.dispatches.empty()


def lost_reply(build):
    def configure(fx):
        fx.catalog["targets"][0].update(distribution="debian", release="13", codename="trixie", arch="amd64")

    with local(build, names="abc", clock=True, configure=configure, **{"run-poll": "1"}) as fx:
        actor = PublisherTests()
        actor.setUp()
        try:
            head = actor.initialize_feed([])
            key = actor.signing_key()
            files = {}

            def dispatch():
                return fx.dispatches.get(timeout=15)

            def deb(name, tag):
                assert fx.webhook("owner/" + name, tag) == 200
                run, task = dispatch()
                unit = fx.plan(task)
                target = unit["target"]
                owner = dict(attempt=1, run_id=run, run_attempt=1)
                assert fx.callback(task, "claim", **owner).status == 200
                directory = actor.root / (name + tag)
                control = directory / "DEBIAN"
                control.mkdir(parents=True)
                package = "fixture-" + name
                (control / "control").write_text(
                    f"Package: {package}\nVersion: {version(unit, target)}\nArchitecture: amd64\n"
                    "Maintainer: Test <test@example.invalid>\nDescription: test\n")
                path = directory.with_suffix(".deb")
                command("dpkg-deb", "--build", "--root-owner-group", str(directory), str(path))
                files[task["request_id"]] = path
                record = dict(metadata("deb", path), file=path.name, sha256=digest(path))
                assert fx.callback(task, "report", **owner, status="finished", outcome="built", artifact_id=5,
                                   artifact_digest="a"*64, inventory=json.dumps([record])).status == 200
                fx.runs[run].update(status="completed", conclusion="success")

            def claim(run, task):
                owner = dict(attempt=task["attempt"], run_id=run, run_attempt=1)
                grant = json.load(fx.callback(task, "claim", **owner))
                assert grant["document"].encode() == fx.plan_bytes(task)
                actor.workflow.owner = dict(id=task["publication_id"])
                publisher.check_plan(fx.plan(task), actor.workflow)
                return owner

            def accept(run, task, owner):
                reply = actor.workflow.report.call_args.kwargs
                for _ in range(2):
                    assert fx.callback(task, "report", **owner, status="finished", **reply).status == 200
                fx.runs[run].update(status="completed", conclusion="success")

            points = []
            for n in range(1, 4):
                deb("a", f"v{n}.0.0")
                run, task = dispatch()
                owner = claim(run, task)
                _, head = actor.execute_plan(fx.plan(task), files, key)
                accept(run, task, owner)
                points.append(dict(name=task["publication_id"], commit=head))

            fx.settings["coreci"]["batch-delay"] = "30"
            fx.write_config()
            restart(fx)
            deb("b", "v1.0.0")
            deb("c", "v1.0.0")
            post(fx, "dispatch-paused", dict(paused=True))
            fx.process.terminate()
            fx.process.wait(timeout=10)
            fx.sql("UPDATE outputs SET published_at=published_at-604805 WHERE id=1")
            restart(fx)
            fx.advance(31)
            post(fx, "dispatch-paused", dict(paused=False))
            run, task = dispatch()
            first = claim(run, task)
            frozen = fx.plan_bytes(task)
            plan = json.loads(frozen)
            assert plan["rotate"] == points[0] and plan["predecessor"] == points[-1]["name"]
            assert len(plan["items"]) == 2 and len(plan["retirements"]) == 1
            assert fx.sql("SELECT * FROM retention_marks") == "1\t4"
            actor.workflow.report.side_effect = TimeoutError()
            with actor.assertRaises(TimeoutError):
                actor.execute_plan(plan, files, key)
            refs = publisher.remote_refs("refs/*")
            assert publisher.ROLLBACK + points[0]["name"] not in refs
            commit = refs[publisher.HEAD]
            assert refs[publisher.ROLLBACK + plan["publication"]] == commit
            assert command("git", "cat-file", "-p", commit).splitlines()[1] == "parent " + head
            fx.process.terminate()
            fx.process.wait(timeout=10)
            fx.tags["owner/b"] = {"check/v1.0.0": "b"*40}
            fx.sql("UPDATE releases SET check_number=1 WHERE id=4")
            fx.runs[run].update(status="completed", conclusion="failure")
            restart(fx)
            fx.advance(5)
            fx.status()
            assert eventually(lambda: fx.sql("SELECT run_state FROM attempts WHERE document_id=(SELECT document_id FROM publications WHERE id=4) AND number=1") == "completed")
            fx.advance(5)
            fx.status()
            run, second = dispatch()
            assert second["attempt"] == "2" and fx.plan_bytes(second) == frozen
            assert fx.sql("SELECT * FROM retention_marks") == "1\t4"
            assert fx.sql("SELECT rotate_point FROM publications WHERE id=4") == "1"
            again = claim(run, second)
            actor.workflow.report.side_effect = None
            with patch("publish.prepare") as prepare, patch("publish.prepare_push") as push:
                publisher.publish(fx.plan(second), actor.workflow, actor.root)
            prepare.assert_not_called()
            push.assert_not_called()
            assert refs == publisher.remote_refs("refs/*")
            reply = actor.workflow.report.call_args.kwargs
            assert reply["commit"] == commit
            assert all(i["outcome"] == "already published" for i in json.loads(reply["result"])["items"])
            assert fx.callback(task, "report", **first, status="finished", **reply).status == 409
            accept(run, second, again)
            for _ in range(2):
                restart(fx)
                assert fx.sql("SELECT COUNT(*) FROM outputs WHERE effective") == "4"
                assert fx.sql("SELECT COUNT(*) FROM publications WHERE status='published'") == "4"
                assert not fx.sql("SELECT * FROM retention_marks") and fx.dispatches.empty()
            print("lost report recovered", plan["publication"], hashlib.sha256(frozen).hexdigest(),
                  "parent", head, "commit", commit, "rotated", points[0], flush=True)
        finally:
            actor.doCleanups()


if __name__ == "__main__":
    with patch.dict(os.environ, GIT_ALLOW_PROTOCOL="file"):
        directory = Path(sys.argv[1]).resolve()
        proof_vectors(directory, Path(sys.argv[2]).resolve())
        lost_reply(directory)
