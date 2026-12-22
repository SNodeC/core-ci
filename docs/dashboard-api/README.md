# Dashboard REST and event protocol

Revision 5 · local schema 31 · immutable wave representation 2

Coordinate server and dashboard assets. Refresh old tabs. Revision 5 expands item states and changes operational semantics. Older clients must not send commands from an unrecognized model. R4 fixtures below remain baseline examples, with no R5 completeness or verification guarantee.

## Start here

1. Connect once to `GET /events` on the authorized HTTPS origin. Install the first complete snapshot. Persist the last applied event ID together with that exact baseline if you plan to resume.
2. Join rows by the ordered primary keys in `keys`. [rows.json](rows.json) is the field dictionary for all 42 relations. Each field lists its scalar type, possible enum values, nullability and direct references where declared. Missing `nullable` means false. `json` accepts structured JSON. A key field is carried in the key array. The dictionary describes available columns, not a requirement that every scope emit every column.
3. For an action, read the current authorized detail for that target. Use `actions`, `refusals` and any condition returned with that read. Retain the exact selected identity. Recheck the selection on a relevant patch. A detail read has no stream cursor and does not reserve anything.
4. Send one command for an explicit operator action. Apply committed changes from the stream. An HTTP result may arrive on either side of the event. Never infer a rollback from a missing response. Reconcile before taking another action.
5. For history, keep ingesting live events. Fill missing evidence on demand from the scoped resources. Keep playback time independent of the live cursor.

### Wire conventions and access

Use UTF-8. `I` below is a nonnegative JSON integer, `ID` a positive integer, `T` an integer UTC Unix second and `S` a string. Durations are seconds. `B` means boolean. A question mark on a field name permits omission. `|null` permits explicit null. Objects may gain fields. Preserve unfamiliar text and unresolved identities. Numeric fields called `integer64` in the dictionary travel in rows as integer tokens within ±9,007,199,254,740,991 and as exact decimal strings beyond it. Other projections, including wave summaries and command bodies, can use integer tokens beyond this range. Decimal object keys are strings. Parse losslessly **before** converting to a common join key. For example, match quoted row ID `"9007199254740993"` to the unquoted summary token `9007199254740993`. Emit numeric command tokens directly from validated integer text. Parsing through an ordinary floating-point Number first can change the target.

Public reads need no session. Use an authorized subject's service login cookie or accepted bearer credential for R04–R11 and commands. Cookie writes require a trusted same-origin request. Send commands directly to HTTPS with `Content-Type: application/json` and an object body. Do not follow a command redirect. The configurable HTTP listener can redirect to HTTPS. Unauthenticated browser GETs can start an OAuth login. Invalid credentials or an unauthenticated write can return 401. A disallowed subject or untrusted origin receives 403. Authentication or state unavailability can yield 503. These boundaries take priority over private decisions. Access failures can be plain text. Reauthenticate on expiry or revocation before reconnecting. No expiry prediction is available.

Only the methods below are defined. A wrong method on a known route gives 405. Unknown resources give 404 except for the repository search and badge semantics below. Keep dynamic responses out of caches. The immutable R09 success has its own policy. JSON is the usual media type. Plain-text errors include malformed numeric identity, invalid public key, public item miss, method and service errors. An authenticated item miss can be JSON null. Identified row reads return a JSON `message` for a missing ID or a running wave. Check HTTP status and content type before parsing.

### Identities

A release is unique by `(package_id,version,check_number)`. Join `items.release_id → releases.id`, `releases.package_id → packages.id` and `items.target_id → targets.id`. Versions omit the leading `v`. A check number of zero is stable. Positive numbers distinguish check commits, with rediscovery of the same commit preserving the number. Stable version comparison uses numeric components. Conflicting stable retags are refused.

Stable is check_number=0 and verification_only=false. A positive check_number with verification_only=true identifies an independent Check. A positive number with false identifies legacy work. Join releases by identity, never by version alone. Missing mode is unknown. A stored historical Published Check remains Published at that cursor. Use source_commit from the release for authenticated display. No new public disclosure of pins is required.

| Admitted tag | Item key in JSON | Single URL segment |
| --- | --- | --- |
| `v4.8.2` | `pkg-01/4.8.2/t-06` | `pkg-01%2F4.8.2%2Ft-06` |
| `check/v4.8.2`, check 3 | `pkg-01/4.8.2+check.3/t-06` | `pkg-01%2F4.8.2%2Bcheck.3%2Ft-06` |

Percent-encode the entire key once. Literal plus stays plus. Either hex case works. A double escape still contains a percent sequence after decoding and cannot bind the singly encoded identity. A malformed escape in the matched segment gives 400. A split path or unknown decoded key gives 404. Compare decoded UTF-8 bytes exactly. A proxy must preserve the encoded path and query bytes, forward `Last-Event-ID`, allow long connections and flush each event without buffering. No proxy behavior was tested.

| From | Follow | Use |
| --- | --- | --- |
| `items.id` | `items.attempt_id → attempts.id → attempts.document_id → documents.id` | R06 uses item ID, R07 uses attempt ID. Send `documents.operation` and `attempts.number` for exact targeting. |
| Build document | `requests.document_id`, `requests.item_id`, `requests.revision` | `tries[].number` counts build attempts across revisions. Different operations can both have local attempt 1. |
| Frozen request | `frozen_bindings.request_id → outputs.id` through the binding's `output_id` | The selected producer is `outputs.request_id → requests.document_id → requests.item_id`. Preserve producer revision and served digests. |
| Current problem | Highest applicable `item_state_changes.id` for the item | Send `state_change`. Join `state_acknowledgements.state_change_id`. A historical attempt acknowledgment is separate. |
| Publication | `publications.id → publication_items` by publication ID and position | R08 uses numeric publication ID. Retry takes `documents.operation` for `publications.document_id`. Public publication `id` is this operation string. |
| Rollback | `retained_points[] → rollback_points.id` | Restore takes `rollback_points.name`. |
| Starting event | `wave_events.id` and `tries[].waves[]` | R09 and controls use the event ID. Preserve direct `event_id` and every `attempt_parents` edge. A shared attempt occupies one slot. |

