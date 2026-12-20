# core-ci — state and publication specification

Section 7 defines the scheduling and publication contract. Its marked owner amendments are authoritative.

## 0. Goal

core-ci admits tagged releases, selects exact dependencies, allocates revisions
and dispatches builds, publications and restores. MariaDB holds the facts needed
to make and recover each decision. Packages maintains the single feed.

## 1. Constraints

Run one SNode.C event loop with asynchronous MariaDB, HTTP and timers. Build the
scheduler and persistence interfaces independently of SNode.C. Compile C++20 with
-Wall -Wextra -Wpedantic -Werror. Expose decisions and dispatch work after commit.

## 2. Ownership and workspace

Registered repositories own their declarations and hooks. Packages owns the
target catalog, build environments and workflows. core-ci owns selection, retry,
retention and restore intent. The publisher signs packages and reports the result.

The canonical source is /home/voc/projects/snodec/core-ci. Agent builds use
/home/voc/projects/snodec/build/codex/core-ci/contract-y and a separate sanitizer
configuration. Manual builds use /home/voc/projects/snodec/build/qtcreator/core-ci/.

## 3. Declarations and admission

Read the registry and catalog at one resolved commit. Read each schema-2
declaration and ci/ tree hash at its default-branch tip. Validate unique names
and targets, range syntax, types and relative hook paths. Reject duplicate JSON
keys and documents over 1 MiB. Preserve committed declarations on read failure.
Reconcile on startup, at the configured interval and on request. Paginate tags,
peel commits and apply Y2 admission and pass cutoffs.

## 4. Scheduler and durable state

Commit releases, eligibility, forward prerequisites, picks, frozen documents,
per-key revision allocation, attempt ownership, completion and deadlines.
Record published outputs and their inventories, effective membership, rollback
point membership, pending retirements, pause, restore intent and the unsettled
writer. Build availability and retention decisions from those committed facts.

Run Y14 over the committed node vector. Derive waiting during the pass.
Queue selection and slot reservation recheck the inputs and pass cutoff.
Observe execution completion independently of callback delivery and writer settlement.

## 5. Transactional persistence

Create the Y schema on a fresh InnoDB database with its own operation epoch.
Seed per-key revision allocation from the old database backup at cutover.
Use a database-scoped GET_LOCK for exclusive daemon ownership. Configure utf8mb4
and autocommit on connection. Write and validate typed fields and encode SQL
strings as _utf8mb4 hex literals. Reject unexpected schemas or corrupt state.

Compute a transition against the committed projection, persist it atomically,
then apply it to the projection. Unchanged inputs require no write. Return 503
on unavailable storage or uncertain commit and reload before deciding or
dispatching again. Reconnect with bounded backoff and honor framework shutdown.

## 6. External interfaces

### Inbound routes

Signed GitHub pushes enter at POST /api/v1/github/webhook. For each of requests,
publications and restores, POST /api/v1/{kind}/{id}/claim returns the signed
grant containing the immutable document. POST …/report accepts the final outcome under Y10. Verify
X-CoreCI-Timestamp and X-CoreCI-Signature-256 over timestamp + "." + raw form body
before parsing. Reject an invalid signature or skew over 300 seconds with 401
and malformed input with 400. Sign the successful claim response. Authenticate
the claim owner and validate the entire final report before committing.

Public status and badges use GET /api/v1/status.json and
/api/v1/badge/{package}/{target}.svg. Authenticated dashboard assets and events
use /, /style.css, /app.js and /events. Preserve /auth/callback and the owner
actions for retry, admit tag, reconcile and pause. Provide owner restore under Y9.
Owner amendment: serve dashboard HTML, CSS and JavaScript from disk on request.
The dashboard-assets option defaults to the CMake installation data directory's
core-ci/dashboard subdirectory. Missing required assets prevent startup. A file
removed at runtime returns 404. Ship one installed copy without embedding.
Owner amendment (5 December 2026): The daemon declares applicable owner actions,
starting with Acknowledge, in dashboard snapshots, patches and on-demand details.
An empty list clears earlier controls. Validate session and exact attempt at
execution and restrict coalesced patches to currently authorized streams.
A single scheduler decision supplies each applicable authenticated action, its refusal code and command validation. Item and build details expose item actions and sparse refusals. Try detail exposes applicable build retry. Publication detail exposes publication retry and the associated point’s restore decision. Commands revalidate committed facts. Preserve error and message, include a stable code for a command refusal, distinguish invalid input from an unavailable action under 400, and return 409 for stale evidence and state conflicts. Preserve the existing authentication, authorization and unavailable-state boundaries.
Owner amendment: the dashboard offers Retry and Acknowledge beside a failed build.
Acknowledging the current problem state follows the state-record rule below. Retry and dependency blocking retain their meanings. A
newer published version of the same package on the same target automatically
clears the older failure from attention. The server projects attention once for failed,
blocked and publication-failed items. The Failed links and Needs attention
use that field. A newer built version alone leaves attention open. History retains the failure, its
acknowledgement and its frozen inputs under Built with. Link each open failure directly to its build page. Show the stream connection
status and last update time in the header.
Known routes reject unsupported methods with 405. Unknown identified resources return 404. Repository lookup is a collection search and returns 200 with an empty items array when no repository matches. Match each public or authenticated item key as one path segment, decode percent escapes exactly once across the entire request path and compare decoded identity bytes exactly. Hexadecimal digits are case-insensitive. A literal plus remains a plus. A malformed escape in the matched segment returns 400. Never decode a second time. Preserve no-store for dynamic responses, except the specified immutable settled pieces, and return 503 while authoritative state is unavailable.
Retain the optional HTTP 308 redirect to the configured HTTPS origin.

The webhook body limit is 25 MiB, the signed report body limit is 1 MiB
and the other body limit is 64 KiB. Limit headers to 64 KiB and 100 fields,
and start lines to 8 KiB. Measure complete encoded reports under Y8.

### GitHub and service configuration

Use GitHub App JWT RS256, a coalesced installation-token cache, one refresh on
401, TLS host and chain verification, request timeouts and same-origin paginated
lookups. Dispatch build.yml, publish.yml and restore.yml with operation id and
attempt. Recover run ownership, completion and cancellation under Y11.

Use the SNode.C coreci configuration and the coreci and optional coreci-redirect
WebApp instances. The service runs /usr/bin/core-ci with --config-file
/etc/coreci/coreci.conf. Configure registry, catalog, workflow repository, App,
API, CA, HTTPS origin, HMAC files, IDP, subjects, database and reconciliation.
Owner amendment (5 December 2026): Use SNode.C listen retry for recoverable HTTPS
and enabled redirect bind failures. Ship reuse-address=false. Preserve fatal
configuration diagnostics and recover in the same process after a port is released.
Read secrets from operator-owned files. Preserve the 20-slot default, 2-minute
publication batching, 5-minute run polling for attempts without an accepted final report, configurable unclaimed queue deadline, 6-hour
execution deadline and 15-minute publication/restore callback grace. Workflows take the service
origin from CORECI_ORIGIN. Persist pause and allow the current writer to settle.

### Dashboard

Preserve OAuth authorization code with PKCE S256, state, nonce, MFA ACR,
RS256 verification, introspection and subject allowlist. Preserve secure HttpOnly
SameSite=Lax sessions. Send an immediate committed SSE snapshot, revalidate at
60 seconds, enforce expiry, coalesce changes within a second and keep idle
streams alive every 30 seconds. Preserve the 64-stream limit and SPA navigation.

Project passes, per-repository queues, waiting items, reservations, the writer,
restore status, reasons, versions, revisions, bindings, run links and measured
timings. Public status and badges use the same committed facts.

Owner amendment (8 December 2026): The dashboard uses one visual language around
a Timeline. Where earlier dashboard text in this SPEC prescribes presentation,
this amendment takes precedence; the state names and state colors stay. It
supersedes the earlier owner requirement that the dashboard stay pixel-identical
to the previous core-ci dashboard. Every page keeps all of its information; the
layout amendment below decides its order. The overview, repository, release and build pages show a Timeline
below at full width: the scope's entity as root (the overview: every release in
its window) and the builds it triggered downstream, consumers whose requests
bound its outputs, transitively, plus unpicked consumers the scheduler would bind
to it. Views: an interactive release dependency graph (zoom, move, fit,
collapsible repositories) with readiness per target, runner lanes with the
writer, and a release x target matrix. Finished scopes play back from committed
facts with step forward/back, run mode, speed and time-axis zoom; active scopes
open live and follow the existing patches. Every attempt, including failed ones
and retries, stays visible. The overview and repository pages select their
window: active and last 7 days (default), all, or since a point in time to the
second. Window, visible range, cursor and view state are part of the URL.
GET /api/dashboard/timeline/{scope} serves the history from the committed
in-memory state. Record every fact: releases.admitted_at and admitted_by,
items.enrolled_at, and attempt_actions (retry, acknowledge) with time and
operator. Acknowledgements that existed before attempt_actions keep an unknown
time and operator, displayed as "unavailable".
Use the committed stream, immutable wave pieces and the existing scoped build, try, publication and dispatch-history reads for playback. This supersedes the earlier timeline-route requirement. Playback uses UTC epoch seconds. Preserve unknown baselines and unresolved ties. Use recorded causal order when available. Keep a fixed historical cursor independent of later live ingestion. Never infer a cross-table order or a send time from unrelated identities or equal timestamps.

