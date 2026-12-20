"""Offline Revision 4 replay. Run with Python 3, without -O. No network or daemon access."""
from copy import deepcopy
from pathlib import Path
import json

ROOT = Path(__file__).resolve().parent


def read(name):
    return json.loads((ROOT / name).read_text(encoding="utf-8"))


def frames(name):
    result = []
    for frame in (ROOT / name).read_text(encoding="utf-8").strip().split("\n\n"):
        fields = dict(line.split(": ", 1) for line in frame.splitlines())
        result.append((fields["event"], fields.get("id"), json.loads(fields["data"])))
    return result


def install(before, event):
    """Build the complete next state before exposing any of it to the caller."""
    kind, cursor, data = event
    model = deepcopy(before)
    if kind == "caught-up":
        assert cursor is None and data == model["cursor"]
    else:
        if kind == "snapshot":
            model = {"keys": data["keys"], "rows": {}, "run": data["run"]}
        else:
            assert kind == "patch" and data["version"] == model["version"] + 1
        assert cursor == model["run"] + ":" + str(data["version"])
        for table, records in data.get("rows", {}).items():
            rows = model["rows"].setdefault(table, {})
            for parts, columns in records:
                names = model["keys"][table]
                assert len(parts) == len(names)
                key = tuple(str(v) for v in parts)
                if columns is None:
                    rows.pop(key, None)
                else:
                    row = rows.setdefault(key, dict(zip(names, parts)))
                    assert set(names).isdisjoint(columns)
                    row.update(columns)

        for name, value in data.items():
            if name in ("actions", "failures", "waves", "last_build_seconds", "output_waves"):
                mapping = model.setdefault(name, {})
                for key, entry in value.items():
                    if name == "failures" and entry is None:
                        mapping.pop(key, None)
                    else:
                        mapping[key] = deepcopy(entry)
            elif name in ("tries", "publication_ids"):
                identities = model.setdefault(name, {})
                for entry in value:
                    identities.setdefault(str(entry["id"] if name == "tries" else entry), entry)
            elif name != "rows":
                model[name] = deepcopy(value)
        model["cursor"] = cursor
    return model


def replay(sequence, initial=None):
    state = initial
    versions = {}
    for event in sequence:
        state = install(state, event)
        versions[state["version"]] = state
    return versions


def bodies(index):
    files = {f["file"]: read(f["file"]) for f in index["commands"]}
    for request in index["reads"]:
        exchange = files[request["file"]]["reads"][request["path"]]
        assert request["method"] == "GET" and exchange["status"] == request["status"]
    assert len(index["commands"]) == sum(len(v["commands"]) for v in files.values())
    for request in index["commands"]:
        exchange = files[request["file"]]["commands"][request["position"]]
        for field in ("method", "path", "body", "status"):
            assert exchange[field] == request[field]
        assert exchange["method"] == "POST"
        response = exchange["response"]
        assert response["error"] is (exchange["status"] >= 400)
        if response["error"]:
            assert response["code"] and response["message"]

    reads = files["build.json"]["reads"]
    def result(path):
        return reads["/api/" + path]["response"]
    item = result("v1/status.json")["items"][0]
    key = item["id"].replace("/", "%2F")
    assert set(result("v1/items/"+key)) == {"attempts", "entries"}
    assert result("dashboard/repository/absent")["items"] == []
    attempt = result("dashboard/items/"+key)["attempts"][0]
    target = dict(item=item["id"], request=attempt["request"], attempt=attempt["attempt"])
    assert files["build.json"]["commands"][-1]["body"] == target
    assert result("builds/1")["actions"] == ["retry", "acknowledge"]
    assert result("tries/1")["actions"] == ["retry"]
    assert result("dispatch-changes")["keys"] == {"dispatch_changes":["id"]}
    wave = result("waves/2?representation=2")["rows"]
    assert [row["dispatch"] for _, row in wave["wave_changes"]] == ["paused", "active"]
    assert dict((k[0], row) for k,row in wave["wave_events"])[2]["settled_at"] is not None

    mixed = files["mixed.json"]["reads"]
    assert "<svg" in mixed["/api/v1/badge/a/t1.svg"]["response"]
    publication = mixed["/api/publications/1"]["response"]
    assert publication["refusals"] == {"retry":{"code":"not_failed"}}
    assert [r["result"] for _,r in publication["rows"]["publication_items"]] == ["rejected","published"]
    assert len(files["settings.json"]["after"]["rows"]["rebuild_setting_changes"]) == 4
    restores = files["restore.json"]["after"]["waves"].values()
    assert {w["restore_id"]:w["started_by"] for w in restores if w["kind"]=="restore"} == {1:"Fixture",2:"Second",3:"Second"}
    for file, verb in [("terminal.json","rebuild"),("writer.json","retry")]:
        scenario = files[file]
        accepted = [cmd for cmd in scenario["commands"] if cmd["path"]=="/api/"+verb and cmd["status"]==200]
        events = sorted((w for w in scenario["after"]["waves"].values() if w["kind"]=="retry"),key=lambda w:w["id"])
        assert len(accepted) == len(events) == 3
        assert len({w["repeated_attempt_id"] for w in events}) == 1
        assert [cmd["body"].get("expected_canceled_event_id") for cmd in accepted] == [None,events[0]["id"],events[1]["id"]]
        assert [w.get("dispatch","active") for w in events] == ["canceled","canceled","active"]
        assert all(w["requested_action"] == verb for w in events)
    print("REST",len(index["reads"]),"reads and",len(index["commands"]),"command exchanges")