## Read register

All paths in this table use GET. There is no separate timeline, setting-history or rollback-point endpoint.

| ID | Access and path | Success and special cases |
| --- | --- | --- |
| R01 | Public `/api/v1/status.json` | 200 status below. |
| R02 | Public `/api/v1/items/{item_key}` | 200 item history with attempts and entries. |
| R03 | Public `/api/v1/badge/{package}/{target}.svg` | 200 SVG. Greatest matching release order. Nonempty condition precedes state. Prefix a Check winner with Check N. Use green for passed or published with no overriding condition. Can show unknown or unavailable. |
| R04 | Authorized `/api/dashboard/repository/{name}` | Encode the repository name as one segment. 200 `{version:I,items:Item[]}` with actions. No matches yields an empty array. |
| R05 | Authorized `/api/dashboard/items/{item_key}` | 200 extended item history with decisions. |
| R06 | Authorized `/api/builds/{item_id}` | 200 row envelope for the item and recorded work with item decisions. |
| R07 | Authorized `/api/tries/{attempt_id}` | 200 selected attempt, document metadata, available artifacts, bindings and related rows. Only build retry is applicable. Writer attempts have empty actions and refusals. |
| R08 | Authorized `/api/publications/{publication_id}` | 200 publication rows, plan, writer attempts, associated point, members and related restores. Includes retry decisions and optional `restore`. |
| R09 | Authorized `/api/waves/{wave_id}?representation=2` | While running, 409 `{"message":"Wave is still running"}`. Once settled, 200 immutable row envelope or 304. Unqualified URL remains available. |
| R10 | Authorized `/api/dispatch-changes` | 200 row envelope declaring only `dispatch_changes`, all recorded transitions. |
| R11 | Authorized `/events` | 200 `text/event-stream`. Optional `resume` query. Read the lifecycle below. |

R06–R09 require a positive decimal numeric path component. Invalid, zero and overflowing IDs give 400. Unknown valid IDs give 404. R06–R10 use `{keys:{table:S[]},rows:{table:[keyValues,columns][]}}` plus the specified top-level metadata. Row selection is scoped. A missing table does not erase previously loaded history. R06 and R07 can require wave pieces for attributable history. A snapshot carries current heads. Use the complete directory to discover settled work.

### Public and authorized projections

The following notation gives the shape of the JSON. Braces denote objects, square brackets after a type denote arrays and the literal pair in `queue_order` is ordered numerically.

```text
Status {
  pass:I, paused:B, generated_at:T, discovery_ready:B, workflow_repository:S,
  dispatch_gate:"open"|"paused", ready:S[], items:Item[],
  reservations:{slots:I,queued:I,running:I,publication:I}, slots:Slot[],
  publication_awaiting_report:Slot|null, publication_next:B,
  publications:{id:S,reconciled:B,status:PublicationStatus,reason:S}[],
  rollback_points:S[], restores:{decimalID:Restore}
}
Restore {id:ID,document_id:ID,point_id:ID,reason:S,status:RestoreStatus,
         publication:ID|null,target:S}
Item {
  id:S, package:S, repo:S, version:S, check_number:I, verification_only:B, source_commit:S, target:S,
  revision:I, identity:S|null, order:ID, eligible:I, state:S, condition:S,
  stage:S, reason:S, retryable:B, attention:B, queue_order?:[ID,ID],
  blocker?:S, request?:S, attempt?:ID, run?:ID|null, finished_at?:T,
  state_change?:ID, acknowledged?:B, replacement?:S, superseded_by?:S
}
Slot {
  kind:"build"|"publication"|"restore", item:S, revision:I|null,
  attempt:ID, run:ID|null, since:T,
  stage:"running"|"queued_on_github"|"awaiting_report",
  previous_seconds?:I, publication?:ID, plan?:S[], item_count?:I, reconciled?:B
}
History {state:S,check_number:I,verification_only:B,source_commit:S,attempts:Attempt[],entries:Entry[]}
Attempt {
  attempt:ID, revision:ID, run:ID|null, run_state:S, outcome:S,
  reason:S, acknowledged:B, timings:{name:I}, bindings:Binding[]
}
Entry {revision:ID,identity:S,effective:0|1}
Binding {
  package:S, repository:S, commit:S, ci_commit:S, version:S, target:object,
  revision:ID, identity:S, openwrt_register?:S, inventory:Split[]
}
Split {name:S,version:S,arch:S,sha256:S,provides:array,runtime_dependencies:array,
       path:S,served_sha256:S}
```

`eligible` is a pass number. `order` is the release ID. Only queued stage has `queue_order=[release_id,item_id]`. Sort numeric tuples lexicographically among comparable ready keys within one status read. The list is a readiness hint. Capacity, cutoff, writer priority, authority, dependency choice and global pause can intervene. `publication_next` means publishable Stable built work with dispatch authority and a free writer. Retirement-only work is possible. `slots[].item` is a composite build key or writer operation. `since` is claim time if known, otherwise reservation. `reservations.slots` is total capacity. Add queued, running and publication counters for occupancy. The last includes restores. A publication slot has numeric `publication` and a composite-key plan. Slot `reconciled` tests published status. The publication list uses status other than active. Inspect status for success.

