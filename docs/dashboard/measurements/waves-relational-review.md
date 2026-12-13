# PR #123 — relational causes and restore waves

Final production source: `0171cae`, canonical `/home/voc/projects/snodec/core-ci`, branch `waves-history`. This report supersedes the earlier JSON-cause implementation report. The accepted piece contract, snapshot predicate and compression remain in place. Visual parity awaits the owner's separate mockup; this change applies the two ordered navigation/header fixes and derives the existing tree from the new facts, without visual polishing.

## Model and invariants

An attempt's starting event is a nullable `attempts.event_id` FK. Its causal parents are rows in `attempt_parents(attempt_id,parent_attempt_id)`, with a composite primary key, both FKs and the reverse index. `Stored<Attempt>` maintains parent/child indexes; `Stored<WaveEvent>` indexes directly rooted attempts. Wave membership is closure over these typed relations and the explicitly recorded publication causes, never interpretation of JSON.

| Recorded problem feature | Relational fact / responsibility |
| --- | --- |
| Work pending before take-on | `items.pending_event_id` and `item_pending_parents`; references transfer to the new attempt's root/edges in the same committed transition |
| Several events opening a scan | `pass_events(pass_id,event_id)`; attempt `final_pass` keeps the existing refresh-scan settlement barrier |
| Historical state/selection causes | Event FKs plus `item_state_change_parents` / `prerequisite_selection_parents` preserve references to all named attempts |
| Writer history | Nullable event and attempt FKs on `writer_state_changes` |
| Triggering outputs | A refresh's parents are their producing **build attempts**; an invalidated old input does not pull its settled producer back into the wave |
| First publication | `publication_items.first_publication` records the fact at freeze; membership comes from those builds, without publisher↔build parent edges |
| Restore/republication | A restore event records operator and restore document; its recorded target identifies the restored-to publication through restore/point FKs. The restore attempt takes that event root; republication refers to the restore attempt |
| Operator retry/rebuild | A separate retry event records time, operator and repeated attempt; the repeated-attempt FK is now enforced too |

The removed shapes map directly to facts: `{event}` to the event FK; scan `{events}` to `pass_events`; `{attempt}` to its named attempt edge; `{outputs}` to the producing build-attempt edges; `{publication:{…}}` and `{publication_attempt,build_attempt}` to the producing build, with no publisher/build pair. Pending references use the same event/parent identities. Restore references now fit their own starting event and restore-attempt edge. No recorded cause requires another representation.

