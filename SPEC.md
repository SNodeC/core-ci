# core-ci — state and publication specification

Section 7 defines Contract Y and is authoritative. Sections that still describe
Contract X v2 are superseded where they conflict with it.

## 0. Goal

core-ci is a single-threaded C++20 daemon. It admits repository releases, resolves
their declared dependencies, allocates revisions, and dispatches builds and
publications through GitHub Actions. The daemon reconciles workflow runs and feed
receipts. The Packages workflows build, package, sign, and update feeds.

## 1. Constraints

Committed state is authoritative. A scheduler decision and every fact it creates
are committed together before they are used for dispatch or acknowledged. Display
history is append-only. Scheduling and recovery read the current committed state.

SNode.C owns networking, TLS, timers, and asynchronous MariaDB access. The
scheduler and persistence interfaces build without SNode.C. Build C++20 with
-Wall -Wextra -Wpedantic -Werror. Observe Actions runs asynchronously as specified
in X10. Apply the concurrency rules in X4 and X11. Scheduling starts with the
Contract X schema on a fresh database and the revision floor from the rollout.

## 2. Ownership and workspace

Repositories own project-specific declarations, hooks, recipes, and package
metadata. The target catalog owns target environments. The Packages workflows
execute frozen requests and plans. core-ci owns scheduling decisions, frozen
inputs, claims, deadlines, and recovery. The state store owns transaction
boundaries. GitHub App, HMAC, IDP, MariaDB, and SNode.C adapters retain their
transport responsibilities.

Canonical source: /home/voc/projects/snodec/core-ci.
Persistent agent build: /home/voc/projects/snodec/build/codex/core-ci/contract-x-v2.
Manual build: /home/voc/projects/snodec/build/qtcreator/core-ci/<configuration>.
Temporary builds: /tmp/codex/build/core-ci/contract-x-v2.
Temporary artifacts: /tmp/codex/artifacts/core-ci/contract-x-v2.
Use the existing canonical checkout and explicit formatting and analysis targets.
Preserve AGENTS.md, chore/owner-pending-core-ci, and local credentials.

## 3. Declarations and admission

Read the schema-1 registry and its target catalog from the same resolved
default-branch commit. Resolve canonical repository spelling and default branch
with GitHub. Read the schema-2 declaration at that repository's default-branch
tip and resolve its ci/ tree hash from the same commit. Validate uniqueness of
repository, package, and target identities, supported families, required fields
and types, relative paths, and references. Reject duplicate JSON keys, files over
1 MiB, and failed HTTP reads. Failed loads preserve committed inputs.

Process registry and target changes and registered source tag or default-branch
pushes. Re-read source declarations on changed ci/ tree hashes. Reconcile at
startup, at the configured interval, and on request. Paginate tag listings and
compare stable versions numerically. Accept stable tag names vMAJOR.MINOR.PATCH
without leading zeroes. Initial discovery, subsequent admission, explicit
historical admission, and retag conflicts follow X2. Missing targets, version
ranges, cycles, and closure conflicts determine item conditions under X3 and X4.

## 4. Scheduler and durable state

### 4.1 Stored facts

Persist the pass, releases and admission order, desired and frozen item
identities, condition and reason, revision high-water marks, and pause. Each
attempt retains its immutable request or publication plan, ownership tuple,
run state and conclusion, report and timing facts, and absolute deadlines.
Persist artifact provenance, inventory and expiry, publication receipts and
acknowledgements, pending retirements, and snapshot references required for
retention and rollback. The daemon schema defines the exact stored representation.

### 4.2 Picks, runs, and publication

Open each pass with a committed cutoff. Apply X2 and X4 to fill all free
reservations in readiness and admission order, giving the next free reservation
to eligible publication work when no publication is unreconciled. Resolve
transitive bindings and freeze the request and its current feed snapshot.
Commit the pick, attempt, and pending dispatch in one transaction.

Observe completion through GitHub, independently of callbacks. Release the
reservation at observed completion and finalize a build when a valid finished
report and observed completion are both committed. When its report is missing,
apply the callback grace deadline and record the conclusion as specified in X7.
Hold further publications until the previous one is reconciled. Freeze the
publication plan after the persisted batching deadline. Receipts at the feed
head supply missing publication outcomes and remain until acknowledged by a
later plan.