An item can be `enrolled`, `processing`, `built`, `published`, `failed`, `passed` or `archived`. Stored disposition is empty, `queued`, `blocked`, `unsupported` or `publication failed`. Waiting is recorded as `waiting` in history. A public stage uses condition or state, with `paused`, `canceled`, `queued_on_github` and `build_running` overlays. The latter two distinguish unclaimed reservation and claimed build. `finished_at=0` means unknown. Public attempt outcome can be an empty string. Entry effectiveness is integer 0 or 1 here and boolean in rows. Public reads carry no private refusal map.

R04 adds `actions:S[]` to each item. R05 adds the decision fields below, `dependencies:S[]` (candidate item keys), `dependents:S[]` (current blocked items), `state_change?:ID` and `previous_seconds?:I`. Each R05 attempt adds `request:S, identity:S, commit:S, ci_commit:S, actions:S[]` and `timings.dispatched_at:T`. Each R05 entry adds `published_at:T`. Known `claimed_at` and `completed_at` are milestones in timings. Other named measurements are reported durations. The admitted source is `releases.source_commit`. Use preserved declaration `ci_commit`, `tree` and `branch` for release pins. Current repository configuration and target environment can differ. The exact frozen document stays on the signed claim boundary. Absent old pins stay unknown.

R01 and R04 Item and R02 and R05 History carry the indicated release mode and current item state. R06 through R09 retain their scoped rows. Join attempt to request, item, release and recorded item state by key where visible. A passed item or historical state transition is the authoritative verification result. A built attempt records artifact production only. Archived closes obsolete legacy publication work without erasing any previous publication or rejection. Neither passed nor archived is queued, held, publishable or awaiting a writer. The exact action offer and the targeted decision govern retries. Stable publication exceptions never grant a Check rebuild.

The header chip and its single inverse action follow committed dispatch_changes before any layout hold, including in the initiating tab with either HTTP or stream first. The chip is the sole current gate display. HTTP alone cannot update it. Preserve frozen intent, targeted rechecks and one submission per confirmation. Layout, playback, discovery readiness and transport remain independent. Progress uses mutually exclusive stages and cumulative rendering locally. No animation, count or cursor fields are added.

## Commands and decisions

R05–R08 expose `actions:S[]` and sparse `refusals:{verb:{code:S}}`. A denied verb can have no further explanation. A conditional action remains in `actions`. Only eligible ambiguous repeats also have the **top-level** `expected_canceled_event_id:ID`. R05 and R06 offer retry, rebuild and acknowledge. R07 offers retry only for the current applicable build attempt. R08 offers writer retry. Its independent `restore?:{point_id:ID,allowed:B,code?:S,publication_id?:ID}` describes the associated point. On `rotation_in_progress`, the nested publication ID identifies the reserving writer. R04 and R11 carry current item offers without the refusal detail. Refresh decisions after changes to target, current attempt, policy, support, acknowledgment, writer, point or plan.

POST an object to the exact path. Values in the table are shapes. An ordinary success is HTTP 200 `{"error":false,"message":""}` with possible informative text and the extensions below. A refusal is `{error:true,message:S,code:S}`. Show the message and branch on the code. Unknown codes require a fresh read. Authentication, method, availability and transport failures need not carry the decision envelope.

| POST | Body | Meaning and evidence after success |
| --- | --- | --- |
| `/api/wave-dispatch` | `{wave:ID,dispatch:"active"\|"paused"\|"canceled",expected_sequence?:I}` | `dispatch` and `sequence` in result. Observe `wave_changes` and whole wave replacement. |
| `/api/retry` | `{item:S,request?:S,attempt?:ID,expected_canceled_event_id?:ID}` | A failed build queues an intent. Follow `wave_events.repeated_attempt_id` to the original. |
| `/api/rebuild` | Same item form | Published supported Stable item or exactly targeted terminal exception. Fresh revision at take-on. |
| `/api/retry` | `{publication:S,expected_canceled_event_id?:ID}` | Failed operation string. Success also carries `plan_disposition` equal to `retry` or `ineligible`. |
| `/api/acknowledge` | `{item:S,state_change:ID}` | Join the matching `state_acknowledgements` row for actor and time. Current duplicates succeed with the original record unchanged. |
| `/api/acknowledge` | `{items:[{item:S,state_change:ID},…]}` | One transaction. Result adds `acknowledged:I` counting satisfied selections and `skipped` containing the changed or unavailable input pairs. |
| `/api/dispatch-paused` | `{paused:B}` | Global gate. Only a change creates a `dispatch_changes` row. Pending restore blocks resumption. |
| `/api/restore` | `{target:S}` | Point name. Creates a restore wave. Recheck retention and rotation at submission. Pauses global dispatch if needed. |
| `/api/downstream-rebuilds` | `{provider:S,enabled:B}` | Repository name. Changes the provider-wide propagation gate. |
| `/api/automatic-rebuild` | `{repo:S,provider:S,enabled:B}` | Consumer and provider repository names. Changes one direct pair. |
| `/api/admit-tag` | `{repo:S,tag:S}` | Reconcile the declared tag and commit. Observe the release, items and admission event. |
| `/api/reconcile` | `{}` | Refresh discovery. Reconcile from the subsequent committed state. This command can be unavailable. |

Machine-readable denials for known targets follow these rules.

| Status | Codes | Operator response |
| --- | --- | --- |
| 400 | `invalid_input` | Correct malformed fields, partial attempt targeting, bad IDs or unsupported input. |
| 400 | `not_retryable`, `not_rebuildable`, `not_actionable`, `writer_busy`, `not_failed`, `restore_pending` | The selected operation is unavailable. Reevaluate after evidence changes. |
| 404 | `not_found` | Resolve the identified item, publication operation, wave or tag again. |
| 409 | `stale_attempt`, `state_changed` | The targeted operation and attempt, or the selected current problem, changed. Review the successor. |
| 409 | `stale_sequence`, `wave_closed`, `canceled_intent_changed` | Refresh the control or intent evidence. Never silently substitute a new condition. |
| 409 | `rotation_in_progress`, `ineligible_rollback_point` | Recompute against the current retained set and R08 point decision. |
| 409 | `retag_conflict` | An explicit stable tag admission conflicts with the admitted commit. |
| 401, 403, 405, 503 | No contract decision code required | Reauthenticate, correct permission or method, or wait for authoritative recovery. |