Owner amendment (8 December 2026, layout): The page must not jump. Live updates
change the affected rows and cells in place and keep scroll positions, the row under
the pointer and keyboard focus. Every section has a reserved height and scrolls
inside itself; no section is shown or hidden depending on its content, and empty
states keep their space. A section grows only when configuration changes (a
repository added, slots changed) and only up to its maximum height; live state never
changes a size. Elements of stable height precede elements whose height changes,
and counts use fixed-width columns.
Owner amendment (10 December 2026, full lists): The release grid, Needs attention and
What holds the wave up show all their rows when the page loads or is navigated to.
After that, live updates may shrink these sections when rows leave, but never expand
them: rows added beyond the current height scroll inside the section until the next
load or navigation.
Owner amendment (8 December 2026, page template): Every page uses one template whose
positions answer the same question for the page's entity: (1) headline: entity,
state and the actions on that entity; (2) measures: counts per state, on a build page
its timings; clicking a state filters the grid; (3) what is wrong; (4) relations:
what it depends on and what depends on it, with the dependency graph; (5) time
control and grid; (6) the entity's own recorded facts; (7) runner lanes. A position
appears only on pages where it has content of its own. Every fact has one home page;
elsewhere it appears at most as a short reference with a link. Actions sit next to
the headline of the entity they act on: Pause and Reconcile on the overview, Admit
tag on the repository page, Retry and Acknowledge on the build page and in the
overview's attention list, Restore on the publication page. The state filter
replaces the lists filtered by state. Repository rows summarise all their versions
in the window as one bar in pipeline order (published, to publish, building,
queued, waiting, blocked, failed) and expand to release rows with one cell per
target; progress is shown as counts, the breakdown on hover. The time control shows
Live while following the current state and the playback factor (x1 to x10000,
remembered per page for the browser session) during playback; playback that
reaches the present returns to Live. Every change of an item's state or
disposition is recorded in item_state_changes in the commit that makes it; the
Timeline reads the state at any time from these records.
Owner amendment (9 December 2026, complete event stream): Every committed fact
reaches every dashboard subscriber. Each patch carries the committed row changes of
every table in commit order, projected generically from the generated row bindings,
so new tables and columns are included without further code; a patch never resends
unchanged rows. Only an explicit deny list stays out of the stream: the signed
execution document and other secrets stay on the workflow claim path. The browser
builds its views from the rows. The snapshot carries the current state and the
selected window; older history comes from the scoped endpoint.
Preserve primary-key order and sparse column semantics. Merge supplied columns, clear explicit nullable values, insert a key-only relation with an empty column object and delete a row on a null row payload. Replace a changed wave summary as a whole. Append each try identity only once. The try directory carries stable identity and linkage. Omit outcome and publication_status from it only after cold and warm histories have demonstrated correct failure counts and publication statuses without fetching every historical try or wave. Unknown evidence cannot establish a zero count. Read mutable results from attempts.outcome and publications.status by identity, loading scoped evidence on demand. A late historical read cannot reverse a current value, clear or deletion. Preserve numeric identity precision through emitted commands. Expose runtime timing_seconds with batch, unclaimed, execution, writer_grace, poll and retention in seconds. Replace the object on an effective change.
Owner amendment (9 December 2026, selections, resume and acknowledgement): Before
take-on the scheduler records each prerequisite's selected producer and output in
prerequisite_selections, append-only, in the commit that changes the selection;
take-on's frozen_bindings remain the immutable binding of a request. Event ids carry
the daemon run and the version. A reconnect resumes from the retained in-memory
history of the same daemon run; a different run, a version older than that history
or a database reload receives a fresh snapshot. This replaces per-stream numbering.
Acknowledgment is bound to the exact current item_state_changes record. A new acknowledgment requires current attention on a failed, blocked or publication-failed item. An exact accepted duplicate on the same current record succeeds without changing the original actor or time. A later state change ends its effect. Reject a stale individual selection with 409. Retry requires a proven current failure subject to the explicit canceled-intent rule. A proven terminal publication-entry rejection can offer only the explicit recovery rebuild under Y5 and Y8 in place of build retry. Group blocked items by recorded root and offer acknowledgment only when permitted. The root
is a failed or cancelled producer, or the recorded blocking reason with its subject:
no producer in range for a prerequisite, target missing, the members of a cycle, a
closure conflict, or a dependency lacking openwrt_register. Items blocked through a
blocked prerequisite join that prerequisite's root. Acknowledged items leave What is
wrong and keep their state and count, marked as acknowledged. Existing attempt
acknowledgements remain recorded and visible in history; an upgrade turns an
acknowledgement of an item's current failed attempt into an acknowledgement of its
current state record with the same time and operator.
Retain the latest state record and applicable acknowledgment evidence for each failure. Preserve actual failures caused only by canceled waves with attention false, and account for independent active causes. Keep nonproblem paused and canceled stage markers distinct. A null failure entry removes the issue. Record a nullable reason_code at an authoritative classified transition. Preserve the original diagnostic, typed blocking subject and unknown older evidence.
Owner amendment (10 December 2026, local time and Timeline track): The dashboard
shows every time in the browser's local time zone and names that zone; the time control
and its inputs use it too. MariaDB, the stream, the REST endpoints and shared URLs keep
UTC epoch seconds. The Timeline track spans from the start of the recorded history to
the end of the shown history and stretches and shrinks with a scroll-zoom bar: dragging
its thumb scrolls, dragging its ends zooms. The plain vertical wheel scrolls the page;
horizontal swipes and Shift+wheel scroll the track; pinch and Ctrl or Cmd+wheel zoom
around the pointer; click-drag pans; a click sets the cursor; double-click or Shift+Z
fits the whole history; End returns to Live. The track marks where recorded build-state
history starts; before it, counts read unknown and never count as failed or waiting.
Owner amendment (10 December 2026, acknowledging several builds): What is wrong
supports selecting items like a file browser: a checkbox per item and per root group,
click to select one, Ctrl or Cmd+click to toggle, Shift+click for a range, select all and
none. Acknowledge selected applies eligible exact selections in one commit, counts exact current duplicates as satisfied without rewriting them, and reports changed or newly unavailable selections in skipped. Live updates keep
the selection; items that leave the list leave the selection.
Owner amendment (10 December 2026, waves): Take-on records each request's cause:
the event that started it (a release admission, a catalog or target change, or a
publication that rejected a served artifact or found an ever-published artifact
expired, forcing a new revision), or a refresh, for which frozen_bindings marks the bound outputs whose new binding triggered
it. A wave is one starting event plus every request caused by it transitively through
triggering outputs. Waves may overlap; a build shared by several waves belongs to each
and counts once in combined totals. Requests recorded before this amendment have an
unknown cause. The Timeline track opens on the current wave, or on the most recent
wave when the runners are idle.
Each starting event records its kind explicitly. A catalog or registration change
records the catalog revision it was read from (the Packages commit) and which
targets or repository registrations changed, so every wave names its exact cause.
Owner amendment (11 December 2026, waves as the unit of history): A wave is a tree
of causes. Its root is a starting event; every attempt it causes is a node, and the
refreshes triggered by that attempt's outputs are its children, so every build is the
root of its own subwave. The cause belongs to each attempt, not to the request. An
operator retry or rebuild starts its own wave (kind retry, with operator and the
attempt it repeats), attached to the build it repeats, even for a single target of a
single version. A wave is settled when every attempt in its tree is final and no
refresh it caused is pending; a settled wave never changes and is served as one
immutable, compressed, cacheable piece holding every row it caused. Attempts recorded
before waves existed belong to no wave and are reached through their build's tries.
Record the first transition to finality in wave_events.settled_at, in UTC epoch seconds, in the same committed change. Include waves immediately final at creation. Use the same predicate as running. Never stamp old closed waves on load, substitute last activity or reopen a settled wave. Preserve the timestamp and immutable causal membership when later actions repeat an attempt.
The authenticated stream carries every permitted committed change. A snapshot carries current state, the complete wave and try identity directories, current failure heads and acknowledgment evidence, rows of running waves and all recorded rebuild_setting_changes. Send later setting changes as ordinary row insertions. Obtain earlier detailed history through the applicable scoped read or immutable settled piece. Compress responses and the stream when negotiated. Settled pieces are private and immutable within a representation. Use the representation query parameter on the existing wave URL and the same value in the reader cache key when released representation bytes change, independently of database version. Preserve the unqualified route. This parameter separates caches and does not request historical serialization. Use validators specific to the selected bytes. An absent historical addition remains unknown.
Owner amendment (Wave dispatch control). On the live Wave page the owner can
Pause or Cancel an active Wave, and Continue or Cancel a paused Wave. Cancel is
terminal. Settled Waves have no controls. Use explicit desired state, authenticated
committed changes with operator, order and time, and the existing dashboard stream.
A duplicate action is harmless. No action reopens a settled or canceled Wave.
Pause keeps outstanding work for the same Wave. Cancel withdraws its authority
for outstanding and future work. Remove canceled-only work from active totals
and attention while preserving actual build outcomes and acknowledgement records.
Apply control to all future core-ci dispatches, including automatic retries, new
publications, restores and downstream work. Shared work may dispatch once when any
owning Wave is active and ordinary gates permit it. Determine writer eligibility
per newly published entry. Preserve independent maintenance and unattributed work.
A definitely unsent reservation must not consume capacity needed by active work.
The committed send decision orders handoff against Pause or Cancel. Observe and
settle work already handed off, including ambiguous delivery and late callbacks.
Never request GitHub cancellation because of a Wave action. Preserve frozen
documents and existing dependency, check-tag, retention and global restore rules.
A Wave action never resumes global dispatch. Preserve original causal history.
Display the policy separately from jobs still finishing. Keep a paused or
draining history live until final, then preserve its immutable piece. Independent
later work cannot reactivate it. Cover shared causes, handoff races, publication,
restore, restart, attention, history and live browser controls in focused tests.
Use POST /api/wave-dispatch with wave and dispatch. The values are active, paused and canceled. Key wave_changes by event_id and per-wave sequence. Use dispatch, changed_by and changed_at on that relation. The changed summary includes those fields, sequence and held alongside running. Before the first change omit that group and interpret current policy as active at sequence zero. Preserve next_attempt as the allocation boundary.
Accept optional expected_sequence as a nonnegative integer. Authenticate, authorize and validate input and wave identity first. For this command, a canceled or settled wave is closed even when a canceled wave is still draining and running is true. A matching desired value succeeds with 200 and no transition, including a stale same-value request, initial active and a repeat on a closed wave. A different value on a closed wave returns 409 wave_closed. A different value with a stale supplied sequence returns 409 stale_sequence. Otherwise commit one change and increment sequence once. Both 200 and these 409 results include error, useful message, committed dispatch and sequence. A state conflict also includes code.
Every page shows one entity in the same positions, ordered by what the operator needs
first: headline and actions; measures; content, the entity's children live at their
latest wave and try; what is wrong; history, a list of identities; relations, where
dependencies and dependents appear as links with their state, never as their
matrices; runner lanes; details, collapsed. A position without content of its own
does not appear. The owner's mockup is the visual specification of every page. Overview: repositories,
expandable to one summary row per version; history lists running waves first, then
settled ones. Repository: the versions by targets matrix; history lists the waves
that touched it. Release: its targets and its waves. Build: its tries, each with its
wave. Wave: its cause, the tree of builds it caused across repositories, its
subwaves and retry waves, and the only time control, playing back the wave's
lifetime with the scroll-zoom track and its input mapping. Publication: the published
builds, earlier publications and restores. Runner lanes appear on the overview and
the wave page. Addresses name identities (repository, release, build and try, wave,
publication); only a wave's playback position is a time. This replaces the window
selection, the snapshot's selected window and the scoped history endpoint, the time
control and grid on every page, the track spanning the whole history and opening on
a wave span, and the release grid on the overview; the full-lists rule applies to the
remaining lists and the repository matrix.
Owner amendment (11 December 2026, growing sections, interim): Until the owner
decides otherwise, grids, lists and every other section with dynamic content show all
their rows and grow and shrink with their content, at load and during live updates; no
section has a maximum height or scrolls inside itself. This suspends the reserved
heights and internal scrolling of the layout amendment and the full-lists rule. Live
updates still keep scroll position, the row under the pointer and keyboard focus, using
scroll anchoring so content above the viewport changing height does not move what the
operator sees.
Owner amendment (11 December 2026, restores and publication membership): A restore is
an operator starting event like a retry (kind restore, with operator and the
publication it restores to); it starts its own wave, which owns the restore attempt
and every republication it causes. A refresh's parent edges point to the build
attempts that produced its triggering outputs, never to the publication that made
them available. A publication attempt belongs to the waves of its cause: the builds
it publishes for the first time, or the restore that made it republish. Republishing
a build never adds rows to that build's settled wave.
Each accepted operator build retry, rebuild or publication retry creates its own wave of kind retry with the authenticated actor, time, requested_action and repeated_attempt_id. Store the requested verb as retry or rebuild. Several events may repeat one attempt. Preserve its foreign key and the unique restore-document relationship. Keep only the original attempt_actions marker for a given attempt and action. Attribute that marker only to its original proven retry event. Retain historical attempt acknowledgments separately.
After cancellation before take-on, permit a deliberate repeat only for the same proven eligible target with no replacement or independently pending intent. This includes the Y5 recovery rebuild as well as ordinary build retry, rebuild and publication retry. For an eligible ambiguous repeat expose the top-level positive integer expected_canceled_event_id on authenticated item and build details, applicable build retry on try detail, or publication retry on publication detail. Omit it otherwise. Require its value on the repeat and atomically compare it with the latest applicable accepted starting event. That event must still be canceled before take-on. For builds revalidate item, request operation, operation-local attempt and requested action. For publications revalidate the operation, its current writer attempt and requested action. Reject absent required, stale or inapplicable evidence with 409 canceled_intent_changed and no work. Preserve ordinary first submissions. At most one competing repeat may create an event. Never silently add fresh evidence to a replayed command. An item-only command cannot bypass the repeat check. If the applicable cancellation cannot be established, deny the repeat. The dashboard must never automatically resend a command.
Owner amendment (13 December 2026, grouped dashboard collections): Complete access
supersedes complete default rendering wherever earlier amendments required every row
to be shown. At every level show the summary, operational exceptions and meaningful
groups first. Disclose individual records on demand without limits. Use flat rows
for independent active jobs or direct comparison only. Keep shared context only
where it applies to the whole group. Keep comparable summary rows equally compact
and aligned. Sections grow and shrink freely. Live changes and playback preserve
explicit disclosure choices, viewport, pointer and focus. A new actionable problem
remains visible and directly reachable even when its group is closed.
Overview keeps expandable repository summaries, active waves and occupied lanes.
Collapsed repository rows summarize the full release matrix for current work,
including retries, or the latest attempted release when idle. Keep a failed
latest release visible. Expanded rows summarize all versions and list each
version. Keep earlier actionable problems reachable in the attention list.
Repository compares versions by grouped target columns. Release leads with
outstanding work and distribution matrices of releases by architecture. Distinguish
absent combinations from unsupported targets. Build leads with the selected try,
then grouped timing, frozen producers and package details. Wave retains the actual
causal paths, shared work and publication intermediates at the selected instant,
summarizing completed branches and target groups. Publication groups its own plans,
results and retirements separately from feed availability. Group relations by
identity and blocked consequences under their causes. Show the exact selection
before bulk acknowledgement. Keep settled history closed initially at every width.
All target, try, wave, publication and recorded detail identities remain accessible.
Owner amendment (13 December 2026, integrated guide): One discreet Help control
in the shared header opens one modeless, locally bundled guide at the current
page's chapter. The complete guide is internally hyperlinked and includes
interactive explanations of core-ci concepts and operations. Keep teaching
material inside the guide. Its navigation and scroll are independent of the
dashboard. It never blocks dashboard interaction, live updates or playback.
A change of dashboard page, entity or Try closes it. Moving within the same
Wave's timeline does not. Illustrations never act on or change real data.
Owner amendment (dashboard-wide, operator perspective first)
Start with the user's purpose, questions and next decision. Show the facts needed
to act or investigate first, at the level of detail the user expects. Group by
meaning and keep individual records accessible. Judge compactness, consistency
and interaction by how well they help new and experienced operators monitor,
learn, troubleshoot and reconstruct events. Measurements support that judgement.
Preserve correctness, security, architecture and the approved source ceiling.

