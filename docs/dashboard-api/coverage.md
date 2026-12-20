# Revision 4 coverage ledger

Local implementation over `cad5e879effb31376498864077ffe6002127f9c5`. The [wire reference](README.md) defines the shapes and the [dictionary](rows.json) defines the keys. The released naming commit already supplies the dispatch vocabulary and initial omissions. The previous `state` input, a second history API, `try_updates` and a stored dispatch cause are excluded. The earlier 35 passing Phase 1 checks and pre-naming probes are background evidence only.

**Reading the register.** A named lowercase case refers to `Y_API_<case>` in `tests/dashboard_contract.py` unless indicated. The additional `Y_API_` cases in `tests/dashboard_qualification.py` are `independent`, `independent_cold`, `independent_empty`, `explicit`, `causes`, `dependencies`, `closure`, `hooks`, `actors`, `exclusions`, `oversized`, `repair`, `paused_repair`, `canceled_repair`, `utf8`, `transition_loss`, `migration` and `command_browser`. The ZIP includes extra probes `offers.py`, `wire_inventory.py` and `native.py` under `evidence/`. `reader` runs the real ingestion and command functions from `tests/dashboard/contract.mjs`. `examples` checks the delivered files. `upgrade` is the explicit previous-build case. Named C++ scenarios are in `SchedulerTests`. S refers to `core/Scheduler.cpp`, M to `core/Model.cpp`, W to `core/Waves.cpp`, Q to `persistence/StateSql.cpp`, D to `app/Dashboard.cpp` and DB to `adapters/mariadb/MariaDBStateStore.cpp`. “Checked” means the listed evidence passed. It does not declare conformance beyond those cases.

## Findings and owning decisions