Discovery can fail before explicit tag admission reaches its command decision. A package ownership conflict during reload is a discovery failure. The operator sees 503 and must reconcile when available. Do not rely on an internal `package_already_owned` classification appearing in HTTP. A completed scan that lacks the requested tag gives 404 `not_found`.

### Wave policy

Send `{"wave":31,"dispatch":"paused","expected_sequence":2}` to pause an observed active wave. The optional sequence is a nonnegative integer. The caller never supplies actor or time. Initial active policy has sequence zero. No control group appears in the initial summary. Validate the body and wave before comparing policy. Evaluate in this order.

1. If desired equals current, return 200 even if stale or closed. Keep time, actor, sequence and all work unchanged.
2. A different value on a canceled or settled wave returns 409 `wave_closed`, including when also stale.
3. Otherwise a mismatching supplied sequence returns 409 `stale_sequence`.
4. Commit one change and increment once. The result and both conflicts include the committed `dispatch` and `sequence` with a meaningful message.

Pause holds future work. Continue re-evaluates it without duplication. Cancel permanently withdraws only this cause. An independent active cause can authorize shared work once. Each publication entry must qualify. A definitely unsent reservation can be withdrawn with owned holds released and the frozen attempt retained. A committed send can have no run ID. Uncertain delivery must keep its identity through recovery. No control cancels an external run or resumes global dispatch. Waiting restores can be canceled. Handed-off work reports its real result. A canceled wave can have `running:true` while draining.

### Exact actions and guarded repeats

Use the composite key as JSON text. Supply both `request` and operation-local `attempt` when targeting. Ordinary first item-only submissions remain available. A display ordinal or publication row ID cannot replace the operation identifier. An exact build target that has moved conflicts even if the verb would now be allowed. A stale historical try can report `stale_attempt`. A current failure requires a new acknowledgment only while attention is true. An exact duplicate succeeds without rewriting the actor or time. Never transfer an acknowledgment to the next problem. A newer published version of the same package and target can supersede an older problem. Acknowledgment preserves history, dependencies and blockers.

Every accepted operator retry or rebuild creates a distinct starting event of kind `retry` with `requested_action` equal to `retry` or `rebuild`, `started_by`, `at` and `repeated_attempt_id`. The retry event and action marker record the authenticated subject. Control changes and restore starts use the login name. A display name, email and subject need not be interchangeable. The original `attempt_actions` marker keeps its original identity, actor and time. Only its first proven retry event owns that marker. Equal seconds cannot distinguish events. Pending intent admits no duplicate.

If the latest eligible intent was canceled before take-on, observe its starting event ID in the detail and bind it on a **fresh** operator action. Send, for example, `{"item":"pkg-01/4.8.2/t-06","request":"b.sample.1","attempt":2,"expected_canceled_event_id":71}` or `{"publication":"p.sample.2","expected_canceled_event_id":74}`. An item repeat requires the full exact target. Missing required, stale or inapplicable conditions give 409 `canceled_intent_changed`. Wrong type, zero or negative gives 400. A newer pending intent supersedes the old condition. After another cancellation obtain the new ID. Only one racing guarded submission can win. The precondition covers this unchanged-target ambiguity only. It is not a general idempotency key.

On an unknown outcome, retain the original body and show uncertainty. Read current detail and inspect events by repeated attempt, actor, verb and dispatch state, acknowledgments by original state ID, or audit rows by setting or restore identity. Match only evidence proving the effect. Do not retry on reconnect, a stale conflict, redirect, repeated stream event or page reload. If a distinct intent cannot be identified, preserve uncertainty.

For a Check, retry applies only to the same eligible failed request and frozen inputs. Refuse changed or ineligible bindings without substituting a request. A legacy retry retains its earlier contract and cannot earn Passed. Never offer Check rebuild, new publication or recovery by a new Check plan. Honor applicable canceled-intent guards. Refuse stale or ineligible selections through existing command decisions. Preserve outcome uncertainty. A Check-containing writer may only finish the exact outstanding pre-transition handoff under the writer recovery rules. A proven obsolete plan is ineligible. Subject existing publication repair and rebuild descriptions below to these Stable-only restrictions. A restore may recover original Check membership without granting eligibility or creating a new Check writer.

### Publication, recovery and retention

Publication status is `active`, `retry`, `published`, `failed` or `ineligible`. Restore status is `waiting`, `active`, `restored`, `failed` or `canceled`. Interpret `writer_state_changes.state` through document kind `publish` or `restore`. Writer capacity and writer occupancy have different lifetimes. An observed completion frees capacity while the writer can remain busy waiting for evidence. Only failed publications are eligible for manual retry. Recheck the predecessor, rotation and every retirement. A valid queued retry retains failed-entry inhibition until take-on. Canceling its sole intent before take-on restores `failed`, preserves the diagnostic and retirement suppression, clears the pending event and releases only owned marks and rotation. An obsolete plan becomes `ineligible` and allows fresh planning. A later read may already show a different status from the committed `plan_disposition`.

Inspect `publication_items` by publication ID and position even after success. Null result is unresolved. `published` includes already published. A rejected item has `result:"rejected"`, reason and failure class. Keep successful siblings. An entry rejection never grants permission to retry the successful writer.

| Failure | Effect |
| --- | --- |
| `artifact-unavailable` | Delay publication. |
| `artifact-expired` | Reconsider the build. A previously published revision needs a new revision. |
| `served-digest-changed` | Repair previously published output with a new revision. |
| `artifact-invalid`, `immutable-conflict` | Terminal for automatic recovery. Offer an explicit rebuild only with current supported, otherwise eligible built attempt and proven rejected entry in a validated published batch. |