This replaces the rule that dashboard navigation closes Help.
One discreet application-wide Help control in the shared header opens the integrated
modeless User Guide at the chapter corresponding to the current dashboard page.
Once opened, the guide remains open and retains its content, reading position,
internal history and window geometry independently of dashboard navigation.
Activating Help again explicitly navigates the guide to the chapter corresponding
to the current dashboard page. Guide navigation never changes dashboard navigation.
The guide does not obstruct operational interaction, interrupt live updates or
interrupt playback. All teaching material remains inside the guide, and all
illustrative interactions remain isolated from production state.
Only explicit Close dismisses the reader. A contextual jump keeps the prior
reading position reachable through guide Back. Avoid duplicate destinations.

Across the dashboard and guide, comparable rows share columns. Progress tracks
start and end at the same positions and have equal widths. Only the fill varies.
Right-align tabular numbers in dedicated columns. Vertically centre labels,
values, indicators, tracks and controls. Keep disclosure positions and compact
default row heights consistent. Live changes in digit counts never shift tracks
or neighbouring columns. Adapt the collection as a whole on small screens.
Expanded details grow freely. Preserve all other accepted invariants.

Owner amendment (independent User Guide and target matrices)
This supersedes any earlier requirement to embed Help in the dashboard.
The single Help control requests a separate top-level browser window for
the User Guide. The browser may open a tab instead. Reuse that same window
or tab on subsequent activations. Only explicit Help activation takes the
reader to the current dashboard chapter. Preserve the independent reading
history, position, examples and window geometry across dashboard navigation,
live updates and playback. The reader remains usable if the dashboard closes.