def history(file):
    evidence = read(file)
    initial = evidence["snapshot"]
    records = [initial] + evidence["patches"]
    events = [("patch" if i else "snapshot",initial["run"]+":"+str(r["version"]),r) for i,r in enumerate(records)]
    versions = replay(events)
    # Seek backwards, forwards and before the first baseline without altering live ingestion.
    assert versions.get(initial["version"]-1) is None
    for cursor in list(reversed(versions)) + list(versions):
        prefix = events[:cursor-initial["version"]+1]
        assert replay(prefix)[cursor] == versions[cursor]
    return versions[evidence["fixed_version"]], versions[records[-1]["version"]]


def retirement(index):
    exchanges = [json.loads(line) for line in (ROOT / index["file"]).read_text().splitlines()]
    assert len(exchanges) == index["records"]
    snapshots = [install(None,(r["event"],r["id"],r["data"])) for r in exchanges if r["path"]=="/events"]
    assert len(snapshots)==4 and snapshots[0]["run"]!=snapshots[1]["run"]
    assert len([r for r in exchanges if r["path"]=="/api/retry"]) == 1
    original = snapshots[0]["rows"]["publications"][("4",)]
    assert original["status"]=="failed" and original["reason"] and original["pending_event_id"] is None
    for snapshot in snapshots:
        tables = snapshot["rows"]
        assert tables["publications"][("4",)]==original
        assert tables["items"][("4",)]["disposition"]=="publication failed"
        assert set(tables["publication_retirements"])=={("4","1")}
        assert tables["outputs"][("1",)]["effective"] and not tables.get("retention_marks")
    assert [state["rows"]["publications"][("5",)]["status"] for state in snapshots[-2:]] == ["active","published"]
    details = [r["response"] for r in exchanges if r["path"]=="/api/publications/4"]
    assert details[2]["refusals"]=={"retry":{"code":"writer_busy"}}
    assert details[1]["expected_canceled_event_id"] == details[3]["expected_canceled_event_id"]
    print("T6 failed plan preserved across restart and independent writer completion")


def main():
    if not __debug__:
        raise RuntimeError("Run Python without -O to enable contract checks")
    index = read("requests.json")
    bodies(index)
    live, resume = frames("live.sse"), frames("resume.sse")
    cursor = index["streams"][1]["headers"]["Last-Event-ID"]
    assert live[0][1] == cursor == read("build.json")["last_event_id"]
    assert resume == live[1:] + [("caught-up",None,"r1:18")]
    state = replay(live)
    assert replay(resume,state[8]) == {k:v for k,v in state.items() if k>8}
    assert state[9]["waves"]["2"]["dispatch"]=="paused" and state[9]["waves"]["2"]["running"]
    assert state[11]["failures"]["1"]["attention"] and not state[14]["failures"]["1"]["attention"]
    assert "state_changes" not in state[13]["waves"]["2"]
    assert state[16]["actions"]["1"]==[] and "1" not in state[16]["failures"]
    assert state[16]["timing_seconds"]["batch"]==37 and "timing_seconds" not in live[8][2]
    assert state[18]["keys"]=={k:v["key"] for k,v in read("rows.json").items()}
    assert state[18]["rows"]["state_acknowledgements"]
    print("R11",cursor,"through",state[18]["cursor"],"continuous and resumed views agree")

    fixed, latest = history("late.json")
    writer = fixed["rows"]["attempts"][("2",)]
    assert writer["run_id"]=="9007199254740994" and writer["completed_at"] and writer["outcome"] is None
    assert latest["rows"]["attempts"][("2",)]["outcome"]=="published"
    assert latest["rows"]["publications"][("1",)]["status"]=="published"
    fixed, latest = history("shared.json")
    assert fixed["failures"]["3"]["attention"]
    assert all(not latest["failures"][k]["attention"] for k in ("3","4","5"))
    assert any(len(t["waves"])==2 for t in fixed["tries"].values())
    print("Historical cursors retained, missing baseline unknown, late and shared evidence checked")
    retirement(index["regression"])


if __name__ == "__main__":
    main()