| ID and scope | Observable result and implementation | Change from naming tip, compatibility | Acceptance evidence |
| --- | --- | --- | --- |
| G1 · 3 | S itemDecision, writerDecision and restoreDecision feed detail and submission. `refusals[verb].code` | Added on R05–08 only, fresh command checks | T2 wire, controls, causes, mixed, retirement, exclusions, successor and offers.py |
| G2 · 3 | S Decision.project, itemHistory and ownerView. Item retry/rebuild/acknowledge, try retry only | Preserved lists and `[]` clearing. Added publication offers | T2 wire, recovery, writer, mixed |
| G3 · 3 | R02 and R05 raw last segment, one decode. Numeric R06 and R07 | Corrected double decode. Unknown repository stays 200 | T1 routing, utf8, precision |
| G4 · 3 | S itemDecision plus Q current heads and state acknowledgments. Problem, marker, null | Preserved real failures, denied new acknowledgment without attention | T2 controls, shared, wire, successor, failureAttention |
| G5 · 3 | M recordItemState, S selection. Item blocker and typed JSON subject | Preserve references, diagnostic and unknowns | T2 SchedulerTests cycle and closure with identical numeric subjects, waitingProducerHistory |
| G6 · 3 | M Pick::code and recordItemState, S classified report and selection | New nullable `reason_code`. No text-derived backfill | T2 cause register below and wire_inventory.py. T8 upgrade |
| G7 · 3 | S admission, package/version/check key and pinned source | Preserve checks, shared floor and stable retag rule | T1 routing, Y_WavesHistory, Y_RevisionFloors |
| G8 · 3 | S freeze, binding, itemHistory and Q documents filter | Kept release pins and recorded closure. C03 deferred | T1 shared, routing, wire, Y_WavesHistory |
| G9 · 7 | S planner compares completion + batch with retry time | Derived threshold, no per-attempt timer or map | T6 mixed, artifactFailures at backoff − 1 and due, Y_Http_Report_Size |
| G10 · 7 | D sendState and fixed retention window | Six `timing_seconds` values in snapshot. Options immutable per run | T6 wire, Y_ClaimDeadline |
| G11 · 7 | S view, itemView, pass cutoff and writer arbitration | Queued tuple and ready evidence preserved. Evaluated list deferred | T6 admissionCutoff, writerFence, Y_WaveControls |
| G12 · 2 | S action, W change/policy/allows, D changed and Q rows | Added sequence CAS, current dispatch reply, closed precedence and held semantics | T3 controls, wire, sharedHandoff, Y_WaveControls |
| G13 · 6 | M finish and W finality record `wave_events.settled_at`, directory plus final rows | Added first stamp in staged transaction, old closed null | T7 quietClosure, verifyWaves, wire, upgrade |
| G14 · 6 | S pause links `dispatch_changes.restore_id`, W directory resolves restore, reader matches actor | Preserved literal marker. Null link remains unknown | T8 provenance, upgrade. T9 reader |
| G15 · 4 | S accept creates `kind=retry`, requested_action, starting event and ancestry | New nullable submitted verb. No second ancestry record | T4 writer, recovery, retry, conflict, invalid |
| G16 · 4 and 7 | S revalidates operation, latest writer, predecessor, rotation and retirements | Added `plan_disposition`, guard and cancellation inhibition | T4 writer. T6 retirement, mixed, retirementRetry, independent, independent_cold, independent_empty, explicit |
| G17 · 6 | S direct pair or provider change, Q rebuild_setting_changes | One durable row per actual change. All history via R11, no new route | T8 policies, Y_WavesHistory, providerRebuilds |
| G18 · 7 | M duration index and D changed/sendState | Preserved package/target reference, seconds and absence | T6 Y_Http_StreamRows, SchedulerTests, successor with equal completion seconds across restart |
| G19 · 8 | W directory, Q scoped rows, D R09 cache | All wave identities. New representation 2 and encoded-byte tags | T7 wire, upgrade, Y_WavesHistory |
| G20 · 7 | S restoreDecision, Q retained memberships and effective outputs | R08 associated point only. `pre-x` by rows | T6 retirement, rollbackMembership, rotationReservation |
| G21 · 6 | Recorded seconds, known causal edges and local sequences | No total replay order. Keep unresolved ties | T7 quietClosure, sharedHandoff, late, transition_loss |
| G22 · 7 | Retention evaluator and planned marks | Additional explanations deferred | T6 retirementClosure, retirement |
| G23 · 7 | Attempts, splits and report classes | Present retrieval unknown without observations | T5 artifactFailures, mixed |
| G24 · 3 | R08 retry decisions from S writerDecision | Added unavailable and busy reasons | T6 mixed, writer, retirement, independent_cold |
| G25 · 7 | S rotation and retained memberships | Three references with baselines and pin exceptions | T6 rotationReservation, rollbackMembership, retirement |
| G26 · 7 | Q status rows, S slotView, report and writer history | Preserved vocabulary by document and stage | T6 late, writer, retirement, mixed |
| G27 · 6 | S observed, Q nullable open text conclusion | Preserve unfamiliar strings and missing values | T7 late, quietClosure. T9 reader |
| G28 · 4–6 | S recordEvent, accept and publication report | Six kinds, separately recorded submitted verb | T4 recovery, writer. T5 republication, repair, paused_repair, canceled_repair, Y_WavesHistory |
| G29 · 3 | S failure attention uses W policy on state causes | Canceled-only false, shared cause retained, unauthorized new acknowledgment refused | T2 shared, controls, wire |
| G30 · 2–3 | S revalidates detail offers and wave conditions | Conditional repeat and sequence inputs, no client authority | T2 wire. T3 controls. T4 retry, writer |
| G31 · 8 | D credential revalidation and reconnect | Expiration forecast deferred | T9 Y_Http_SseExpiry, Y_Http_SseRevocation, Y_Http_StreamResume |

## Additional requirements