Show navigation and reading side by side where space permits. On narrow
screens let the reader switch between them without losing their place.
Explain relationships and consequences with graphics and interactive
educational simulations. Keep examples local and isolated from real state.
The guide makes no scheduler API requests and opens no event stream.

Across comparable target matrices, align corresponding columns and centre
each heading over its status squares. Use consistent square dimensions,
row heights and spacing. Keep this geometry stable during live updates.
Preserve exact architecture and target identities and their navigation.

---

## 7. Scheduling, execution and publication (authoritative)

The scheduling and publication contract replaces Contract X v2 completely. Where §0–§6 or §8 still describe feed
reading, snapshots, receipts, staging feeds, feed_branch inputs, restore evidence or
the X rollout, they are superseded. The Y implementation rewrites §0–§6 and §8 to
match this section and removes IMPLEMENTATION-X.md in the same change.

Principles:
- MariaDB is the only authority of core-ci. Every binding, retirement, restore target
  and retry is decided from committed MariaDB facts. core-ci never reads the feed (no
  branch head, refs, ledger or feed file). The workflows that write the feed read it
  to execute their own operation; their authenticated report is the only way core-ci
  learns what happened.
- There is one feed: branch `feed` of SNodeC/Packages. No workflow takes a feed input.
- Central code (core-ci, Packages) contains no project-specific knowledge.
- One writer: at most one publication or restore attempt is unsettled at any time.

Y1 Roles.
 - Repositories (listed in Packages ci/registry.json, an allowlist) own ci/packages.json
   and everything under ci/: hooks, toolchain activation, packaging recipes.
 - The catalog Packages ci/targets.json owns target environments: images (digest),
   distribution repository setup (with sha256), host packages, OpenWrt SDKs (digest,
   pinned feed revisions), runners.
 - Owner amendment: OpenWrt SDKs are listed by digest only. Their feed revisions come
   from feeds.conf.default shipped in the digest-verified SDK. The catalog carries no commit SHA.
 - Packages owns the workflows build.yml, publish.yml and restore.yml.
 - core-ci owns admission, selection, revisions, retention, dispatch and recovery.

Y2 Admission.
 - Release = (repository, stable tag vMAJOR.MINOR.PATCH, peeled commit); ordering =
   numeric SemVer; a retag is a conflict and is not admitted.
 - Owner amendment: check/vMAJOR.MINOR.PATCH requests the provider's full
   declared matrix at the peeled check commit, using that package version.
   Track checks by an increasing run number per package and version. Retrying
   a failed job preserves its frozen inputs. A fixing push followed by an
   updated check tag starts a new check at the new commit. Rediscovery,
   redelivery and restart must not duplicate work. Preserve admitted stable
   tags and the source and results of previous runs, including an in-flight
   run of the same version. Record the check number and commit in history.
   Use ordinary publication and package revision allocation. For automatic
   downstream enrollment, a check publication has the same effect as clearing
   the provider's Trigger downstream rebuilds checkbox for this output. Keep
   stored checkbox choices and normal dependency selection intact.
 - Sources: tag webhooks, Reconcile, "Admit tag" (historical tags only this way). First
   discovery admits the highest stable tag.
 - Every admitted release yields one item per declared target. A tag outside the
   declaration's "releases" range → item unsupported.
 - Every admission, target change, retry and committed outcome gets eligibility
   N+1, where N is the last opened pass. A scheduler turn that finds such entries opens
   pass N+1 and commits it as the cutoff; it then considers everything with
   eligibility <= the newly opened pass. Mutations after the cutoff wait for the next
   turn.
 - One queue per repository (admission order, tie-break SemVer, then item id); fill
   order = oldest ready item across all queues.
 - Owner amendment (5 December 2026): On first admission pin the complete validated
   repository declaration on the release, including CI commit, tree, ranges and hooks.
   All selection, retries, dependency refresh and restart use the pin. A changed
   default-branch declaration applies to future admissions. Re-admission keeps the
   original pin. Schema 14 migration seeds releases from their repository's last
   stored declaration, preserving missing declarations and all existing identities.

Y3 Declaration, schema 2 (read at the default-branch tip = ci_commit):
   {"schema":2,"package","title","releases":range,
    "depends_on":[{"package","version":range}],
    "build":{"deb"?,"rpm"?,"openwrt"?,"openwrt_register"?},
    "build_dependencies":{"<family>"?:[…],"<family>@<distribution>-<release>"?:[…],
                          "<family>@<distribution>-<release>-<arch>"?:[…]},
    "targets":[catalog ids]}
 - Range ">=3.0,<4": comma = AND; >=, >, <=, <, ==; 3 → 3.0.0.
 - Missing family lists = empty. A target whose family has no hook (ipk/apk need
   build.openwrt and build.openwrt_register) → item unsupported "no <family> hook
   declared".

Y4 Items, outputs, reservations, selection.
 - Owner amendment: Store the graph in relational tables. Repositories, packages,
   targets, items, attempts, outputs, publications and restores each have a BIGINT
   AUTO_INCREMENT primary key and a unique key on their natural identity. References
   use integer foreign keys. Store names and versions once in the relational model.
   Each item row is unique on (package_id, version, target_id). Its state, condition,
   reason, current attempt, selected revision and identity are columns.
 - Owner amendment: The graph contains nodes only. The edges table contains only
   consumer_id and producer_id, with that pair as primary key and a reverse index.
   Enrollment reads the version ranges from the frozen declaration and links every
   producer item of the named package within range on the consumer's target.
   Dependencies and dependents are both vector<Node*>; there are no edge or
   requirement objects. A pass selects the outputs. Take-on persists that selection
   only in frozen_bindings. Inventory,
   passes and retention marks also use relational tables with keys and foreign keys.
   Commit related node, edge and node-state changes in one transaction. Use JSON
   only where a column representation would worsen the design. At Gate 1 report
   the tables, keys, indexes and the justification for each JSON column.
 - Item states: enrolled → processing → built → published, or failed. Conditions of
   enrolled items, with reason: waiting, blocked (range unsatisfiable, target missing,
   prerequisite failed, closure conflict, cycle, dependency lacks openwrt_register),
   unsupported.
 - Output = a published revision as recorded in MariaDB from a validated publisher
   report: package, repository, version, revision, target, identity, source commit,
   ci_commit, its frozen closure, and its inventory. Inventory = per split package:
   namespace path, native name, full native version, architecture, original sha256,
   served sha256, runtime dependencies (names of packages it requires).
 - Availability of an output = member of the current effective feed membership in
   MariaDB and not pending retirement.
 - Attempt kinds: build, publication, restore. Run state: dispatched → claimed →
   completed | superseded. Dispatched and claimed attempts occupy execution slots
   up to github_slots. An accepted final report completes its attempt and frees
   its slot in the same commit that applies the result. A successful publication
   or restore report also settles the writer. Reported writer failures retain
   the existing frozen-operation retry and backoff rules. Without a report,
   observed run completion frees the slot; a writer awaits its report under Y11.
   When a slot frees, pending writer work takes it before builds.
 - Selection per depends_on, same target: if a newer eligible version in range is in
   progress → waiting. Otherwise bind the highest available output in range (highest
   revision) whose complete frozen closure is available. For ipk/apk only outputs whose
   frozen declaration declares openwrt_register are bindable. Closure: one output
   identity per package; a mismatch due to a pending refresh → waiting, otherwise
   blocked.
 - A pick is committed (pick, frozen request, attempt, pending dispatch) in one
   transaction before the dispatch.