The repair event is allocated only as needed for previously published requests with an active origin and qualifying expiry or digest change. Eligible entries in that report share the event. Held or canceled origin retains its causes. Expiry with no earlier output does not create that event.

Terminal recovery requires exact targeting. Preserve the prior attempt, rejection, acknowledgment, siblings and ancestry. A canceled intent can leave the item enrolled. Revalidate the retained entry and original verb on a guarded repeat. Only the eventual first committed take-on advances the shared package/version/target high-water mark, makes a fresh immutable request and starts local attempt one. Later withdrawal cannot undo allocation. Ordinary retry can reuse a request only for unchanged product identity with usable matching inputs. An ever-published revision can be republished only from its original artifact.

Use complete membership sets from one current boundary. Let E be effective output IDs and M the point's `rollback_members.output_id` set. Add M minus E and remove E minus M. An absent set in partial history is unknown. A complete empty set is meaningful. Preview reserves nothing. `pre-x` uses the retained rows directly. Retain the three newest publication references subject to protected baselines and pinned restore exceptions. A queued retry can reserve rotation without a slot. Restore validates target and commit before membership changes and never rewinds revisions.

When the planner evaluates a new automatic publication, it suppresses an unchanged terminally failed retirement set even if unrelated entries are ready. Those entries can still publish. Both the selected retirements and the outgoing plan omit that set. An older `publication_retirements` row records the immutable plan. Check `retention_marks` for current reservations and `outputs.effective` for membership. Releasing a mark allows otherwise eligible input selection. A changed set is evaluated normally. An explicit guarded retry is independently revalidated against its predecessor, rotation and current protection rules.

Retention separately protects the two highest Stable version-revisions per package and target, effective legacy Check packages and required closures pending separately authorized retirement, the seven-day window, protected frozen closures, planned outputs and transitive runtime requirements. `retention_marks` prevents selection during planned retirement. Absence of a mark does not identify a protection rule. Historical upload evidence cannot guarantee retrieval now.

## R11 stream and state reconstruction

Use a single subscription per client. Negotiate identity, gzip or deflate with `Accept-Encoding`. Respect `Vary: Accept-Encoding`. Compressed streams flush each frame without waiting for EOF. Read complete SSE records separated by an empty line. Ignore keep-alive comments. Snapshot and patch have `id: run:version`. This cursor is independent of every executor run, release version and wave sequence. `caught-up` has a JSON string and no new ID.

| Event | Required data and operation |
| --- | --- |
| `snapshot` | Replace the whole baseline atomically. Includes the metadata and dictionaries below, `keys` and `rows`. |
| `patch` | `version:I, generated_at:T` plus affected rows or metadata only. Install one complete event at a time in increasing version order. |
| `caught-up` | A JSON string such as `"r1:18"` confirms delivery through the applied cursor. Can follow zero patches or a replacement baseline. |

```text
Snapshot {
  run:S, version:I, generated_at:T, daemon_version:S, daemon_started_at:T,
  email:S, load_error:S, discovery_ready:B, workflow_repository:S, github_web_base?:S, package_browse_root?:S, capacity:I,
  timing_seconds:{batch:I,unclaimed:I,execution:I,writer_grace:I,poll:I,retention:I},
  keys:{table:S[]}, rows:{table:[keyValues,columns][]},
  dependencies:[ID,ID][], retained_points:ID[], current_publication?:ID|null,
  waves:{decimalID:Wave}, tries:Try[], publication_ids:ID[],
  output_waves:{decimalID:ID[]}, last_build_seconds:{packageTarget:I},
  actions:{decimalID:S[]}, failures:{decimalID:Problem|Marker}
}
Problem {attention:B,superseded_by:S}
Marker {stage:"paused"|"canceled",attention:false}
Wave {
  id:ID, kind:S, running:B, at:T|null, last:T|null, settled_at:T|null,
  started_by:S|null, release_id:ID|null, repeated_attempt_id:ID|null,
  requested_action:"retry"|"rebuild"|null, catalog_commit:S|null,
  publication_id:ID|null, restored_to_point:S|null, restored_to_publication_id:ID|null,
  restore_id?:ID, restore_status?:RestoreStatus, items:ID[], repositories:ID[],
  attempts:ID[], state_changes?:ID[], dispatch?:S, changed_by?:S, changed_at?:T,
  sequence?:ID, held?:I
}
Try {
  id:ID, item_id:ID|null, document_id:ID, number:ID, kind:"build"|"publish"|"restore",
  waves:ID[], event_id:ID|null, parents:ID[], publishes:ID[],
  publication_id?:ID, dispatched_at?:T
}
```

`load_error` is empty when there is no recorded load error. Respect recovery and discovery state. A snapshot contains the entire event and attempt directories. Detailed rows cover current facts, including the latest head of every failure, acknowledgment evidence, active work, running waves and the complete recorded rebuild audit. Only the latest dispatch change need be included. Settled restores can be absent from current rows. Use R10 for earlier dispatch changes. Current row selection can be narrower than accumulated history.

The event stream carries the response header `X-CoreCI-Dashboard: 5`. Require it before installing any frame. Cookie-authenticated commands must send the same header. Refresh outdated clients after a 409.

Refresh existing dashboard tabs with the coordinated service and asset update. Install a fresh R5 snapshot before resuming under these coverage rules. Snapshot gains github_web_base?:S, a validated public HTTPS web base with an optional path prefix and no trailing slash. Omission disables run links. The base is fixed for the run and is not a patch field. Append the two separately encoded workflow_repository segments and /actions/runs/ followed by the exact decimal run ID. Never derive the origin from the API endpoint.