| ID | Owner and transport | Change or evidence limit | Check |
| --- | --- | --- | --- |
| C01 | S Decision → R05–08 and POST | New matching denials | T2 wire, controls, mixed, causes, offers.py |
| C02 | S namedItem, request operation and attempt number | Require both targeting fields together | T1 routing, T4 recovery, precision |
| C03 | Frozen request body | Extra environment field deferred. Claims stay private | T1 wire |
| C04 | S freeze and Q requests, bindings, inventory | Preserve original revision and producer closure | T1 shared, Y_WavesHistory |
| C05 | S acknowledge → exact state ID | Current duplicate satisfied, bulk skips changed | T2 controls, invalid, actors, failureAttention |
| C06 | S view and observed → R01 reservation counters and R11 attempts | Distinct capacity, elapsed and settled durations | T6 late, wire |
| C07 | Signed owner and observed run IDs | No new URL, physical jobs or progress | T7 late |
| C08 | W directory → R11 wave replacement | Initial omission preserved, dispatch group together | T3 controls, wire, Y_WaveControls |
| C09 | S wave-dispatch | Optional nonnegative sequence, outcome precedence | T3 controls, precision |
| C10 | DB wave_changes → Q keyed event and sequence | Canonical renamed columns unchanged | T3 Y_WaveControls, Y_WavesHistory |
| C11 | S reservation, handoff, dispatchFailed, claim/report | Pending versus sent versus uncertain | T3 sharedHandoff, Y_Http_Kill_Sent, Y_Http_Dispatch_Connection |
| C12 | W roots, per-entry origin, policy, outputCause | Preserve all shared parents and independent authority | T3 shared, automaticWriterRetryKeepsPerSlotCauses |
| C13 | S pending retry and owned retirement marks | Cancellation returns failed. Suppress the unchanged set in mixed and empty automatic plans | T4 writer, T6 retirement, independent, independent_cold, independent_empty, explicit |
| C14 | S waiting cancellation and restore result | Preserve handed-off outcome and global gate | T3 canceledWaitingRestore, T6 retirement |
| C15 | M item heads, Q selections, parents and historical scopes | Unknown before first evidence | T7 timelineScope, shared, Y_WavesHistory |
| C16 | S observed and report, Q writer_state_changes | Completion can precede acceptance | T7 late |
| C17 | W next_attempt and per-wave sequence | Group unresolved ties. Exact cross-table ordering deferred | T3 sharedHandoff, T7 late |
| C18 | W try directory and reader joins | Removed mutable duplicates after cold/warm check. No corrections map | T9 reader, wire, late |
| C19 | S directDependencies, select and permits | Repository pair scope distinct from item edges | T8 policies, directTriggerAcrossDiamond |
| C20 | S reenabled, evaluate and refreshable | Preserve pair choice and mandatory selection | T8 providerRebuilds, Y_WavesHistory |
| C21 | S setting transition, Q full audit and inserts | New `rebuild_setting_changes` with optional event | T8 policies, Y_WavesHistory |
| C22 | S validated report → publication_items | Sibling outcomes independent, five classifications | T5 mixed, artifactFailures, republication |
| C23 | Retention.cpp → retirements, marks | Keep closure and plans. No explanation fields | T6 retirementClosure, retirementAndPickInOnePass |
| C24 | Report and artifact evidence | New retrieval observations deferred | T5 mixed, artifactFailures |
| C25 | S rotation and restoreDecision, Q members | Current diff and recheck. No extra GET | T6 retirement, rotationReservation |
| C26 | Q primaryKey, columns, rowChanges → reader apply | Preserve integers, key-only, clear and tombstone | T9 precision, reader, Y_Http_StreamRows |
| C27 | D sendState and resume suffix | Header precedence and fresh baseline after continuity loss | T9 wire, Y_Http_StreamResume, SseExpiry and SseRevocation |
| C28 | D changed → reader receive | Full wave replacement, keyed merges, append each identity once | T9 reader, shared, wire |
| C29 | ApiRouter and WebhookRouter signed boundaries | Preserve signed claims, webhook and final ownership | T1 Y_Http, A_CallbackHmac, A_WebhookHmac |
| C30 | D routes and App admission/reload | Ten POST paths, unauthorized requests cannot inspect decisions | T2 policies, provenance, Y_Http_Auth |
| C31 | Captured REST and stream sequences | Synthetic IDs and two playback histories | T10 examples, reader |
| C32 | Test-only measurements and source counts | Separate production, generated, test and transport costs | T7 finality_cost model, T10 dashboard_cost and native.py |
| C33 | DB, Schema.sql and rows.py | Single final 30. One nonunique FK support index | T8 migration, upgrade, Y_SchemaRows, Y_Http_WaveUpgrade |
| C34 | StateSession pump and D cache validators | Preserve unavailable state, private immutable R09, representation URL | T9 wire, Y_Http_Apply_Recovery, reader, command_browser, transition_loss |
| C35 | S exact guarded acknowledgment | Keep evidence, clear only on real state changes | T2 controls, shared |
| C36 | S accept, M attempt links, Q original marker | One event per accepted intent and canceled-event guard | T4 retry, recovery, writer, precision, actors |
| C37 | S itemDecision, report and build | Explicit terminal exception, fresh request only at take-on | T5 invalid, conflict, mixed, successor, exclusions, oversized, repair, paused_repair, canceled_repair |
| C38 | ApiRouter and D matched item segment | Corrected double decoding. Proxy behavior outside local scope | T1 routing, utf8 |
| C39 | W allows and S handoff | Allocation boundary differs from send. No `sent_at` | T3 sharedHandoff, waveReservationControls |