Y5 Identity, revisions, retry.
 - identity = hash(tagged commit, ci tree hash, target environment digest, workflow
   contract version, identities of the bound outputs). The product environment excludes
   the display label, runner and emulation. Packages selects placement for each run.
   Historical requests outside the migrated selection and its frozen closure retain the identities of the earlier formula.
 - Owner amendment: Each bound output contributes to the consumer identity hash as
   (producer identity, producer revision, sorted (namespace path, served sha256) pairs
   of its inventory). Fresh selection, retry and refresh use this same rule.
   Republication of an ever-published revision from its original artifact must keep
   its served sha256 unchanged; if it cannot, that is a new revision.
 - Owner amendment (Y5/Y8): For republication the plan carries the prior served
   sha256 per path. Compare all served bytes before pushing the item. On mismatch,
   report served-digest-changed for that item, omit it from the push and continue
   its siblings. This is nonterminal: core-ci allocates the next revision and
   consumers follow the Y5 binding rule.
 - Changed identity → next revision; a running attempt is never overwritten.
 - Retry = next attempt of the same revision with byte-identical frozen inputs; allowed
   only while the identity is unchanged, its complete frozen closure is available, and
   every frozen split path and served sha256 equals the current MariaDB inventory. A
   mismatch requires a fresh selection; changed bound bytes mean a new identity and so a
   new revision.
   Otherwise the item gets a new selection (and a new revision if the identity changes).
 - A revision that was ever published is never rebuilt; it may only be republished
   from its original artifact.
 - Revision high-water mark per package×version×target in MariaDB; at cutover seeded to
   max(revision in the old production database backup) + 1 per key. Never lowered by
   restart or restore.
 - For an explicit operator rebuild of an exactly targeted current built attempt whose accepted publication entry was terminally rejected under Y8, allocate one fresh revision and one immutable build request at first committed take-on, even if product identity is unchanged. An accepted intent alone consumes no revision. Cancellation before that take-on creates no replacement request. Preserve the original built attempt, request, rejection, ancestry, prior revisions and successful siblings. Recheck the retained evidence and current eligibility for a guarded repeat even when the item is now enrolled. Only eventual take-on advances the shared high-water mark once. Ordinary retries of the replacement follow the existing identity rule.
 - Owner amendment (Y5, automatic rebuilds per direct dependency).
   On the consumer's Depends on list show one Automatic rebuild checkbox per
   direct provider, including direct requirements pinned by admitted releases.
   Keep Used by read-only. On each provider repository page show one
   Trigger downstream rebuilds checkbox, enabled by default. Persist its
   setting across discovery and restarts. A provider pause preserves each
   consumer choice and shows Paused by provider beside that choice.
   The authenticated owner sets the desired value
   idempotently. Persist one disabled consumer-provider pair in MariaDB across
   versions and targets. Absence means enabled. Show committed state through
   the existing snapshot and stream.
   A publication may automatically re-enroll the newest published consumer
   version per target only if both the provider and the consumer allow
   automatic rebuilds for the direct dependency and that provider triggers a change
   in its binding vector. A disabled provider cannot trigger enrollment or
   receive Wave attribution. Keep admitted work, pinned requirements, explicit
   operations, selection and closure checks unchanged. An enabled trigger may
   also select newer compatible inputs from a disabled provider.
   Re-enabling either side runs the existing evaluation against current
   compatible outputs only for direct pairs that become enabled.
   Refresh once per affected target if its selected inputs changed. Otherwise
   do nothing. Attribute work caused by re-enabling to that operator action.
   Never accumulate skipped publications or reopen settled Waves.
 - Record each actual stored provider or direct consumer-provider setting change once in rebuild_setting_changes with id, provider_id, nullable consumer_id, enabled, changed_by, changed_at and nullable event_id. A null consumer identifies provider scope. Record a changed pair even while inhibited by its provider. Link a starting event only when the change causes work. Equal settings produce no audit row. Current settings alone govern scheduling. Historical gaps remain unknown.
 - Operation ids (requests, publications, restores) carry an epoch chosen when the
   database is created, so they never collide with runs of an earlier database.

Y6 Retention (decided by core-ci from MariaDB at plan freeze; executed by the publisher).
 - Keep set per target: the two highest version-revisions per package; everything
   published within the last 7 days; the complete frozen closures of every active or
   retry-eligible attempt and of every built item awaiting publication; the outputs
   being published; then the runtime fixed point of all of these over the inventories'
   runtime dependencies (every own package named in a dependency, including every
   alternative, is kept).
 - Everything else is marked pending retirement in the same transaction that freezes
   the plan. Picks and retries exclude pending outputs and outputs whose closure
   contains one. On a failed publication the marks are released; on success the
   outputs leave the effective membership.
 - Retention is evaluated on every scheduler turn, including idle turns. A non-empty
   retirement set is publication work on its own; an empty set creates no attempt.

Y7 build.yml (workflow_dispatch; inputs request_id, target, attempt, title; run-name from title; core-ci URLs only from the Actions variable
   CORECI_ORIGIN). The workflow selects its runner from the current catalog by target ID.
   The worker checks that ID against the signed claim and uses the catalog for QEMU.
   Build request IDs carry no routing meaning, including on Retry of an existing document.
 - Request document (immutable per attempt): package, repository, commit, ci_commit,
   version, revision, target (frozen product environment), closure (each bound output: package,
   repository, version, revision, identity, commit, ci_commit, inventory), contract.
 - Job: claim → catalog setup → declared build dependencies → download the exact
   closure inventory by namespace path from `feed`, verify each served sha256, install,
   and verify the installed native names, versions and architectures → check out
   source (submodules) and ci/ at ci_commit → hook (SOURCE_DIR, CI_DIR, OUTPUT_DIR,
   SDK_DIR, TARGET_JSON, PACKAGE_VERSION, PACKAGE_RELEASE, DEPENDENCIES_JSON; no
   secrets in the hook environment) → upload artifact (90 days) with sha256 manifest
   and inventory → report finished.
 - OpenWrt: closure recipes registered and built from their bound commit/ci_commit in
   the same SDK (staging only); only the requested item is uploaded.
 - No signing keys; never writes the feed.

