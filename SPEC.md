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
reading, snapshots, receipts, staging feeds or restore evidence, they are superseded and
are rewritten to match this section.

Principles:
- MariaDB is the only authority of core-ci. core-ci never reads the feed (no branch
  head, refs, ledger or feed file). The feed is output, written only by publish.yml and
  restore.yml.
- There is one feed: branch `feed` of SNodeC/Packages.
- Central code (core-ci, Packages) contains no project-specific knowledge.

Y1 Roles.
 - Repositories (listed in Packages ci/registry.json, an allowlist) own ci/packages.json
   and everything under ci/: hooks, toolchain activation, packaging recipes.
 - The catalog Packages ci/targets.json owns target environments: images (digest),
   distribution repository setup (with sha256), host packages, OpenWrt SDKs (digest,
   pinned feed revisions), runners.
 - Packages owns the workflows build.yml, publish.yml, restore.yml and smoke.yml.
 - core-ci owns admission, selection, revisions, retention decisions, dispatch, recovery.

Y2 Admission.
 - Release = (repository, stable tag vMAJOR.MINOR.PATCH, peeled commit); ordering =
   numeric SemVer; a retag is a conflict and is not admitted.
 - Sources: tag webhooks, Reconcile, "Admit tag" (historical tags only this way). First
   discovery admits the highest stable tag.
 - Every admitted release yields one item per declared target. A tag outside the
   declaration's "releases" range → item unsupported.
 - Pass counter N: every admission, declaration change, retry and outcome gets
   eligibility N+1. A scheduler turn opens pass N+1 if such entries exist, commits the
   cutoff, and fills all free reservations considering only eligibility <= N.
 - One queue per repository (admission order, tie-break SemVer); fill order = oldest
   ready item across all queues.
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

Y4 Items, reservations, selection.
 - Item states: enrolled → processing → built → published, or failed. Conditions of
   enrolled items, with reason: waiting, blocked (range unsatisfiable, target missing,
   prerequisite failed, closure conflict, cycle, dependency lacks openwrt_register),
   unsupported.
 - Every attempt (build, publication, restore) has a run state: dispatched → claimed →
   completed | superseded. Reservations = attempts not completed/superseded
   <= github_slots. A completing build hands its reservation to waiting publication
   work first.
 - Selection per depends_on, same target, from MariaDB only: if a newer eligible
   version in range is in progress → waiting; otherwise bind the highest published
   output in range (highest revision). For ipk/apk only outputs whose frozen
   declaration declares openwrt_register are bindable. Closure: one output identity
   per package; a mismatch due to a pending refresh → waiting, otherwise blocked.
 - A pick is committed (pick, frozen request, attempt, pending dispatch) in one
   transaction before the dispatch.

Y5 Identity, revisions, retry.
 - identity = hash(tagged commit, ci tree hash, target environment digest, workflow
   contract version, identities of the bound outputs).
 - Changed identity → next revision; a running attempt is never overwritten.
 - Retry = next attempt of the same revision with byte-identical frozen inputs; only
   while the identity is unchanged.
 - A revision that was ever published is never rebuilt; it may only be republished
   from its original artifact.
 - Revision high-water mark per package×version×target in MariaDB; at cutover set
   above every revision in the old database backup.
 - Refresh: a newly published producer output re-enrolls the newest published consumer
   version per target only if its binding vector changes.

Y6 Retention (decided by core-ci from MariaDB, executed by the publisher).
 - Kept per package×target: the two highest published version-revisions; the runtime
   closure of everything kept (from the recorded inventories); everything bound by an
   active or retry-eligible attempt; everything published within the last 7 days.
 - Everything else is listed for retirement in the next publication plan.

Y7 build.yml (workflow_dispatch; inputs request_id, attempt, feed_branch; run-name
   "build <request>/<attempt>"; core-ci URLs only from the Actions variable
   CORECI_ORIGIN).
 - Request document (immutable per attempt): package, repository, commit, ci_commit,
   version, revision, target (catalog entry), closure (each bound output: package,
   repository, version, revision, identity, commit, ci_commit, inventory), contract.
 - Job: claim → catalog setup → declared build dependencies → install the exact
   closure inventory (name, version) from the feed and verify each file's sha256
   before installing → check out source (submodules) and ci/ at ci_commit → hook
   (SOURCE_DIR, CI_DIR, OUTPUT_DIR, SDK_DIR, TARGET_JSON, PACKAGE_VERSION,
   PACKAGE_RELEASE, DEPENDENCIES_JSON; no secrets in the hook environment) → upload
   artifact (90 days) with sha256 manifest and inventory → report finished.
 - OpenWrt: closure recipes registered and built from their bound commit/ci_commit in
   the same SDK (staging only); only the requested item is uploaded.
 - No signing keys; never writes the feed.

