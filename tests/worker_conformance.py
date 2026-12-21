"""Opt-in offline integration: python3 -B tests/worker_conformance.py BUILD PACKAGES."""
from pathlib import Path
import hashlib
import json
import os
import sys
from unittest.mock import patch

from dashboard_qualification import local, post, restart, eventually

sys.path.insert(0, str(Path(sys.argv[2]).resolve() / "tests"))
from test_publish import PublisherTests, command, digest, publisher
from common import version
from metadata import metadata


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
        lost_reply(Path(sys.argv[1]).resolve())