Y8 publish.yml (one job; environment publish; sole holder of signing keys; run-name from title).
 - Plan document: stored once per publication id, byte-identical for every attempt.
   Contents: items (request, attempt, run, artifact id, artifact sha256, package,
   version, revision, target, identity, inventory), retirements (namespace paths).
   Attempt, claim, run and deadlines belong to the attempt envelope, not the plan.
 - Owner amendment: Identify each retired output in the frozen plan by item and
   revision together with its namespace paths. The publisher drops only that
   output's membership. Reclaim a path only when no remaining output and no
   retained by-hash generation references it.
 - Job: claim and verify the plan digest →
   REPLAY: if refs/rollback/feed/<publication> exists, read the result recorded in that
   commit and report it again (successful items as already published, same commit); no
   download, no push, no ref change →
   otherwise download and verify artifacts; per item decide immutability from the
   feed: same native identity with the same original sha256 → already published;
   different bytes → failed "immutable-conflict"; malformed → failed
   "artifact-invalid"; retrieval error → failed "artifact-unavailable" (transient) or
   "artifact-expired" (confirmed) → place, sign, rebuild every affected index
   (by-hash: previous 2 generations kept), apply retirements, record the result in the
   commit → one commit, one atomic push with lease against the head it read, creating
   refs/rollback/feed/<publication> and deleting the rollback ref that falls out of
   the 3 newest (pre-x and first-y are never deleted) → ONE final report.
 - Final report (also for zero items): publication, attempt, resulting commit, per
   item result (published | already published | failed + class + reason, inventory),
   retirement outcome. core-ci validates it against the plan (planned items only,
   inventories, common commit) and applies it in one transaction. Identical duplicates
   succeed; conflicting duplicates are rejected.
 - core-ci freezes only plans whose complete encoded success report fits the receiver
   limit (§6); an item whose report alone cannot fit is never planned and is failed
   with reason "report too large".
 - A confirmed failure before the push reports finished with its failure class and
   reason and no resulting commit. An uncertain push outcome follows same-plan replay.
 - No final report after observed completion + grace → next attempt of the same plan.
 - Item failures: artifact-unavailable → the next publication retries it (bounded
   backoff); artifact-expired → never-published revision: next build attempt of the
   same revision if Y5 retry rules allow, else a new selection; ever-published
   revision: next revision; immutable-conflict and artifact-invalid leave the item failed with reason and its siblings unaffected. They are terminal for automatic recovery. Permit only an explicit operator rebuild under Y5 after proving that a validated published batch rejected that exact current built attempt with one of those two classes and that the target remains supported and otherwise eligible for recovery. A cancellation before take-on preserves that evidence. The deliberate-repeat precondition applies even if the current state label has changed to enrolled. Never retry the accepted batch for an entry rejection.
 - Writer failure (push, signing, other): bounded backoff, then the publication is
   failed with reason and can be retried by publication operation string; waiting consumes no slot.
 - Retry by publication operation string first rechecks and atomically reacquires every retirement
   mark against the current keep set (Y6); if any planned retirement is now protected,
   the old plan is ineligible and the remaining work is planned afresh. Idle turns never
   recreate an unchanged, terminally failed retirement set; a retry or a changed set
   makes it eligible again.
 - Retry a failed publication by its operation string. An occupied writer awaiting a report remains a writer even after slot release. Revalidate predecessor, reserved rotation and every retirement. Return the committed old-plan disposition as plan_disposition, either retry or ineligible. Maintain failed-entry inhibition while the valid retry is pending. If its sole authorizing intent is canceled before take-on, restore failed, retain the original failure and entry inhibition, clear the pending intent and release its own marks and rotation reservation. Preserve independent causes, failed-retirement suppression and frozen evidence. Distinguish plan obsolescence, withdrawal of a definitely unsent reservation and observation of an already handed-off writer. Apply the deliberate-repeat precondition to this operation.
 - Legacy content of the pre-Y feed is handled only by the publisher: legacy RPM and
   OpenWrt payloads stay byte-identical and are included in their rebuilt indices;
   the legacy APT tree (apt/dists, apt/pool) stays frozen for old clients and is not
   indexed with the new layout. Legacy entries are never reported as outputs and can
   never establish "already published". The publisher removes legacy content in the
   first invocation that executes a fresh plan (not a replay) at or after 30 days after
   the commit time of refs/rollback/feed/first-y (created by the first Y publication),
   reclaiming only paths no kept entry or by-hash generation needs. Replay never
   mutates anything.
 - Owner amendment: X-published .deb payloads stay byte-identical and listed in their
   distribution indices during the 30-day legacy window. They are never eligible for
   Y output membership or "already published". On the first fresh plan due for
   cleanup, the publisher removes their index entries and reclaims payloads once
   no kept entry or retained by-hash generation needs them.

Y9 restore.yml (environment publish; run-name from title).
 - Owner action "restore to <rollback point>" (a point known to MariaDB: one of the 3
   newest publications or pre-x). core-ci persists the restore intent, pauses new
   picks, waits until the current writer is settled and no build is processing, then
   dispatches restore.yml with an immutable restore document (target point and its
   commit). Pause never blocks settling the previous writer or executing the restore.
 - Owner amendment (Y8/Y9): An admitted restore pins its target rollback ref in
   the keep set, like pre-x and first-y, until the restore settles. At plan freeze
   the writer reserves the single rollback ref it will rotate, if any, excluding
   all pinned refs. Its immutable plan names that ref and expected commit. The
   publisher rotates only that ref in its leased atomic push. Restore admission
   to the reserved point returns 409 with reason "rotation in progress" until
   the writer settles. If it settles without removing the ref, the reservation
   is released and the point is admissible again. All other retained points
   remain admissible and are pinned immediately. Retrying a failed plan rechecks
   and reacquires its rotation reservation. Recovery uses the frozen plan and
   the stored restore intent.
 - Publication detail exposes retry decisions and the associated rollback point’s current restore decision, including rotation conflict and the reserving publication when applicable. Retain row-based evidence for pre-x. Compare complete effective and retained memberships at a common boundary. An incomplete comparison is unknown. A read reserves nothing. Restore admission by point name rechecks all constraints.
 - Job: claim and verify → if the feed head already equals the target commit, report
   success (idempotent) → otherwise move `feed` to the target commit with lease → one
   final report (target, resulting commit).
 - core-ci stores the effective output membership of every retained rollback point
   (pre-x: no Y outputs). On a validated success it applies in one transaction: the
   effective membership becomes the point's membership (outputs published later leave
   it, outputs retired later return); a current item whose exact revision and identity
   are present at the target becomes published and loses any pending republication;
   only revisions absent at the target take the missing-output rule (→ built with the
   original artifact available, republished, or next revision if the artifact expired);
   newer item attempts, publication history, ever-published facts and revision maxima
   are kept; core-ci stays paused. Only the owner resumes. Restore works in both
   directions between retained points.

Y10 Callbacks and claims (owner amendment, HMAC with CORECI_CALLBACK_SECRET).
 - Every build, publication and restore job claims once and sends one final report.
   Delivery retries are idempotent. A rejected claim ends the job without work.
 - POST /api/v1/{requests|publications|restores}/{id}/claim (run_id, run_attempt,
   attempt): 200 signed {"id","attempt","run_id","run_attempt","granted":true,
   "document","document_sha256"} for the owner; 409 for another run, a stale attempt
   or run_attempt > 1. The document is the exact frozen UTF-8 text in a JSON string.
   Verify the signature (<= 5 min), matching owner and SHA-256 over the decoded
   document bytes before parsing or acting. This grant is the sole document delivery.
 - POST …/report accepts only finished. Identical final reports succeed, conflicting
   reports are rejected and terminal states are monotonic. Storage unavailability
   returns 503 and the job retries with backoff. Item history uses claimed_at.
   An uncertain writer push follows the existing recovery and replay rules.

Owner amendment to the operator dashboard. On connect, send one committed
overview snapshot and load repository details on demand. After commit, project
the changed rows (nodes, attempts, publications, restores, slots and writer)
into patches. Merge patches within 250 ms and send event: patch to each stream.
Number events per stream. On a gap the browser requests a fresh snapshot.
Apply patches locally and render the affected parts. Group builds by catalog
distribution, release and architecture. Use distribution_labels for display,
falling back to the catalog ID. Show producer impact on the build page. Keep historical detail scoped and on demand.
Send daemon release and start time in the snapshot; elapsed time advances locally.
Overview, filtered views and repository pages scroll their activity inside the
viewport, keeping the header and service footer visible. Reserve the scrollbar
gutter so switching between long and short lists does not shift the layout.
Use Waiting → Queued → Building → To publish → Published, followed by Failed. Waiting
means a dependency is unpublished. Queued builds can start when a slot is free.
Building covers a reserved build until its accepted final report. In the same
MariaDB transaction, commit the result, validated artifacts or failure, terminal
attempt, item state and slot release. An identical report is idempotent. Ignore
later run completion and cancellation for a settled build. Without a report,
observed completion without a final report settles the build Failed and releases
its slot in the same commit, with reason “run ended without final report”. A late
report receives 409 and leaves that attempt unchanged.
Publication and restore release execution reservations with their accepted final
reports; successful reports settle their writer fences in that commit.
Without a report, writer recovery follows Y11. To publish means the checked
build awaits publication. Published means available in the feed.
The desktop-first dashboard uses compact tables, 13px text, tabular numbers and thin rules.
Every page has its own URL. The core-ci logo links home. The overview status line links
to the lifecycle lists and dispatch history. Show Needs attention only for open failures,
with direct build links. List every repository alphabetically, one row per latest release,
with linked repository and release, published/total progress and linked counts by state.
Alongside it show occupied/total slots, running builds, current and next publication.
The repository page links its releases. The release page groups targets by distribution
with a build link for each architecture. Filtered lists support state and release.
The Publication page shows the current frozen plan and the next eligible builds.
The overview and lists use short labels and counts. Keep narrow windows usable.
Use Building #257de0, To publish #e89a00, Failed #d9363e with text, Published
#2f8f5b, Queued #8996a0 and a hollow Waiting ring #b3bec4.