## Checklist and read evidence

| Check | Coverage | Verification |
| --- | --- | --- |
| A1 | C06, C11, C16, C39 | late and dispatch recovery distinguish independent milestones |
| A2 | C07, C24, G27 | late includes exact run ID, observation and report-first null. Additional telemetry deferred |
| A3 | C12–C14, G16 | independent, independent_cold, independent_empty, explicit, writer, retirement, canceledWaitingRestore and sharedHandoff |
| A4 | C04, C15, C16, C26 | shared, Y_WavesHistory, timelineScope and replay.py at every captured version |
| A5 | C17, C39 | sharedHandoff, late, transition_loss and quietClosure |
| A6 | C19–C21 | providerRebuilds, sharedRefresh, policies and Y_WavesHistory |
| A7 | C22–C25 | retirement, retirementClosure, rotationReservation and Y_RevisionFloors |
| A8 | C01, C02, C29, C30, C34, C38 | R01–R11 below. Additional GETs deferred |
| A9 | C18, C26–C28, C34 | wire, shared, late, precision, reader, loss, command_browser, convergence.mjs and SSE regressions |
| A10 | C32, C33 | migration, upgrade, Y_Http_Rerun, Y_Http_WaveUpgrade, Y_SchemaRows and numeric source gate |

| Read | Owner | Wire checks |
| --- | --- | --- |
| R01 | S view → ApiRouter | wire, late, mixed |
| R02 | S itemHistory → ApiRouter | routing, utf8, wire |
| R03 | ApiRouter badge | mixed, Y_Http |
| R04 | D repository search | routing, wire, Y_Http_Dashboard |
| R05 | D itemHistory | routing, utf8, wire, shared, precision, offers.py |
| R06 | Q buildRows plus S decisions | recovery, retry, invalid, conflict, causes, offers.py, wire_inventory.py |
| R07 | Q tryRows plus S decisions | wire, mixed, successor, actors, offers.py, wire_inventory.py |
| R08 | Q publicationRows plus S decisions | mixed, writer, retirement, independent_cold |
| R09 | Q wave projection plus D encoded entity | wire, upgrade, shared, command_browser, Y_WavesBrowser |
| R10 | Q dispatchRows | provenance, wire |
| R11 | D sendState, changed and reader ingestion | wire, reader, shared, late, controls, precision, loss |


## Qualification and limits

The expected contract comes from Revision 4 and the authorized S1–S8 amendment. The boundary cases use isolated HTTP clients, real route handlers, disposable MariaDB, signed synthetic workflow callbacks and the emitted event stream. Expectations include hard-coded status codes, keys, types, transitions, counts and identities. Where assertions compare two projections, the independent reference comes from the test scenario, the selected row identities, or direct fixture evidence. Captures demonstrate serialization. Matching an earlier capture alone cannot establish that the policy is correct.