A changed desired identity enrolls a new revision under X5. Retry preserves the
frozen inputs and revision and advances the attempt. On confirmed artifact
expiry with unchanged desired identity, automatically rebuild the same revision
using those inputs. Protect the frozen snapshot while its attempt is active or
its item is built or retry-eligible. Enforce the expected-head, rollback-point,
and pre-x protections of X6 when freezing snapshot deletions.

### 4.3 Recovery and pause

After restart, drive pending dispatches, locate ambiguous runs by run-name, and
resume deadline processing and reconciliation. Establish the outcome of a known
run before replacing it. Observe every incomplete run at the poll interval and
at deadlines. Queue, execution, and callback grace deadlines are separate from
publication batching. The scheduler continues recovery and observation while
paused and stops initiating new builds and publications.

## 5. Transactional persistence

Use SNode.C's asynchronous MariaDBClient. After every connection set utf8mb4
and autocommit. Use a database-scoped GET_LOCK for the single writer. Encode
SQL strings as _utf8mb4 hex literals, write integers in decimal and absent
values as NULL, and validate decoded database fields. The daemon creates and
validates the Contract X schema and fails closed on an unexpected schema or
corrupt state. The rollout provides the next allowable revision per
package, version, and target from the old database and feed ledger.

Compute candidate state from the committed state and write the transition in
one InnoDB transaction. Expose its result and dispatch pending actions after
commit. Duplicate inputs that leave state unchanged require no write. On
unavailable storage or an uncertain commit, return 503 for affected requests
and reload before deciding or dispatching again. Use bounded asynchronous
reconnect backoff. Stop starting work on framework shutdown.

## 6. External interfaces

### 6.1 Inbound routes

| Method and path | Authentication | Purpose |
|---|---|---|
| POST /api/v1/github/webhook | GitHub raw-body HMAC-SHA256 | Ping, registered source tag and default-branch pushes, registry default-branch pushes. |
| GET /api/v1/requests/{id}/attempts/{attempt} | Public | Immutable X7 request for the specified attempt. |
| GET /api/v1/publications/{id}/attempts/{attempt} | Public | Immutable X8 plan for the specified attempt. |
| POST /api/v1/requests/{id}/claim, /api/v1/publications/{id}/claim | Callback HMAC | X9 claim. A successful response signs the owner identity and the document digest. |
| POST /api/v1/requests/{id}/report, /api/v1/publications/{id}/report | Callback HMAC | X9 reports from the claim owner. |
| GET /api/v1/status.json | Public | Committed scheduler and item status. |
| GET /api/v1/badge/{package}/{target}.svg | Public | Badge from committed package and target status. |
| GET /, /style.css, /app.js, /events | IDP and subject allowlist | Dashboard assets and SSE. |
| POST /api/retry, /api/admit-tag, /api/reconcile, /api/dispatch-paused | IDP and subject allowlist | Dashboard actions. |
| GET /auth/callback | IDP authorization-code validation | Complete login. |

Use SNode.C express routing, HTTP, TLS, and timers. Answer 405 for an unsupported
method on a known route and 404 for an unknown route or request. Use no-store for
dynamic public responses. Status, requests, and plans return 503 during
recovery. The optional plain HTTP listener redirects with 308 to the configured
HTTPS origin. Preserve parser limits of 25 MiB for webhook bodies, 1 MiB for
POSTs to the signed build and publication report routes, and 64 KiB for all
other bodies. Preserve limits of 64 KiB and 100 fields for headers and 8 KiB
for the start line.

### 6.2 GitHub API

Preserve GitHub App JWT (RS256) authentication and the in-memory installation
token cache. Coalesce token mints and refresh and retry once after a repository
request returns 401. Verify outbound TLS host names and CA chains. Preserve
request timeouts and same-origin, loop-free pagination.

Use the repository, commit, contents, and tags APIs for declaration and release
discovery. Dispatch build.yml on main with request_id, attempt, and feed_branch.
Dispatch publish.yml on main with publication_id, attempt, feed_branch, and
the X8 fault input. Request return_run_details for each and record the
returned run id. Use Actions run listing to locate ambiguous
dispatches by exact run-name, run details to observe known runs, and cancellation
where X10 requires it. Read the configured feed head and its ledger for
publication reconciliation.