When configured, `package_browse_root` is a separate public HTTPS tree URL, normalized in the same way and fixed for the run. Append the individually encoded segments of the current `targets.environment.distribution_browse_path` to browse the distribution. Omit the link if either value is absent. A patch that supplies `environment` replaces that whole column. Discard a previous path if the new object lacks it or the environment is null. No inventory or scoped read is needed. The destination makes no publication or availability claim.

R11 declares publications, publication_items and publication_retirements in keys and carries the complete recorded row sets with all permitted columns. Each changed surviving publications and publication_items row in a patch contains all permitted columns, including nullable values. Keep unchanged rows absent, retirement links key-only, and unrelated changes sparse. The directory remains append-only. Confirm a fresh coordinated R5 baseline and a matching header for every publication ID. R4 can declare the same keys with partial historical coverage. Only then does a complete entries or retirements relation with no rows for a known publication represent an empty recorded set. An omitted patch relation means unchanged. Missing columns retain prior values, explicit column null clears, an empty column object can represent a key-only link and a null row deletes. Preserve tombstones across later detail reads. Only committed reinsertion or baseline replacement supersedes deletion knowledge. Apply each event as a unit. A replacement discards old scoped coverage and pending reads. The ordinary resume and authorization rules are unchanged.

R08 success covers the identified publication and both plan relations at that read boundary. Use it for detail and decisions. Never merge its plan rows over the complete R11 sets, including keys absent from those sets. A detail read carries no stream cursor. R09 cannot certify a complete plan and retains its existing field visibility and representation. An unloaded relation or position, inconsistent membership or an unresolved result cannot prove zero rejected entries. A complete artifact set with no entries can prove zero artifact rejections, but only two complete empty sets prove an empty plan. Preserve absent historical evidence and distinguish an unobserved conclusion from an unloaded field.

Join releases.verification_only and releases.check_number to items by release_id. Read passed and archived from items.state and item_state_changes.state at the relevant boundary. Never derive them from missing writer rows. Do not mix future item state into a causal piece. Page by identity with no list-driven R08 reads. A declared set with contradictory keys or columns requires recovery before use.

| Collection | Application rule for a patch |
| --- | --- |
| `rows` | For each `[keyValues,columns]` reconstruct the key using `keys[table]` in order. Merge supplied columns. Omission retains a value. Null clears a nullable column. `{}` can insert a key-only link. A null second element deletes that row. Preserve deletion knowledge when receiving older detail. |
| `waves` | Replace each supplied value in full by ID. Omitted `state_changes` disappears on settlement. |
| `tries` and `publication_ids` | Append each new identity once. Preserve identity and linkage. Join `attempts.outcome` and `publications.status` by primary key. Neither `outcome` nor `publication_status` is in the try summary. |
| `actions` and `failures` | Merge supplied item keys. `[]` clears actions, null clears an issue, missing keys retain prior values. A real failure with `attention:false` still exists. Its `superseded_by` is an item key or empty string. A nonproblem marker is a separate shape. |
| `output_waves` and `last_build_seconds` | Replace supplied keyed values. Preserve untouched entries. |
| `dependencies`, `retained_points`, `current_publication` | Replace each supplied list or scalar, including explicit null for the scalar. Before a successful writer there may be no current publication key. |
| `timing_seconds` | Replace the entire object on effective change. Options in this revision are fixed for the daemon run. |
| Other metadata | Replace only supplied fields. Keep run identity from the installed baseline. |

For a reconnect, send the last fully installed cursor as `Last-Event-ID` or `?resume=r1%3A8`. A nonempty header takes precedence. The service retains up to 1 MiB of uncompressed patch frames. No fixed event count or time span is promised. A valid same-run cursor gets the retained suffix and confirmation. A malformed, future, foreign or expired cursor gets a snapshot and confirmation. Restart changes run. A state reload invalidates history and requires a fresh baseline. Without a trusted baseline request a snapshot without either cursor. Never apply a partial frame or combine different runs. Ignore exact redelivery already installed or resnapshot on a discontinuity. Expiration or revocation can end the stream. A reconnect requires authorization. Do not retain privileged data across users or data origins.

### Directory and audit joins

`wave_events.kind` has six literal values, `admission`, `catalog or registration change`, `publication repair`, `retry`, `restore` and `automatic rebuild enabled`. The latest row keyed by `(event_id,sequence)` supplies `dispatch`, `changed_by`, `changed_at` and `sequence`. These and `held` are omitted together before first change. In partial history absence alone cannot prove initial policy. Held counts enrolled supported or built items held without other active authority. Running tracks all outstanding work including a needed final scan. `state_changes` names attributable item state IDs while running. `next_attempt` in a control row records an allocation boundary. It cannot date a send.

A try's `id` is the attempt PK. For builds `number` is the item-wide ordinal, otherwise it is operation-local. `parents` contains attempt IDs and `publishes` the planned build attempt IDs for a publication. Only publication summaries add `publication_id` and `dispatched_at`. An empty set of waves is possible. Count each occupied attempt once, even across several roots. For release progress count distinct declared items within that release. Track built, effective and problematic outputs separately. Scope can grow. Unloaded outcomes are unknown. Fetch a selected R06–R09 scope or display an unknown count. Avoid loading every historical wave to compute a total.

`dispatch_changes` keys are transition IDs. The newest `paused` controls global dispatch. Empty history means open. Direct action records its operator, configuration can record `configuration`. A restore-triggered pause records literal `changed_by:"restore"` and its `restore_id`. Build one lookup from restore ID to restore wave `started_by` on the directory. Resolve R10's link only when that ID has one matching entry with known actor. Missing, ambiguous or legacy null links leave the initiating operator unknown. Never infer from point or time. A prior pause remains unchanged.