| Test | Checked result | Limits of the evidence |
| --- | --- | --- |
| T1 | `routing` and `utf8` exercise both item handlers through the actual parser. Stable and check keys, upper and lower escapes, raw plus, double escape, malformed segments, exact UTF-8 bytes, near misses, split paths, wrong methods, authorization and empty search. | The non-ASCII target was seeded in stopped disposable storage to test existing identity lookup. This does not broaden admission grammar. Production proxies remain outside scope. |
| T2 | `wire`, `causes`, `closure`, `dependencies`, `hooks`, `actors`, `shared`, `controls` and `successor` cover typed blockers, failure heads, shared attention, stale, bulk, denied and duplicate acknowledgments. See the two tables below. | Historical row fidelity and classification at production transitions are separate assertions. Unclassified legacy evidence stays null. |
| T3 | `sharedHandoff` covers all nine two-owner combinations on both sides of committed send. `controls`, `wire`, `Y_WaveControls`, `Y_Http_Dispatch_Connection`, kill/restart tests, `explicit` and `retirement` exercise draining, closed precedence, no-op, late report, restore, per-entry and ambiguous dispatch. | The 3 × 3 crossing is at scheduler level. Executor observations come from isolated callbacks. |
| T4 | `repeat` in `retry`, `recovery`, `invalid`, `conflict` and `writer` runs delayed originals, missing, stale and competing guards, second cancellation and restart. Earlier bytes and original marker are stable. `actors` races two different authenticated subjects. Only the deliberate request wins. | Serialized admission within one daemon. The precondition protects the unchanged target. A later attempt has a new identity. |
| T5 | `exclusions` exercises a real five-entry batch and reload. Negative fixtures remove provenance, change support and writer validation. `oversized` reaches the report-size decision. `repair`, `paused_repair` and `canceled_repair` submit both repair classes after validated restore. `invalid` and `conflict` compare request counts and revision floors through cancellation, then one new request at revision two. `successor` interleaves stable/check, retries and later failure. | Missing-entry classification, blocked and unsupported dispositions, and a non-published writer are deliberate offline negative inputs. No claims about automatic correction of arbitrary inconsistent databases. |
| T6 | `independent` and `independent_cold` fail a writer with one build and retirement, queue, pause, cancel and resume without resubmission. DB, R08, R11, frozen bytes and repository reader agree before, during and after a different writer. A subsequent pinned consumer binds the surviving output. `independent_empty` repeats for retirement only. `explicit` checks valid revalidation and cancellation after handoff. `retirement` checks rotation, changed membership, busy after capacity release and obsolescence. `mixed`, `artifactFailures` and `successor` cover threshold, backoff and duration ties. | Runtime timings are fixed during one daemon run. No runtime configuration mutation endpoint exists. |
| T7 | `quietClosure` and `verifyWaves` compare scan-dependent stamps with a full-history predicate. `transition_loss` cuts the database transport before a finality update and after commit, checks the 503 boundary, restarts and verifies the single durable stamp. `replay.py` seeks both ways at each captured shared/late version, preserves missing baselines and compares fixed and live results. | `finality_cost.py` compares alternatives in a model. Only A was linked and measured natively. Equal seconds provide no global ordering. |
| T8 | `migration` loads the exact historical 29 DDL and resumes from every prefix of nine DDL operations, including the complete prefix before control advancement. It compares all column, index and FK shapes to fresh 30 before and after restart. `upgrade` adds populated evidence, ALTER denial, earlier markers, null older fields, open-wave settlement and retained bytes. Earlier paths use the existing upgrade tests. `policies` and `provenance` cover direct choices, repeats and same-point restores by different operators. | Prefix construction tests durable states between operations. It does not simulate power loss inside MariaDB's DDL implementation. |
| T9 | `wire` feeds continuous, resumed and fresh views to the repository reader at one version. `reader` covers sparse clears, late detail responses, scope and cold requests. `precision` targets 9007199254740993 and 9007199254740994 separately on the wire and in SQL, then targets acknowledgment and repeat. `command_browser` verifies independent immutable cache entries and the POST matrix below. `loss` tests a real click. Stream lifecycle, navigation, authorization and recovery use the named CTest regressions. | The actual old R09 response is from the available pre-amendment review daemon. A schema-29 daemon executable was unavailable. The independent consumer was unavailable. |
| T10 | `examples`, capture comparison, offline replay, generated-file equality, selectors, linked binary gate, formatters and the delivery manifest. `native.py` times native paths, including scheduler, finality, notification, zlib and disposable SQL. | Local instrumented observations only. See `verification.md` for workload and limits. |