The build page explains the current state, next event and known timing. Waiting
identifies the first unpublished dependency selected by the scheduler. Queued shows
scheduler position and the earliest future slot estimated from elapsed time and
last successful durations. Show “next slot any moment” if every known finish is
overdue and all running builds have history. Building shows runner wait before claim,
then elapsed time and the last successful duration when known. Distinguish the
running publication's plan from the next publication. Include failure or blocking
reason, dependencies, build record and server-declared Retry and Acknowledge actions.
The attempt table shows number, dispatch, claim and finish times, outcome and GitHub run.
The GitHub run supplies runner details.

Record each actual global pause or resume once in append-only dispatch_changes with id, changed_at, changed_by, paused and nullable restore_id referencing restores.id. The newest row determines dispatch state. A restore-triggered pause records “restore” in changed_by and links the initiating restore in the same commit. A direct operator change records the operator and no restore link. Admission during an existing pause makes no new transition and preserves the earlier provenance. Preserve all historical values and unknown links. For a known restore expose its restore_id on the corresponding wave directory entry using the existing document relationship. Resolve the linked initiating operator by matching restore_id to that entry and reading started_by. A missing or ambiguous match or missing actor stays unknown. Never infer a historical link from time, point or marker alone. Seed one row only when schema 18 control is paused, preserving available
provenance and displaying “unavailable” for missing values. An enabled system starts with
empty history. Remove the old pause fields in both cases. Reject
schemas 13–17 before any write with “upgrade through core-ci v2.0.6 first”.
While paused, show “Dispatch paused since <time> by <operator>”. Link the full history
from the status line. Mark disconnected data stale and show “Reconnecting…” until a
fresh event. Serve the styles from the dashboard CSS file. Preserve session
revalidation, expiry and idle keep-alives. At Gate 1 compare one-tab CPU under
load, SSE bytes per minute and the ten hottest functions in GitHubSim.

Y11 Recovery (MariaDB plus the GitHub Actions API for runs; never the feed).
 - Owner amendment: Load items and edges into the vector, reconcile non-terminal
   nodes against the Actions API (never the feed), commit corrections, run one pass.
   At Gate 1 exercise restart with builds and a publication in flight.
 - Accepted final reports are authoritative for attempt completion. Successful
   publication and restore reports prove that their leased feed mutation has
   finished; apply their result and release the writer in the same commit.
 - Owner amendment (5 December 2026): Poll a known run without an accepted final
   report by ID (default 5 min), including publications and restores. A signed
   claim supplies the run ID after a lost response. Observations never replace
   a final report's feed result. The repository discovery interval is independent.
   At the configurable queue deadline fence a still-unclaimed reserved attempt
   in MariaDB and replace its reservation in the same commit, even if dispatch
   is in flight. A fence wins against later claims (409, no document). If the
   claim commits first, its owner keeps the attempt. Duplicate deliveries,
   delayed responses and restart cannot reopen or reassign a fenced attempt.
   Apply this to builds, publications and restores. Recovery never searches titles.
   Request cancellation once for a fenced known run. The committed fence decides ownership.
   Set the default from measured claimed_at minus dispatched_at, at least twice p99
   overall and for each runner architecture, with a 30-minute minimum.
 - Claimed runs without an accepted final report retain the execution deadline
   (claim + 6 h), cancellation and observation until completion. Observed build completion without an accepted
   final report settles Failed immediately. Publication and restore retain their
   15-minute callback grace and retry timing on the frozen writer document.
 - A definitive 4xx with no prior uncertain dispatch receives bounded retries,
   then fails. A 5xx or transport failure retries the same attempt with backoff
   until the queue deadline. A later 4xx cannot remove earlier uncertainty.
 - Owner amendment: core-ci supplies one display-only title input to build.yml,
   publish.yml and restore.yml. The workflow renders it with inputs.title.
   Identify workflow, up to three releases and attempt. Build titles include their single platform.
   Display the publications.id serial for publications and their restore points. Count omitted publication scope as "+k releases (m builds)".
   Restore names the feed and rollback point. All identity, validation, publishing
   and recovery use the machine fields. The simulator only renders the title.
 - Pause stops new builds and publications; observation, settling the current writer
   and an owner restore continue.

Y12 Versions and feed layout.
 - deb <version>-<revision>~<codename>; rpm <version>-<revision>.<disttag>;
   ipk/apk <version>-r<revision>.
 - apt/<distribution>/dists/<codename>/… with its own pool; rpm/<distribution>/
   <release>/<arch>/; openwrt/<release>/<arch>/; keys/. Release fields: Origin
   SNodeC/Packages, Label SNode.C, Acquire-By-Hash, SHA256 only, InRelease +
   Release.gpg. The ledger publications.json is written by the publisher for humans
   and for its own immutability and replay checks.

Y14 (owner amendment): a single vector scan after committed changes.
 - All nodes are owned by one vector in any order (std::vector<std::unique_ptr<Node>>
   or dense indices — never pointers into a reallocating vector); new nodes are
   appended. Each node holds its dependencies and dependents. Entry-point lookups
   (callbacks, reports, admissions) use std::unordered_map<item id, Node*>.
 - Owner amendment: Retain cyclic declarations. On graph changes (admission,
   declaration or target change, and restart load), run Tarjan's O(V+E)
   strongly connected component algorithm over the stored edges. Store and
   report every member of a component with more than one node, and each node
   with a self-edge, as blocked with reason "cycle". The local rule blocks their
   dependents. Recompute on a later change and release nodes whose cycle broke.
   Component detection does not reorder the vector.
 - Owner amendment: Model relational facts as typed C++ objects with integer
   identities, typed states and indexed relations. Each transition records its
   inserts, updates and deletions. MariaDB commits exactly those changes before
   they are applied to the objects. Transition preparation, persistence and
   application do not copy the state or compare full JSON trees. JSON is used
   for the structured declarations, target environments, native dependency and
   provides lists, and wire formats. Schema.sql is the single
   source for build-generated plain row structs and column bindings. The graph,
   model and relations are handwritten. Reject unsupported DDL. Keep generated
   files in the build tree. Count the generator and DDL toward the ceiling and
   report generated lines separately.
 - Owner amendment: Store attempt outcome, reason, timings, artifact splits,
   publication membership and retirements as typed relational facts. A frozen
   publication records its predecessor and its reserved rollback point. The named
   scheduler control row owns the database epoch. Dispatch state comes from the newest dispatch_changes row.
   Parse authenticated reports at the API boundary. Retain the final report's
   digest for duplicate detection. Recovery and decisions use the relational
   facts. The frozen document is the wire contract for claims and byte-identical
   retries. Build the publication plan from typed relations, account for the
   encoded size of each added row and serialize the document once at freeze.
 - Owner amendment: Mirror database unique keys for catalog names, releases and
   enrollments. Connect each newly enrolled consumer to matching producers on
   its target, and each new producer to existing consumers whose range admits it.
   Resolve dependencies using each consumer release’s pinned declaration. Store both
   directions as node pointers. Compare JSON columns by value in change sets.
   An unchanged declaration reload produces an empty change set. At Gate 1
   measure two idle minutes and verify that an unchanged reconcile commits nothing.
   Use fresh simulator databases and preserve earlier qualification runs.
 - Owner amendment: Settling visits only the in-memory open attempts corresponding
   to the run_state index. Maintain the occupied slot count. The pass scans nodes
   and uses indexed relations for selection; per-turn work never scans history.
 - Capture first finality in the same transaction using the existing running predicate on staged state. Include previously open waves that can lose their last contribution and newly created waves, including those immediately final. Cover changed and removed shared causes, pending work, reservation and writer state, restores and final-pass scanning. Restrict evaluation to relevant open and newly created work. No full-history scan per scheduling turn or additional update after commit is permitted. Treat the later of build completion plus batch delay and applicable retry time as an evaluation threshold subject to the existing scheduling gates.
 - Owner amendment: Parse declarations at admission or load into typed package
   requirements and ranges, target and hook flags, and openwrt_register. The
   scheduling scan reads typed fields only. Store item disposition, publication
   status and restore status as ENUM and use the generated enums in the daemon.
   Each node points to its newest available output and to the bound outputs of
   its frozen request. Maintain those pointers when applying committed changes.
   Test Y5 refresh by pointer comparison. Select bindings only for enrolled
   candidates, using reusable planning buffers. Measure a quiescent pass at 173
   and 30,000 items. The target at 30,000 is at most 1 ms and zero allocations.
 - Scheduling is one mechanism: after every committed state change (publication,
   failure, take-on, admission, declaration or target change, retry, restart
   reconciliation) one pass scans the vector, at most one at a time, coalesced.
   A pass that changed any state is followed by one more pass. Otherwise the
   scheduler sleeps until the next committed event or Y11 deadline.
 - Local rule per non-terminal node: all dependencies published and compatible
   (Y4/Y5) → take on (the queue alone selects under Y2/Y4, reserves the slot and
   commits reservation, frozen request, attempt and pending dispatch); any
   dependency active or waiting → waiting; any dependency blocked or failed →
   blocked with reason; any dependency idle → skip. Unsupported nodes are skipped
   until a relevant declaration or target change.
 - No traversers, continuations, claims, upward walks or publication handler.
   Waiting is derived each pass and not stored; published, active, blocked,
   failed and unsupported are stored in items.
 - Transient failure follows Y8 retry rules; before dispatching, inputs and Y2
   cutoff are rechecked.
 - Owner amendment: The local rule uses available outputs (current effective
   membership, excluding pending retirements). Historical published state alone
   cannot satisfy a dependency, including after a restore.
 - Every pass accounts for free slots, allocated IDs, its writer reservation and
   retirements in its local planning context. Its ChangeSet cannot exceed the
   slot limit, double-reserve a writer or pick an output it has marked to retire.
 - Failure applying a committed ChangeSet invalidates the entire in-memory model.
   Discard it and rebuild through the MariaDB and Actions API restart path before
   handling further work.
 - A pass on an unchanged, quiescent model produces an empty ChangeSet. Pass
   opening, cutoffs, retries and condition updates cannot retrigger themselves.
   Every scenario drains to this fixed point; idle periods run zero passes.
 - Fence each writer until its successful final report commits, applying its
   result and releasing its execution reservation together. A reported failure
   follows the existing retry rules; an unreported or uncertain writer follows
   Y11 recovery. Publishers and restores finish every remote feed mutation before
   reporting. Freeze the expected ledger predecessor from committed publications
   and restores. Before preparing a fresh publication, the publisher checks the
   publication identity in the current ledger against that predecessor (none on
   the pre-Y tree). Its commit has the observed feed head as its parent. Push
   feed without force and verify the advertised old head; update rollback refs
   atomically with it. An already committed publication follows the Y8 replay rule.
 - Restart: load items and edges into the vector, reconcile non-terminal nodes
   against the Actions API (never the feed), commit corrections, run one pass.