`dependencies` pairs are consumer/provider repository IDs. `edges` pairs are consumer/producer item IDs. Provider permission is `!repositories.propagation_paused`. Pair permission requires absence of the `disabled_rebuilds` key. Both gates govern automatic propagation only. Only Stable producer edges exist in the current graph. A Check can be a consumer of eligible Stable inputs. Filter out Check producers before evaluating target, range, pending candidates or failures. Require the complete usable Stable closure and one output identity per package. Earlier selections and frozen bindings are historical evidence. Physical membership alone is insufficient. For both publication and re-enablement, exclude Checks before ranking eligible published Stable consumers per target. Re-evaluate the highest eligible Stable version for a changed binding from an enabled direct dependency. No replay of inhibited triggers. A Check can finish its initial work when inputs arrive, never by automatic re-enrollment.

`rebuild_setting_changes` has key `[id]` and columns `provider_id:ID, consumer_id:ID|null, enabled:B, changed_by:S, changed_at:T, event_id:ID|null`. Null consumer means provider-wide. One row records a real setting change, including an inhibited pair. A repeated value writes none. Only attributable new work links an event. Use current settings for scheduling. Audit before recording began is unknown.

### Classifications, timing and replay

Use `item_state_changes.reason_code` with the original diagnostic. A null code is unknown. Follow `blocker_id` to an item at the same cursor. Stop at a root, a cycle or the limit of evidence. A public blocker is a composite item key.

| Code | Evidence |
| --- | --- |
| `dependency_cycle` | `blocking_subject` is sorted item IDs including a self-cycle. |
| `closure_conflict` | Two sorted output IDs. Join each output through its request to the producer item. |
| `no_producer_in_range`, `target_missing`, `range_or_target_unavailable`, `target_or_registration_missing`, `outside_declaration_range` | Can include a prerequisite package name. Keep a combined cause combined. |
| `prerequisite_failed`, `waiting_for_prerequisite`, `missing_openwrt_register`, `no_deb_hook`, `no_rpm_hook`, `no_ipk_hook`, `no_apk_hook` | Use recorded dependency or hook evidence. Waiting stays a disposition. |
| `report_too_large`, `publication_failed`, the five entry failure classes above | Preserve the causal writer or entry. |
| Unknown or null | Preserve text and arbitrary JSON subject. Never infer type from array length or parse the diagnostic. |

Attempts have `run_state` dispatched, claimed, completed or superseded. `outcome` can be null, built, failed, published or restored. `conclusion` is open nullable external text, including `cancelled`. Report-first work can lack a conclusion. `dispatch_state` pending or sent describes local delivery. `uncertain:true` can coexist with pending after a failed transport. Missing external ID proves nothing about send. Use a known run ID with its workflow repository to identify external execution. There is no guaranteed web origin, physical lane, runner identity, job log, live step percentage or observed artifact retrieval service here.

* Reservation starts at `dispatched_at`. The unclaimed threshold adds `timing_seconds.unclaimed`. Claim delay includes handoff and delivery. Execution threshold adds `execution` to `claimed_at`. `poll` is an interval. `poll_at` is the attempt's scheduled check.
* Execution duration needs both claim and completion. Observed writer completion can release capacity before report acceptance. Missing-report grace adds `writer_grace` to that completion. A failed report uses separate backoff. `retention` is the fixed 604800-second output window.
* For an applicable built attempt, earliest evaluation is `max(completed_at + batch, retry_at)` with the retry term omitted if null. Missing completion stays unknown. Pass cutoff, support, authority, writer, restore, backoff, report size and capacity still matter.
* `last_build_seconds["pkg-01/t-06"]` spans versions. Use the most recently completed settled successful build with claim and completion. Equal completion seconds favor the longer duration. Zero is measured, absence unknown. This cannot forecast completion.
* At cursor T use the latest applicable state and selection per item and prerequisite at `bound_at`. Keep frozen bindings, all parent edges and exact acknowledgment times. Respect reservation, claim, completion, writer state and availability changes independently. Before a known baseline report unknown. A late writer result cannot establish an earlier publication. A live result arriving at fixed T updates the evidence pool without moving T.
* `last` summarizes recorded activity. `settled_at` records the transition second on first finality, including immediate closure. It can follow cancellation, publication settlement or a quiet final scan. It is nullable for old closed waves. It is not the database commit completion time. `running` governs current finality. Use known within-relation order, causal edges and per-wave sequence. Keep unresolved same-second ties together. Stream IDs order deliveries within a run only.

## Immutable reads and deployment compatibility

Use `/api/waves/{id}?representation=2` and include representation, origin, daemon run and wave identity in the in-memory scope. Representation separates caches across released serialization changes independently of DB version. It selects no old serializer. A pre-upgrade immutable URL can bypass validation for a year. Discard in-memory data on origin or baseline change. R09 success has `Cache-Control: private, max-age=31536000, immutable` and a strong ETag over selected entity bytes. Identity, gzip and deflate can have different tags. Send the exact validator for that encoding in `If-None-Match`. A 304 has no new body. Old pieces may lack relation keys or fields. Fill missing historical evidence without overriding live values, explicit nulls or tombstones. R09 excludes mutable output membership and publication timing and filters publication or entry results outside its causal scope. Read current values from current rows.

Use verified schema 31. Upgrade earlier supported schemas through the exact final 30 definition. Reject unrecognized intermediate drafts. Preserve epochs, floors, historical unknowns, documents, acknowledgments, settled pieces and release identity. Older Check records receive verification_only=false. Never synthesize passed. Require a fresh baseline after the coordinated update. Keep representation 2 only for unchanged historical serialization. A changed released representation requires a new query value, cache identity and byte-specific validators before rollout.

### Non-operator boundaries