Y8 publish.yml (one job; environment publish; sole holder of signing keys; writes the
   feed; run-name "publish <publication>/<attempt>").
 - Plan (immutable per publication, all attempts identical): items (request, attempt,
   run, artifact id, artifact sha256), retirements.
 - Job: claim → download and verify artifacts → for each item decide immutability from
   the feed itself: same native identity with the same original bytes → already
   published; different bytes → failed "immutable-conflict"; malformed → failed
   "artifact-invalid" → place, sign, rebuild touched indices (by-hash: previous 2
   generations kept), apply retirements → one commit, push with lease against the head
   it read → keep refs/rollback/feed/<publication> for the 3 newest publications plus
   refs/rollback/feed/pre-x → report per item (published | already published |
   failed + reason, inventory with original and served sha256 and runtime
   dependencies) and the resulting feed commit → finished.
 - Lost confirmation (attempt completed without a final report): core-ci dispatches
   the next attempt of the SAME plan; the publisher's immutability check makes it
   idempotent.
 - Artifact unavailable for an item never published → next attempt of the same
   revision (identity unchanged) or next revision (identity changed).
 - Legacy content of the pre-X feed is handled only by the publisher: carried over
   byte-identical, indexed together with new packages, and removed 30 days after the
   first X publication (date recorded by the publisher in the feed). core-ci knows
   nothing about it.
 - At most one publication at a time; it may contain only retirements.

Y9 restore.yml (environment publish; dispatched only by core-ci on the owner's action
   "restore to <rollback point>"; claim-protected like every attempt).
 - Sets the feed to the rollback point's commit, push with lease; reports finished.
 - On a successful report core-ci commits in one transition: publications after that
   point are undone; their items → built (artifact available, republished) or next
   revision (artifact expired); core-ci becomes paused. Only the owner unpauses.

Y10 Callbacks and claims (HMAC with CORECI_CALLBACK_SECRET).
 - POST /api/v1/{requests|publications|restores}/{id}/claim (run_id, run_attempt,
   attempt): 200 signed {"id","attempt","run_id","run_attempt","document_sha256"} for
   the owner, idempotently; 409 for another run, a stale attempt or run_attempt > 1.
   The workflow works only on a valid signature (<= 5 min), matching ids and a
   matching document hash.
 - POST …/report: started | per item (publications) | finished. finished may arrive
   before started; duplicates idempotent; terminal states monotonic; 503 when storage
   is unavailable (workflow retries with backoff).

Y11 Recovery (all from MariaDB plus the GitHub Actions API for runs, never the feed).
 - Runs are observed by polling (default 5 min) independently of callbacks; unknown
   run ids are looked up by run-name.
 - Deadlines: queue 2 h, execution claim + 6 h, callback grace 15 min after observed
   completion. Completed without a final report → failed (builds) or next attempt of
   the same plan (publications, restores).
 - Dispatch failure: 4xx → bounded retries, then failed "dispatch rejected <status>";
   5xx/transport error → re-dispatch the same attempt with backoff (the claim fences
   duplicates). No run found and no claim past the queue deadline → superseded, the
   reservation passes to the next attempt.
 - Pause stops new builds and publications; observation and reconciliation continue.

Y12 Versions and feed layout.
 - deb <version>-<revision>~<codename>; rpm <version>-<revision>.<disttag>;
   ipk/apk <version>-r<revision>.
 - apt/<distribution>/dists/<codename>/… with its own pool; rpm/<distribution>/
   <release>/<arch>/; openwrt/<release>/<arch>/; keys/. Release fields: Origin
   SNodeC/Packages, Label SNode.C, Acquire-By-Hash, SHA256 only, InRelease +
   Release.gpg. The ledger publications.json is written by the publisher for humans
   and for its own immutability check.

Y13 smoke.yml (manual; no core-ci, no secrets, never writes the feed).
 - Input: family or target id, optional repositories and refs. Builds all selected
   repositories in dependency order in one job with the same catalog, hooks and
   build.py functions; uploads an artifact with packages and a summary.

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