---

Owner amendment: Debian upgrades restart an active coreci.service after package
configuration, respecting system service policy. Fresh installs and upgrades
of stopped instances leave service activation to the operator. Existing Y
databases gain per-attempt acknowledgements in place and preserve their epoch.
Owner amendment: core-ci owns database initialization and schema migrations on
every distribution. At startup it applies the required migration using its
configured database account. If MariaDB denies a required table operation,
core-ci reports the denied privilege and table and retries. Granting the
permission allows the running daemon to complete recovery.
Fresh creation and every supported upgrade converge on the final unreleased schema 30 through the existing 29 to 30 boundary. Preserve prior supported upgrade behavior and data, including epochs, revision floors, acknowledgments, foreign keys and historical unknowns. Keep earlier stages restartable. Verify the complete target before advancing the control version. Do not introduce a migration for a discarded development draft. If a durable intermediate schema is identified, obtain an owner decision before changing that path.

## 8. Acceptance and rollout

Exercise the following through public interfaces and add focused tests for the
transactional and traversal invariants.

1. Admit stable and historical tags, reject retags, change declarations, add a
   missing prerequisite and admit during an open pass. Verify the cutoff,
   repository queue order, range and hook conditions, cycles and shared closures.
2. Verify that the last of two dependency publications triggers the shared
   dependent exactly once, and that an unchanged pass sleeps until a committed
   event or a Y11 deadline.
   Restart with builds and a publication in flight. Exercise all three in GitHubSim
   at Gate 1. After every scenario step in tests, independently scan the full
   graph to verify no buildable node is missed and derived waiting matches the graph.
3. Compare frozen requests across retries. Change a producer revision or served
   split digest and check consumer identity and refresh. Check monotonic
   per-key allocation through restart, rollback and artifact expiry.
4. Freeze retention with active, retryable and built closures, recent and
   highest revisions and alternative runtime dependencies. Exercise retirement
   alone, exclusion during selection, release on failure and retry revalidation.
5. Exercise signed claims and all three immutable documents, competing owners,
   stale attempts, invalid HMAC, final-only reports and exact document bytes, duplicate and conflicting
   reports, malformed inventory, report size boundaries and storage loss.
   Verify the committed effects of each complete final report.
6. Build native and OpenWrt packages against exact dependencies. Verify catalog
   SDK digests and equivalent shipped feed resolutions, artifact provenance,
   byte immutability, signing, native versions, indices and by-hash retention.
   Exercise mixed per-item failures, uncertain push and same-plan replay,
   rollback ref rotation and legacy retention and removal.
7. Restore backwards and forwards with active builds, an unsettled writer,
   available and expired artifacts. Check exact point membership, preserved
   publication history and revision maxima, idempotent restore and owner resume.
8. Recover ambiguous dispatches, inconclusive and exhaustive run searches,
   terminal unclaimed matches, queue and execution cancellation, callback
   grace and prior-epoch runs. Exercise MariaDB reconnect and uncertain commits.
9. Verify immediate SSE data, coalescing, idle keep-alives, expiry, 60-second
   revalidation and SPA transitions against changing queues, writer and restore.
   Preserve TLS, App authentication, OAuth/MFA, public status and badge coverage.

Owner amendment: GitHub Actions runs the standalone core check on core-ci
pull requests and pushes to main. The integration and browser tests remain
available locally.

Run the full suites twice and ASan/UBSan before pushing. Run actionlint on the
workflows and require all three PRs' CI checks to pass. Use the daemon source
count in tests/slim_source.py plus DDL. Owner amendment: the combined daemon, dashboard, generator and DDL ceiling is 11,614 (including the integrated guide and learning laboratories)
for the production sources and assets (raised on 9 December 2026 for the dashboard page
template, then for the complete event stream, state-bound acknowledgements, root-cause
grouping and the logo, and on 10 December 2026 for local time, the scroll-zoom track,
bulk acknowledgement, waves, catalog provenance and closing the event stream while a
page is hidden, and for loading the Timeline from the row store and a reliable stream
reconnect, and on 19 December 2026 for provider control and repository summaries;
any further growth needs a new owner decision). The index audit is recorded in PR #105.
Count the row generator in the ceiling and report generated bindings separately.
The re-tightening target is 5,000. Packages tools Python has a ceiling of 1,000.
Owner amendment: Check both ceilings at Gate 1. Report production and tests
separately. Exceeding either ceiling at Gate 1 prevents acceptance.
For the approved wave naming and dashboard API work together, net nonblank growth across the same selected production files including DDL and reader code shall not exceed 612 lines over the 10,711-line baseline at 8c84bf7. The physical limit and the nonblank limit both apply. Charge changes already landed against the same allowance. Report production, generated output, tests and documentation separately. Further growth requires a new owner decision.

**Gate 1.** Submit one linked feature PR per repository. Start detached
GitHubSim default and global-10 scenarios on the Y branches on dashboard ports
9444 and 9454. Report URLs, run directories and stop command, commits, checks,
line counts, interface and schema changes, observed Y14 behavior and open
questions. Stop for owner review. The review keyword is `review`.

**Cutover (owner amendment).** Preserve the verified production backup of
coreci_x_staging. Integration selects the highest stable vMAJOR.MINOR.PATCH
tag of each dependency. For release builds and deployment, each package's
canonical checkout must be clean and on its merged default branch. The local
HEAD, the remote default-branch head and the commit of the latest stable
release tag must match. Bootstrap snode.c, snodec-idp, mqttsuite and core-ci
on Debian trixie amd64 in dependency order using those exact tags. Verify the artifact versions and dependencies and
recheck the tags and heads before installation. Simulate the complete APT
transaction on vchrist with zero removals. Stop for owner approval before
installation. Rollback uses core-ci 1.1.4-2~trixie with coreci_x_staging and
the prior feed packages for snodec 2.1.2, snodec-idp 2.0.6 and mqttsuite 1.0.3.

Quiesce X before cutover. Create a fresh Y database with its own epoch. Seed
revision high-water marks from the verified backup only and verify pre-x. Merge the three PRs, tag core-ci
and start Y paused. Stop at first-y before authorizing one publication to
create first-y. Report its result and stop before unpause.

**Unpause.** On `unpause`, release the scheduler for normal operation and
report the first passes.