### 6.3 Configuration and service

The application reads SNode.C settings in the coreci section. WebApp settings
belong to the coreci and optional coreci-redirect instances, including host,
port, certificate and key, and parser limits. The service runs
/usr/bin/core-ci with --config-file /etc/coreci/coreci.conf and the enabled
WebApp instance sections. Application settings do not come from environment
variables.

Preserve registry, target-catalog, workflow-repository, feed-branch, GitHub App,
API and CA options, the HTTPS base URL, HMAC files, IDP endpoint and subject
allowlist, database connection options, and reconcile-interval. Read secret
values from operator-owned files and log option names on configuration errors.
Validate before scheduling. Use the scope and defaults of X4, X8, and X10:
github_slots defaults to 20, publication batching to 2 minutes, polling to
5 minutes, queue deadline to 2 hours, execution deadline to 6 hours, and callback
grace to 15 minutes. Reject qualification_fault unless the feed branch is
feed-staging. Token consumption is part of the committed publication plan.
Persist the dashboard Pause action and start qualification with Pause enabled.

The Packages workflows derive core-ci URLs from the repository Actions variable
CORECI_ORIGIN and fail closed if it is unset. Set it during staging installation
as specified in IMPLEMENTATION-X.md §5b.

### 6.4 Callback admission

Preserve application/x-www-form-urlencoded callbacks and the X-CoreCI-Timestamp
and X-CoreCI-Signature-256 headers. The signature is
sha256=HMAC(secret,timestamp+"."+rawBody). Authenticate before parsing, reject
invalid authentication or timestamp skew over 300 seconds with 401, and reject
invalid input with 400. Commit accepted changes before answering 200. Sign each
successful claim response under X9, including the digest of the exact bytes
served for its attempt. Workflows verify the signature, timestamp, owner fields,
and document digest before doing work. The publisher re-fetches the plan and
verifies its digest before pushing. Apply the idempotent claim and 409 rules in
X9, accept a finished report before started, and enforce monotonic terminal
outcomes.

### 6.5 Dashboard and public status

Use the existing OAuth authorization-code flow with PKCE S256, state and nonce,
MFA ACR urn:snodec:acr:mfa, RS256 key verification, token introspection, and a
subject allowlist. Preserve the HttpOnly, Secure, SameSite=Lax session cookie.
Re-introspect streams at least every 60 seconds. Send committed snapshots via
SSE, coalescing updates to once a second with 30-second keep-alives and a limit
of 64 streams.

Show the pass, queued/running/publication reservations, repository queues with
item states and reasoned conditions, and the package-by-target matrix. Show
version and revision, attempt, bindings, feed_commit, run links, and measured
queue, setup, staging, build, upload, and publication timings. Leave unknown
timings absent. Provide Retry for identical inputs only, Admit tag, Reconcile,
and Pause. Public JSON and badges derive from the same committed state.

---

## 7. Contract Y — scheduling, execution, publication (authoritative)

Contract Y replaces Contract X v2 completely. Where §0–§6 or §8 still describe feed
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
 - Packages owns the workflows build.yml, publish.yml, restore.yml and smoke.yml.
 - core-ci owns admission, selection, revisions, retention, dispatch and recovery.

Y2 Admission.
 - Release = (repository, stable tag vMAJOR.MINOR.PATCH, peeled commit); ordering =
   numeric SemVer; a retag is a conflict and is not admitted.
 - Sources: tag webhooks, Reconcile, "Admit tag" (historical tags only this way). First
   discovery admits the highest stable tag.
 - Every admitted release yields one item per declared target. A tag outside the
   declaration's "releases" range → item unsupported.
 - Every admission, declaration change, retry and committed outcome gets eligibility
   N+1, where N is the last opened pass. A scheduler turn that finds such entries opens
   pass N+1 and commits it as the cutoff; it then considers everything with
   eligibility <= the newly opened pass. Mutations after the cutoff wait for the next
   turn.
 - One queue per repository (admission order, tie-break SemVer, then item id); fill
   order = oldest ready item across all queues.
 - A default-branch push with a changed ci/ tree hash re-reads the declaration.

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
   completed | superseded. Execution slots = attempts whose run is not observed
   completed or superseded <= github_slots. A slot is released at observed
   completion; a publication or restore remains the unsettled writer until its result
   is applied. When a slot frees, pending writer work takes it before builds.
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
   contract version, identities of the bound outputs).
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
 - Refresh: a newly published producer output re-enrolls the newest published consumer
   version per target only if its binding vector changes.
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