All `cause` and `pending_cause` JSON columns and the shape interpreter are removed, including writer-history causes. The five new reference joins have ten enforced FKs. The root FK, repeated-attempt FK and restore-document FK are enforced and indexed. The schema generator accepts the narrow deferred FK statement needed by the event/attempt reference cycle; schema creation and migration execute that DDL from `Schema.sql`, not a second definition. [MariaDB FK syntax](https://mariadb.com/docs/server/reference/sql-statements/data-definition/alter/alter-table).

A publication can complete first-publication work for several waves, and is counted once in combined totals. An operator writer retry has its own root while first-publication work remains associated with the still-running producer wave. Its completion scan therefore cannot settle that producer before its refreshes are admitted. A downstream refresh inherits its producer's wave, not the publisher's retry wave. A republication slot contributes no old producer-wave membership. The tree places recorded publications between producer and consumer by joining availability and output facts; shared edges render once under each parent.

## Restore regression and migration

`SchedulerTests::republication` records the pieces of the settled producer waves of builds 1 and 3. Restore attempt 5 and publication attempt 6 belong to the new restore wave, with `6 → 5`. Their old producer pieces are byte-identical after republication and again after the later repair/refresh. The rejecting publication starts its own repair event; it is not a parent edge of the repair build. A common scheduler observer compares settled pieces after every committed transition, including queued restores before take-on and automatic writer replacement following an operator retry. Tests also prohibit publication↔build causal edges and verify reciprocal parent/child indexes.

Schema 25→26 writes native root/parent references from recorded request causes, triggering-output producers and retry actions. Historical state rows retain their recorded attempt association. First-publication flags copy the recorded frozen wire's `prior_served` presence, never dates. Existing restores get events from their recorded restore documents and targets. Their unrecorded event time/operator stay NULL. Existing availability operations get their actor only when their recorded restore/publication document has exactly one successful attempt; restore writer history takes that recorded restore root. Recorded availability transitions recover a republication's restore parent only when the successful restore and publication attempt are unambiguous; other unknowns remain unknown.

The dedicated old-schema fixture restores and republishes, removes facts schema 25 did not record, then upgrades in place. It reconstructs one restore wave containing exactly the restore and republication attempts and one parent edge, preserving the target, epoch and unknown time/operator. On the production dump, both recorded **build** retries keep their exact recorded time/operator/repeated-attempt facts. No producer piece gains rows merely because its build is republished.

## Measurements

All sizes are bytes; gzip level 6. The retained dump and its SHA-256 are unchanged: `26e819eda9c17e4493fb04de1e7956caad9aa1a2dd4050a1ee7dea9b1d426930`. Every database used here has a private data directory/socket and is removed after checking. No production action was taken for this remodel.

| Payload | Raw B | Gzip B |
| --- | ---: | ---: |
| Current snapshot and identity directories | 2,264,015 | 358,466 |
| Largest wave treated as running | 5,664,542 | 836,237 |
| Settled pieces, median of four | 75,007 | 11,095.5 |
| Largest settled piece | 3,665,665 | 524,338 |
| Complete actual SSE snapshot | 2,289,171 | 362,430 |
| Largest-running payload in the real SSE envelope | 5,686,738 | 839,793 |

Both snapshot cases remain below 1 MB gzip; every piece remains below 5 MB. Relative to the reviewed JSON implementation, row-payload gzip changes by +8,543 B at rest and +17,231 B with the largest wave running; the largest piece changes by +15,234 B. These are the measured costs of native references, complete first-publication membership and their identity data. The predicate is unchanged; settled artifact/inventory rows still transmit zero rows at rest.

[Per-table raw/gzip sizes and all four pieces](waves-relational-snapshot.md) · [All-column row coverage](waves-relational-row-coverage.json) · [Actual transport](waves-relational-transport.json) · [Browser navigation/cache](waves-relational-navigation.json). Current-page navigation still makes zero data requests and the second piece load transfers zero bytes from the browser cache. Build artifact/inventory formats and the [accepted slice measurements](waves-history-build-slices.json) are unchanged.

The owner-reviewed 2.2.1 baseline remains 25.4 MB raw snapshot, 16.9 MB repository navigation and 3.96 MB release navigation, with no compression. In the final browser measurement, Overview, Repository, Release, Build and Publication navigation request **0 data bytes**. Opening the largest settled Wave requests its one piece: 3,665,665 raw / 524,338 gzip body B (524,671 B including HTTP overhead). Loading that piece again transfers **0 B** from disk cache. First-load JSON is 2,289,108 raw / 362,369 gzip B; the actual compressed snapshot stream transfers 362,438 B. Reload has the same JSON sizes and transfers 362,440 B. All first-load browser resources total 2,411,855 decoded body B / 486,228 transferred B. These browser transfer figures include framing or HTTP overhead where reported, unlike standalone gzip bodies.

## Verification

The full Release suite passes **43/43 in 185.74 s**; Debug ASan/UBSan passes **43/43 in 200.53 s**, both on `0171cae`. [Release log](waves-relational-release-suite.txt), [sanitizer log](waves-relational-sanitized-suite.txt). [Source, compiler, flags and dependency/build paths](waves-relational-builds.json). Each configuration covers all 43 checks, including GitHubSim tag waves across repositories, a one-target retry, overlaps and subwaves; mid-wave row reconstruction; immutable piece equality; old-schema upgrades; actual compressed stream and REST behavior; browser input and viewport checks. The production-dump union of snapshot, pieces and legacy identities matches every available database row column across all 39 tables, excluding only execution-document wire bodies as required by SPEC.

The final browser runs cover all 18 page/width combinations with **0 px** pointer-row/focus shift during a real live minute. [Release browser evidence](waves-relational-browser-release.json), [sanitizer evidence](waves-relational-browser-sanitized.json). The navigation regression changes entity before testing: every page starts at scroll position zero; a URL naming Wave playback time retains its position semantics. The header renders `Live · <local time> <zone>` with spacing from the first render. History ordering and visual styling otherwise await the mockup. Browser verification also checks publications between producers/consumers from recorded facts and no duplicate child identity under one publisher.

Qualification exposed old-fixture FK teardown assumptions and a same-page navigation assertion; those fixtures were corrected. A dense concurrent qualification run also hit a loopback port collision before one Release case started. Final full configurations run separately with three CTest workers. No production retry, timeout or scheduling policy was added to accommodate testing. Formatting, schema-generator and unchanged-ceiling checks pass. The unsupported-schema check refuses schema 13 before writes: the same 31 tables and control row remain. [Refusal evidence](waves-relational-upgrade-refusal.json).

## Line accounting against 9,013

Production: **9,213**, a change of **+200** against the reviewed 9,013, still **169 below the unchanged 9,382 ceiling**. This is 8,921 source/asset/generator lines + 292 DDL. Generated bindings: 786, reported separately.

| Net change | Lines |
| --- | ---: |
| Schema, FKs, native joins and in-place migration | +79 |
| Typed causes, graph indexes, restore/publication ownership; JSON interpreter removed | +87 |
| Row projection of native references | +20 |
| Navigation/header fixes and derived publication tree links | +14 |
| Total | +200 |

The growth replaces unvalidated JSON expressions with the explicitly ordered FK facts/indexes and adds the ordered restore starting event and republication ownership. No second cause authority or compatibility engine remains. The dump contains 174 attempt edges and 1,602 state-history edges; the other three new joins are empty at rest. The wave implementation itself is 16 lines smaller after removing the JSON shape interpreter; the net growth is the approved relational facts, their indexes and upgrade, plus restore ownership. Test changes: **+227 / −35 = +192 net**. [Per-file accounting](waves-relational-lines.json).

SPEC was changed only by the two supplied scripts, committed as `5903f94`: page order first, then restores. Its final SHA-256 is `3288a736784c528dc32c6f6d06d3dc1fbaa4fe935f0c1d1332bd1b11d0b35733`. The later parity prompt's page-order step is already done.

## Handover

The owner-requested simulator remains available at https://localhost:9454/ in the isolated Chrome profile with a certificate exception restricted to its disposable public key. Launcher PID `1790729`; `kill -TERM 1790729` removes that review instance and its private database. The backend was restarted on `0171cae`; no other local simulator was stopped.

PR #123 stays draft. The requested gate is feature push followed by owner review. No installation, production migration, deployment, merge, tag or release is performed. The dump remains at its previously reported production and local backup paths. Persistent Release and sanitizer build directories remain under `/home/voc/projects/snodec/build/codex/core-ci/`; private measurement/test instances are removed by their harnesses. Earlier visual screenshots remain evidence of the preceding draft, not a claim of parity with the forthcoming mockup.