A replacement client never calls the signed interfaces. `POST /api/v1/github/webhook` accepts signed provider notifications. Success, scheduled or ignored delivery, invalid input, unauthorized signature and unavailability can yield 200, 202, 400, 401 and 503. For each of `requests`, `publications` and `restores`, `POST /api/v1/{kind}/{operation}/claim` and `/report` use signed URL-encoded executor forms. Claims carry positive `attempt`, `run_id` and `run_attempt`. Only the current owning run with run attempt 1 receives a signed grant with frozen document bytes. Reports use `status=finished` and matching build, publish, restore or failure outcome with applicable inventory, artifact, result, target, commit, diagnostic and timing evidence. Matching duplicate final reports are idempotent. Stale or conflicting ownership can return 409. Invalid forms, signature or storage failures can return 400, 401 or 503. Observe effects through authorized reads. Never put workflow credentials or signed document bodies in a client.

The frozen build contract for independent Checks is Y-check-1. Only a signed successful finished built report for its exact claimed operation, attempt and owning run with verification=Y-check-1, artifact ID, digest and complete validated inventory may yield passed. Include this field in report identity. Only a successful Y-check-1 built report carries this field. Reject an inapplicable field on a new report and preserve the original normalized identity of valid Y reports. A missing or malformed proof is invalid, an identical accepted final is idempotent and a conflicting or late valid final is refused. No accepted final before observed completion means failure under the existing build rule. Earlier Y documents and their accepted reports keep their original interpretation. Show an explicit null external conclusion as “not observed” and an absent field or unloaded attempt as “not loaded”.

### Walk through the fixtures

[build.json](build.json) contains reads, command bodies, status codes, successes and refusals. [live.sse](live.sse) contains complete uncompressed frames. [resume.sse](resume.sse) is the resumed suffix for `Last-Event-ID: r1:8`. A new baseline discards this cursor. Records come from synthetic local services. Daemon run and database epoch identifiers were replaced consistently within each case. Each file group represents its own database. Values do not prescribe defaults.

| Cursor | Expected installed evidence |
| --- | --- |
| r1:8 | Claimed attempt 1 has one slot. Wave 2 is active by omission. Batch is 37 seconds. |
| r1:9 | Pause sequence 1. Wave 2 still running, held zero. |
| r1:10 | Continue sequence 2. Same attempt. The stale conflicting request produced no transition. |
| r1:11 | Failure on item 1 requires attention. Retry and acknowledgment available. |
| r1:12 | Final pass opened. Keep previous fields. |
| r1:13 | Scan closes wave 2. Install settlement and drop running-only state IDs. |
| r1:14 | Acknowledgment preserves failure with false attention. Retry remains. |
| r1:15 | Global dispatch paused. |
| r1:16 | New retry intent. Explicit `actions["1"]=[]` and `failures["1"]=null`. Omitted batch remains 37. |
| r1:17–18 | Later pass and item rows arrive. Keep intent, prior acknowledgment and global pause. |
| caught-up | Confirm r1:18 without changing rows. |

[mixed.json](mixed.json) includes a successful writer with one terminal reject, a published sibling, R08, a badge and refused retry. [terminal.json](terminal.json) and [writer.json](writer.json) include stale submissions, competing guarded repeats and subsequent snapshots. [settings.json](settings.json) covers reconcile, tag admission, both gates and an invalid point. [restore.json](restore.json) covers repeated same-point restores across operators. The response order of racing requests is not causal evidence. Use the committed event IDs.

Deferred additions include the candidate timing map, evaluated queue list, extra history and point GETs, extra product environment, retention explanations, runner observations, run URL, expiry forecast and a cross-table sequence. None is needed to interpret the listed fields.


[shared.json](shared.json) and [late.json](late.json) each contain an initial `snapshot`, ordered `patches` and a `fixed_version` for an independent evidence capture. For the shared builds, canceling just one owner preserves attention. After the last cancellation, existing and late failures still have heads with false attention. In the late case, retain version 15 while applying versions 16–18 to the live view. At 15, writer attempt 2 has completed with conclusion `neutral`, null outcome and no accepted publication. At 16 the outcome and publication become published. Deduplicate attempts even if several waves name them. This version example demonstrates delivery order. It cannot grant an order to unrelated same-second historical records.

### Replay locally

From the extracted package run `python3 docs/dashboard-api/replay.py` with standard Python 3 and assertions enabled. The harness reads local files only. It never submits a recorded request. It checks each captured version against its prefix, compares the retained suffix to continuous delivery and keeps the frozen cursor independent of later outcomes.

[requests.json](requests.json) is the exchange index. Use `file` and zero-based `position` to locate a POST in `commands`. The entry pairs the request method, path and JSON body with `status` and `response`. For a GET, select `reads[path]` in the indexed file. A stream entry identifies the file, request headers and first and last delivered IDs. The event data and responses preserve wire values after consistent anonymization within each scenario. Transport credentials, signing material, TLS records, transfer chunk boundaries and unrecorded headers are excluded. Object order and whitespace in JSON examples are immaterial. Do not use reformatted examples as strong-validator inputs.

[retirement.ndjson](retirement.ndjson) adds 17 exchanges for the cancellation regression. Each line contains a request and its response or an independent snapshot. These snapshots straddle a daemon restart. They do not form a retained patch sequence. Publication 4 remains failed with its original entry and retirement. After cancellation the pending event and mark are absent. Output 1 stays effective while publication 5 moves from active to published. Its plan omits that retirement. The value in `expected_canceled_event_id` is suppressed during writer occupancy. A fresh action must reread eligibility and use a currently offered guard. The separate guarded retry and changed-predecessor cases are listed in the [coverage ledger](coverage.md).

For independent integration, supply captured payloads directly to the consumer's ordinary HTTP and SSE entry points. Compare outbound requests before delivery against the selected exchange. A missing read, an unexpected identity or a changed body is a mismatch. Do not translate fields, replace identities or synthesize successful responses. Keep fixture groups separate, since an identical number in another database can refer to unrelated work.