Y7 build.yml (workflow_dispatch; inputs request_id, attempt; run-name
   "build <request>/<attempt>"; core-ci URLs only from the Actions variable
   CORECI_ORIGIN).
 - Request document (immutable per attempt): package, repository, commit, ci_commit,
   version, revision, target (catalog entry), closure (each bound output: package,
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

Y8 publish.yml (one job; environment publish; sole holder of signing keys; run-name
   "publish <publication>/<attempt>").
 - Plan document: stored once per publication id, byte-identical for every attempt.
   Contents: items (request, attempt, run, artifact id, artifact sha256, package,
   version, revision, target, identity, inventory), retirements (namespace paths).
   Attempt, claim, run and deadlines belong to the attempt envelope, not the plan.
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
   revision: next revision; immutable-conflict and artifact-invalid → item failed,
   terminal, with reason (siblings unaffected).
 - Writer failure (push, signing, other): bounded backoff, then the publication is
   failed with reason and can be retried by publication id; waiting consumes no slot.
 - Retry by publication id first rechecks and atomically reacquires every retirement
   mark against the current keep set (Y6); if any planned retirement is now protected,
   the old plan is ineligible and the remaining work is planned afresh. Idle turns never
   recreate an unchanged, terminally failed retirement set; a retry or a changed set
   makes it eligible again.
 - Legacy content of the pre-Y feed is handled only by the publisher: legacy RPM and
   OpenWrt payloads stay byte-identical and are included in their rebuilt indices;
   the legacy APT tree (apt/dists, apt/pool) stays frozen for old clients and is not
   indexed with the new layout. Legacy entries are never reported as outputs and can
   never establish "already published". The publisher removes legacy content in the
   first invocation that executes a fresh plan (not a replay) at or after 30 days after
   the commit time of refs/rollback/feed/first-y (created by the first Y publication),
   reclaiming only paths no kept entry or by-hash generation needs. Replay never
   mutates anything.

Y9 restore.yml (environment publish; run-name "restore <restore>/<attempt>").
 - Owner action "restore to <rollback point>" (a point known to MariaDB: one of the 3
   newest publications or pre-x). core-ci persists the restore intent, pauses new
   picks, waits until the current writer is settled and no build is processing, then
   dispatches restore.yml with an immutable restore document (target point and its
   commit). Pause never blocks settling the previous writer or executing the restore.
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

Y10 Callbacks and claims (HMAC with CORECI_CALLBACK_SECRET).
 - POST /api/v1/{requests|publications|restores}/{id}/claim (run_id, run_attempt,
   attempt): 200 signed {"id","attempt","run_id","run_attempt","granted":true,
   "document_sha256"} for the owner, idempotently; 409 for another run, a stale
   attempt or run_attempt > 1. The workflow works only on a valid signature
   (<= 5 min), matching ids and a matching document hash.
 - GET /api/v1/{requests|publications|restores}/{id}/attempts/{attempt}: the document.
 - POST …/report: started | finished. finished may arrive before started; duplicates
   idempotent; terminal states monotonic; 503 when storage is unavailable (workflow
   retries with backoff).

Y11 Recovery (MariaDB plus the GitHub Actions API for runs; never the feed).
 - Runs are observed by polling (default 5 min) independently of callbacks; unknown run
   ids are looked up by run-name among runs created after the attempt was dispatched,
   and adopted only if the claim owner matches. Runs of an earlier database are never
   adopted.
 - Deadlines: queue 2 h, execution claim + 6 h, callback grace 15 min after observed
   completion. Overdue known runs: request cancellation, observe completion, then
   replace. Completed without a final report → failed (builds) or next attempt of the
   same document (publications, restores).
 - Dispatch failure: 4xx with no earlier uncertain dispatch of the same attempt →
   bounded retries, then failed "dispatch rejected <status>"; 5xx/transport error →
   re-dispatch the same attempt with backoff (the claim fences duplicates); an earlier
   uncertain dispatch stays uncertain despite a later 4xx. Absence is established only
   by an exhaustive run lookup plus no claim past the queue deadline → superseded, and
   the slot passes to the next attempt. After the queue deadline, if an exhaustive
   lookup finds only terminal matching runs and no claim exists, the unclaimed attempt
   is fenced (later claims get 409) and superseded the same way. A non-terminal match
   or an inconclusive lookup stays under observation.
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

Y13 smoke.yml (manual; no core-ci, no secrets, never writes the feed).
 - Input: family or target id, optional repositories and refs. Builds all selected
   repositories in dependency order in one job with the same catalog, hooks and
   build.py functions; uploads an artifact with packages and a summary.

Y14 Scheduling by resumable graph traversal.
 - Each build item (package version × target) is a node. Enrollment records its
   forward prerequisite edges and allowed versions for that target, including
   prerequisites with no published output. Live enrollment and declaration or
   target changes update the affected edges at the applicable Y2 cutoff. No item
   records or queries its dependents.
 - One root pass enumerates every non-retired item once per round, including
   published consumers and blocked items. Y2 limits decisions to eligible inputs.
   A consumer calls its prerequisites and compares the revisions and identities
   it was built against with the current selection. Apply Y4 selection and Y5
   refresh before any fast path. Reconsider a blocked item when a missing
   prerequisite appears. This traversal replaces the separate global dependency
   rescan.
 - When A calls B, an available output selected under Y4 returns immediately.
   A queued or building B, or a built B awaiting publication, returns "in
   progress" to later callers. A failed or blocked B returns its reason under
   the existing blocking rules. Recursive calls may revisit shared prerequisites.
   Cycle detection uses the active dependency path. There is no round-wide
   visited set or prerequisite counter.
 - If B needs a build and none is underway, the calling traversal visits B's
   prerequisites and discovers readiness. The existing queue alone selects work
   under Y2/Y4, including writer priority, and atomically commits the reservation,
   frozen request, attempt and pending dispatch before dispatch. This prevents
   duplicate triggers. The traversal that takes on B parks one continuation
   recording where to resume A. Parking never holds a round open. Other callers
   continue with other work. Later root passes revisit their waiting items.
 - B returns its output to the parked A only after the publisher's validated Y8
   final report commits "published" or "already published" for B's selected
   revision in MariaDB. Core-ci never inspects the feed. A continues at its next
   prerequisite or becomes ready for queue selection. Terminal failure releases
   the parked call with the reason. Transient failure follows Y8 retry rules.
   Before dispatching A, recheck its inputs and Y2 cutoff. Resumed and newly
   discovered items use the same queue order and priority.
 - Parked continuations are derived state and are never persisted. At startup a
   root pass picks up unfinished work from committed state. Startup arms the
   applicable Y11 timers; due deadlines wake the scheduler and timers are
   rearmed as needed. After startup, only commits changing readiness, eligibility
   or capacity trigger a dependency round. Claims and started reports alone do
   not. At most one root pass runs at a time. Qualifying commits during a pass
   coalesce into one further pass. A no-op pass never marks itself dirty. With
   no pending work the scheduler sleeps until the next relevant event or deadline.
 - Version selection, pass cutoffs, slot limits, retry rules, publication
   priority, retirement, frozen build inputs and the GitHub dispatch, claim,
   report and cancel interfaces retain their existing meaning.

---

## 8. Acceptance

Run the acceptance scenarios in IMPLEMENTATION-X.md §§2–4. Exercise the scheduler,
persistence, and workflows through their public boundaries as well as focused
tests. Preserve coverage of GitHub App authentication, HMAC, TLS, OAuth/MFA,
MariaDB transaction and recovery behavior, SNode.C configuration, and changing
dashboard and public status data. Run CTest with adapters and disposable MariaDB,
and verify the package test scope without the server-dependent tests.

Report production and test lines separately. Measure daemon source using the
counting rule in tests/slim_source.py plus daemon DDL (ceiling 5,000) and Packages
tools Python lines (ceiling 1,000). Report the changed routes, configuration,
and schema, the staged §7 hash, and links to commits, PRs, and checks.

Follow the ordered rollout, T1–T8, and owner gates in IMPLEMENTATION-X.md.
Record the qualification results, timings, and accepted exceptions in issue #76.
