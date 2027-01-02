#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
scenario=$1
base=$2
binary=$3
daemon=$4
build=$(dirname "$binary")
log="$build/test-$scenario-$base.log"
trace=(--trace)
if nm -D "$binary" | rg '__asan_init' >/dev/null; then
    trace=()
fi
args=()
profile=$scenario
if [[ $scenario == restart ]]; then
    # Leave time to interrupt a claimed job while other jobs share the wave.
    profile="$build/registry-restart.conf"
    cp "$root/scenarios/deterministic.conf" "$profile"
    echo 'phase-ms="*tools/build.py*:1400,*apt-get update*:1400"' >> "$profile"
    args=(--slots 4)
elif [[ $scenario == cancel ]]; then
    profile="$build/registry-cancel.conf"
    cp "$root/scenarios/deterministic.conf" "$profile"
    echo 'phase-ms="*tools/build.py*:2000"' >> "$profile"
fi
"$root/scripts/run-coreci.sh" "${args[@]}" --simulator "$binary" --daemon "$daemon" --scenario "$profile" --base-port "$base" --keep "${trace[@]}" >"$log" 2>&1 &
launcher=$!
state=
simulator_pid=
succeeded=false
cleanup(){
    if [[ -n $simulator_pid ]]; then kill -CONT "$simulator_pid" 2>/dev/null || true; fi
    kill -TERM "$launcher" 2>/dev/null || true
    wait "$launcher" || true
    if [[ -d $state ]] && rg -q 'ERROR: (Address|Leak)Sanitizer|runtime error:' "$state"/{coreci,simulator}.log; then
        echo "Sanitizer diagnostic in $state" >&2; exit 1
    fi
    if $succeeded && [[ $state == /tmp/codex/artifacts/core-ci/githubsim/run/* ]]; then
        rm -rf -- "$state"
    else
        echo "Diagnostics in $log and $state" >&2
    fi
}
trap cleanup EXIT
until [[ -n $state && -f $state/test.crt ]] && rg -q '^Dashboard ' "$log"; do
    kill -0 "$launcher" || { tail -12 "$log"; exit 1; }
    state=$(awk '/^Run directory/{print $3}' "$log")
    sleep .2
done
origin="https://localhost:$((base+1))"
http=(curl --noproxy '*' -fsS --max-time 8 --cacert "$state/test.crt")
group=$(cd "$root/../.." && pwd)
cancelled=
if [[ $scenario == cancel ]]; then
    sim="https://localhost:$base"
    token=$(bash "$root/tests/installation-token.sh" "$sim" "$state/test.key" --cacert "$state/test.crt")
    deadline=$((SECONDS+60))
    until [[ -n $cancelled ]]; do
        (( SECONDS < deadline )); kill -0 "$launcher"
        "${http[@]}" "$origin/api/v1/status.json" -o "$state/status"
        cancelled=$(jq -r 'first(.items[] | select(.verification_only and .stage=="build_running") | .id) // empty' "$state/status")
        if [[ -z $cancelled ]]; then sleep .05; fi
    done
    run=$(jq -r --arg id "$cancelled" '.items[] | select(.id==$id) | .run' "$state/status")
    url="$sim/repos/SNodeC/Packages/actions/runs/$run"
    until jq -es --argjson run "$run" 'any(.[]; .run==$run and .event=="phase" and .label=="python3 tools/build.py")' "$state/events.jsonl" >/dev/null; do
        (( SECONDS < deadline )); kill -0 "$launcher"; sleep .05
    done
    [[ $("${http[@]}" -H "Authorization: Bearer $token" -X POST "$url/cancel" -o /dev/null -w '%{http_code}') == 202 ]]
    echo "Cancelled claimed Check $cancelled in run $run"
fi

# Derive expected identities from Git, independently of discovery and the event log.
git -C "$group/Packages" show HEAD:ci/registry.json | jq -r '.repositories[]' |
while IFS=/ read -r owner name; do
    repo="$group/$name"
    declaration=$(git -C "$repo" show origin/HEAD:ci/packages.json)
    git -C "$repo" tag --list --sort=version:refname 'v*' 'check/v*' |
    jq -Rrn --argjson pkg "$declaration" --arg repo "$owner/$name" --arg scenario "$scenario" --arg cancelled "$cancelled" '
        def components: (split(".") | map(tonumber)) + [0,0] | .[:3];
        def supports($version):
            split(",") | all(.[];
                capture("^(?<op>>=|>|<=|<|==)(?<bound>[0-9.]+)$") |
                (.bound | components) as $bound |
                if .op==">=" then $version >= $bound
                elif .op==">" then $version > $bound
                elif .op=="<=" then $version <= $bound
                elif .op=="<" then $version < $bound
                else $version == $bound end);

        # A fresh registry admits the newest Stable and the first run of each Check.
        [inputs | capture("^(?<check>check/)?v(?<version>(0|[1-9][0-9]*)([.](0|[1-9][0-9]*)){2})$")] as $tags |
        (last($tags[] | select(.check==null)), ($tags[] | select(.check))) |
        (.check!=null) as $check |
        (.version + (if $check then "+check.1" else "" end)) as $version |
        (.version | components) as $numbers |
        (if ($pkg.releases | supports($numbers) | not) then ["enrolled","unsupported"]
         elif $scenario=="snode-failure" then
             if $repo=="SNodeC/snode.c" then ["failed",""] else ["enrolled","blocked"] end
         elif $check then ["passed",""] else ["published",""] end) as $result |
        $pkg.targets[] | ([$pkg.package,$version,.] | join("/")) as $id |
        [$id,$repo,$check] + (if $check and $id==$cancelled then ["failed",""] else $result end) | @tsv'
done | sort > "$state/expected"
if [[ $scenario == restart ]]; then
    simulator_pid=$(pgrep -P "$launcher" -x githubsim)
    for kind in build publication; do
        deadline=$((SECONDS+140))
        restarted=false
        until $restarted || ((SECONDS>=deadline)); do
            if "${http[@]}" "$origin/api/v1/status.json" -o "$state/status" 2>/dev/null &&
               jq -e --arg k "$kind" '.slots[]|select(.kind==$k and .stage=="running")' "$state/status" >/dev/null; then
                kill -STOP "$simulator_pid"
                if "${http[@]}" "$origin/api/v1/status.json" -o "$state/status" &&
                   jq -e --arg k "$kind" '.slots[]|select(.kind==$k and .stage=="running")' "$state/status" >/dev/null; then
                    before=$(pgrep -P "$launcher" -x core-ci)
                    kill -USR1 "$launcher"
                    until [[ $(pgrep -P "$launcher" -x core-ci || true) != "$before" ]] && curl --noproxy '*' -s --max-time 1 --cacert "$state/test.crt" "$origin/api/v1/status.json" >/dev/null; do
                        ((SECONDS<deadline)) || exit 1
                        sleep .05
                    done
                    echo "Restart during $kind: $before -> $(pgrep -P "$launcher" -x core-ci)"
                    restarted=true
                fi
                kill -CONT "$simulator_pid"
            fi
            sleep .05
        done
        $restarted || exit 1
    done
fi
complete=false
deadline=$((SECONDS+400))
until $complete || ((SECONDS>=deadline)); do
    kill -0 "$launcher"
    if "${http[@]}" "$origin/api/v1/status.json" -o "$state/status" 2>/dev/null; then
        if jq -e '
            .discovery_ready and (.items|length)>0 and
            (.reservations|.running+.queued+.publication)==0 and
            (.publications|all(.reconciled)) and
            (.items|all(.state=="published" or .state=="passed" or .state=="failed" or
                        (.state=="enrolled" and .request==null and (.condition=="blocked" or .condition=="unsupported"))))' "$state/status" >/dev/null; then
            complete=true
        fi
    fi
    if ! $complete; then sleep 1; fi
done
$complete || { jq '[.items[]|{state,reason}]|group_by(.)|map([.[0],length])' "$state/status"; exit 1; }
jq -r '.items[] | [.id,.repo,.verification_only,.state,.condition] | @tsv' "$state/status" | sort | diff -u "$state/expected" -
until jq -es '([.[]|select(.event=="run_created")]|length) == ([.[]|select(.event=="workflow_run.completed")]|length)' "$state/events.jsonl" >/dev/null; do
    (( SECONDS < deadline )); kill -0 "$launcher"; sleep .2
done
jq -en --slurpfile event "$state/events.jsonl" --slurpfile status "$state/status" '
    ([$event[]|select(.event=="publication")|.items[]|select(.outcome=="published")|.request]|unique) as $published |
    ([$status[0].items[]|select(.state=="passed")|.request]|sort) as $passed |
    ([$event[]|select(.event=="report" and (.fields|has("verification")))]) as $proofs |
    ([$event[]|select(.event=="report" and .http==200 and .fields.outcome=="failed")|.id]|unique) as $failed |
    ([$event[]|select(.event=="outcome" and .conclusion=="success" and (.inputs|has("request_id")))|.inputs.request_id]|unique) as $built |
    ([$event[]|select(.event=="claim")|.run]|unique) as $claimed |
    ([$event[]|select(.event=="dispatch" and (.inputs|has("request_id")))|[.inputs.request_id,.inputs.target]]|sort) ==
        ([$status[0].items[]|select(.request != null)|[.request,.target]]|sort) and
    ([$event[]|select(.event=="claim")|.run]|sort)==$claimed and
    ([$event[]|select(.event=="report" and .http==200 and .fields.status=="finished")|.run]|sort)==$claimed and
    all($event[]|select(.event=="report");
        .fields.status=="finished" and .fields.id==.id and .fields.run_id==(.run|tostring) and
        (if .fields.outcome=="built" then
            (.fields.timings|fromjson|keys==["build","setup","staging","upload"] and all(.[]; type=="number" and .>=0 and .==floor))
         else (.fields|has("timings")|not) end)) and
    ([$event[]|select(.event=="run_created")|.id]|unique)==$claimed and
    ([$event[]|select(.event=="claim")|.id]|sort) == ([$event[]|select(.event=="claim")|.id]|unique) and
    ([$event[]|select(.event=="workflow_run.completed" and .http==202 and .response=="ignored")|.run]|sort) ==
        ([$event[]|select(.event=="outcome")|.run]|sort) and
    all($proofs[]; .http==200 and .fields.outcome=="built" and .fields.verification=="Y-check-1") and
    ([$proofs[].id]|sort)==$passed and
    $built==(($published+$passed)|sort) and
    ([$status[0].items[]|select(.state=="published")|.request]|unique)==$published and
    ([$status[0].items[]|select(.state=="failed")|.request]|unique)==$failed' >/dev/null
if [[ $scenario == cancel ]]; then
    jq -es --argjson run "$run" '
        map(select(.run==$run)) as $events |
        ([$events[]|select(.event=="report")|.fields] | length==1 and .[0].outcome=="failed" and .[0].reason=="cancelled") and
        ([$events[]|select(.event=="outcome")|.conclusion]==["cancelled"]) and
        ([$events[]|select(.event=="report" or .event=="outcome")|.event]==["report","outcome"]) and
        all($events[]; .label!="actions/upload-artifact@v4")' "$state/events.jsonl" >/dev/null
elif [[ $scenario == snode-failure ]]; then
    jq -es 'all(.[]|select(.event=="report"); .fields.reason=="workflow failed")' "$state/events.jsonl" >/dev/null
fi

# Check the timings delivered to a user, including after daemon recovery.
if [[ $scenario != snode-failure ]]; then
    for outcome in passed published; do
        item=$(jq -ec --arg s "$outcome" 'first(.items[]|select(.state==$s))' "$state/status")
        key=$(jq -r '.id|@uri' <<<"$item")
        expected=$(jq -cs --argjson item "$item" 'first(.[]|select(.event=="report" and .id==$item.request)|.fields.timings|fromjson)' "$state/events.jsonl")
        "${http[@]}" "$origin/api/v1/items/$key" | jq -e --argjson timings "$expected" --argjson item "$item" '
            any(.attempts[]; .run==$item.run and (.timings|contains($timings)))' >/dev/null
    done
fi
if ((${#trace[@]})); then
    for file in "$state/simulator.connect" "$state/coreci.connect"; do
        rg -q 'AF_INET' "$file"
        if rg 'AF_INET' "$file" | rg -v 'AF_INET,.*inet_addr\("127\.0\.0\.1"\)'; then
            echo "Unexpected network peer" >&2; exit 1
        fi
    done
fi
jq -c '[.items[]|.state]|group_by(.)|map([.[0],length])' "$state/status"
succeeded=true