### Refusals and state conflicts

| Decision or precondition | Read and command evidence |
| --- | --- |
| `invalid_input`, `not_found` | `controls`, `wire`, `causes` and `exclusions` check invalid IDs, body types, targeting and positive unknown resources. `routing` separates private access and read errors. |
| `not_retryable`, `not_rebuildable`, `not_actionable` | `offers.py` checks positive and negative actions at R04–R07 and R11 including guarded retry, matching submissions and the absence of private fields at R01. `causes`, `controls`, `shared`, `actors`, `oversized` and `exclusions` cover supported, unsupported, terminal, stale, canceled and acknowledged states. |
| `stale_attempt`, `state_changed` | `successor` checks stale R07 versus command. `wire` and `actors` check exact attempt and state targets, mixed current duplicate and changed bulk selections. |
| `writer_busy`, `not_failed`, `restore_pending` | `retirement`, `independent` and `mixed` compare R08 with retry and resumption decisions. `restore_pending` pertains to global resume. |
| `rotation_in_progress`, `ineligible_rollback_point` | `retirement` compares the reserving writer and failed restore. `independent` rechecks the old point after rotation. `causes` checks an absent target. |
| `stale_sequence`, `wave_closed`, `canceled_intent_changed` | `controls`, `repeat`, `actors` and `precision` check precedence, fresh and stale guards, wrong verbs, item-only bypass and repeat suppression. |

The additional `admission.py` probe checks missing tags, an explicit older-tag conflict (409 `retag_conflict`) and a failed package-ownership reload (503). A discovery-only classification is not a guaranteed command code.

### Cause inventory

| Owner evidence | Independent fixture checks |
| --- | --- |
| `no_deb_hook`, `no_rpm_hook`, `no_ipk_hook`, `no_apk_hook`, `outside_declaration_range`, `target_missing`, `no_producer_in_range`, `range_or_target_unavailable` | `causes` uses eight separate targets or selections and matches the latest R11 state by item and database head ID. |
| `waiting_for_prerequisite`, `prerequisite_failed`, `target_or_registration_missing`, `dependency_cycle`, `closure_conflict`, `missing_openwrt_register` | `dependencies`, `closure` and `hooks`. SchedulerTests also uses the exact same pair of numbers in the two different namespaces. |
| `publication_failed` and `report_too_large` | `independent` after automatic retries exhaust and `oversized` after loading a large inventory. |
| `artifact-expired`, `artifact-unavailable`, `artifact-invalid`, `immutable-conflict`, `served-digest-changed` | `exclusions` and the three repair cases compare entry results and typed history with identical diagnostics across different causes. |
| All 21 and null | `wire_inventory.py` seeds equal-second historical rows in disposable storage. It checks every code through R06, R07, R09 and R11. R05 has decisions and attempt history rather than a relational state-change collection. |

### Browser and evidence limits

The browser matrix covers ten paths and twelve body forms. Each form goes through timeout, conflict, redirect, authentication rejection and discarded success. Each trial also reloads the document, reapplies an observed snapshot and reconnects. Browser request events and POST bodies are counted separately from SQL effects. The test drives the common command submission path. Authentication and lost-success trials reach the server. Timeout, redirect and conflict are injected transport conditions. They do not prove any server error shape. The REST tests do that independently. A real user click with a lost acknowledgment response has separate coverage.

The earlier naming run had a failed acknowledgment notification. Connection 282 and the original action have no established link. The original commit remains unknown. No historical request was replayed. Later successes do not explain it.

The independent standalone emulator and replacement dashboard were unavailable. Both remain **UNVERIFIED**. The offline harness tests captures, without impersonating either consumer. Exact cross-table order, extra GETs, candidate timing map, ready list, additional frozen environment, telemetry, run URL, retention explanations and session forecasts remain deferred.
