# core-ci 2.3.0 dashboard review

Draft [PR #123](https://github.com/SNodeC/core-ci/pull/123) on `waves-history`. The [updated design reference](../../entity-pages-reference.html) shows how the six pages answer different operator questions. The screenshots use a real daemon, private MariaDB, GitHubSim and Chrome. No production service was changed.

## What the operator sees

**Health, dispatch, activity and freshness are independent.** In the [paused example](../../screenshots/operator-review/paused-failure-mobile.png), the first screen shows three running waves, paused dispatch, five published targets out of nine supported, one failed root, two blocked dependents and a way to retry the root. Another 235 configurations are unsupported. Acknowledging the group removes the request for attention while preserving the failure, operator and time.

| Page | Order and action |
| --- | --- |
| Overview | Health, publication links and dispatch controls → counts → root failures and consequences → running waves → runner occupancy and free slots → repositories with expandable version bars → settled waves → Details |
| Repository | Identity and scoped stable tag → progress → attention → legend and version × target matrix → dependencies and dependents → touched waves → Details |
| Release | Availability → attention → supported targets with latest try, wave and duration → relations → waves → expandable unsupported targets → Details |
| Build | Current state and applicable controls → selected try timing and result, reason or next step → try selector → recorded phases and timestamps → frozen inputs and packages → relations → Details |
| Wave | Cause, lifecycle and outcome → attention → time controls and causal tree → active runners → related retries → external relations → Details |
| Publication | Identity, available feed and progress → attention → plan or results → retained restore points → predecessor and successor → combined history → Details |

A page skips empty sections. At 600 px and below, historical lists open on request. Operational failures and active waves stay visible. Expanding history, versions, unsupported targets or Details grows the document. No inner list owns a vertical scrollbar.

## Findings and changes

| Finding | Implementation and evidence |
| --- | --- |
| Unsupported targets distorted completion | [Shared progress calculation](../../../../app/dashboard/app.js) removes them from the denominator and bars, keeps them in the matrix and reports configured, supported and outstanding totals in Details. Links summarize the destination release. A [release with no supported targets](../../screenshots/operator-review/unsupported.png) is neutral. Wave history counts actual build tries. |
| A busy system hid interventions | Dashboard rows use the daemon's action offers. Needs attention groups each root and the downstream work it blocks. Only the root offers Retry. Acknowledge records operator review. Rebuild applies to a published build. [Acknowledged failure](../../screenshots/operator-review/acknowledged.png) |
| The current build could make an earlier failure look successful | Build keeps the current state visible alongside the selected recorded try. Historical selection offers a return link and no current action. Tabs support keyboard navigation. At narrow widths or above six tries a select replaces tabs. Only positive time intervals have width. Package details open at the focused destination. [Current success and failed Try 3](../../screenshots/operator-review/historical-try.png) |
| Historical and current clocks disagreed | [Wave playback](../../../../app/dashboard/timeline.js) supplies the instant for attempts, state changes, acknowledgements, publication nodes, retries, claims, runner state, elapsed time and totals. Today’s relations and daemon uptime are labeled. The track gives the full wave context. Present-day estimates are omitted during playback. Shared branches are identified and counted once. [Playback during a claim](../../screenshots/operator-review/playback.png) |
| Plans could look available | [Planned publication](../../screenshots/operator-review/publication-1440.png) links to the [served publication](../../screenshots/operator-review/current-publication.png). Recorded start times order publications and restores together. An operation with unknown time sorts last. The restore point includes its date and retained outputs when available. [Confirmation](../../screenshots/operator-review/restore-confirmation.png) names the feed-wide effect and dispatch pause. |
| Action results could disappear below the page | A status popover shows submission, acceptance, rejection or an unknown outcome at the viewport edge. Pending submissions disable the matching action. The button for a [failed publication](../../screenshots/operator-review/publication-failed.png) requests a retry. The eventual outcome comes from committed stream data. |
| A disconnected view could still look healthy | The connection indicator distinguishes connecting, loading, recovery, live, playback, retry and a closed stream. [Lost connectivity](../../screenshots/operator-review/connection-lost.png) freezes extrapolated time and disables commands. [A simultaneous discovery error and failed publication](../../screenshots/operator-review/publication-failed-stale.png) keeps both facts visible. Scope loading and errors replace the prior page. A missing historical fact and a result awaiting retrieval use different wording. |
| Narrow and live layouts obscured context | [Shared styles](../../../../app/dashboard/style.css) wrap parent links, group the tag input with its action, keep distribution groups together when possible, give touch cells 32 px sides and label mobile values. Native disclosure controls, keyed rows and viewport anchoring preserve interaction. Opening another identity clears old focus and starts at the top. |

## Screenshots and visual review

Before images are the [previous gate](../waves-ui-review.md). The revised fixture adds a root failure, blocked dependents, a restore and an unsupported-only release. The screenshots compare operator tasks across those datasets. The revised 18 full-page captures and targeted views were reviewed visually. The review exposed a split admission control at 560 and 768 px, broken words in tablet history, a moved pointer row when a publication link wrapped, and stale focus after inspecting packages. Each led to a correction and a browser check.

| Page | Before at 1440 | After at 390 | After at 768 | After at 1440 |
| --- | --- | --- | --- | --- |
| Overview | [Before](../../screenshots/waves-ui-parity/overview-1440.png) | [390 px](../../screenshots/operator-review/overview-390.png) | [768 px](../../screenshots/operator-review/overview-768.png) | [1440 px](../../screenshots/operator-review/overview-1440.png) |
| Repository | [Before](../../screenshots/waves-ui-parity/repository-1440.png) | [390 px](../../screenshots/operator-review/repository-390.png) | [768 px](../../screenshots/operator-review/repository-768.png) | [1440 px](../../screenshots/operator-review/repository-1440.png) |
| Release | [Before](../../screenshots/waves-ui-parity/release-1440.png) | [390 px](../../screenshots/operator-review/release-390.png) | [768 px](../../screenshots/operator-review/release-768.png) | [1440 px](../../screenshots/operator-review/release-1440.png) |
| Build | [Before](../../screenshots/waves-ui-parity/build-1440.png) | [390 px](../../screenshots/operator-review/build-390.png) | [768 px](../../screenshots/operator-review/build-768.png) | [1440 px](../../screenshots/operator-review/build-1440.png) |
| Wave | [Before](../../screenshots/waves-ui-parity/wave-1440.png) | [390 px](../../screenshots/operator-review/wave-390.png) | [768 px](../../screenshots/operator-review/wave-768.png) | [1440 px](../../screenshots/operator-review/wave-1440.png) |
| Publication | [Before](../../screenshots/waves-ui-parity/publication-1440.png) | [390 px](../../screenshots/operator-review/publication-390.png) | [768 px](../../screenshots/operator-review/publication-768.png) | [1440 px](../../screenshots/operator-review/publication-1440.png) |

[Paused dispatch, active waves and root failure at desktop width](../../screenshots/operator-review/paused-failure.png) · [Same situation at phone width](../../screenshots/operator-review/paused-failure-mobile.png) · [All 29 captures](../../screenshots/operator-review)

## Why the wire summaries changed

An operator needs to distinguish an earlier failed try from today's result, interleave restores with publications and identify the feed actually being served. The old directory had publication IDs without their start times or outcomes. The newest ID can be an active plan, and a restore can serve an earlier publication. Opening every historical document would have defeated on-demand loading on the 289-publication dataset.

[Waves.cpp](../../../../core/Waves.cpp) adds the recorded try outcome when present, publisher identity, dispatch time and status, restore status and current publication from the last successful writer or its restored point. [Dashboard.cpp](../../../../app/Dashboard.cpp) updates that current identity when a writer changes. Committed rows take precedence over summaries. No schema, eligibility, authorization, cause, settlement, row predicate, piece, endpoint, compression or cache policy changed in this revision. The row store remains the sole source of projected data. The [relational review](../waves-relational-review.md) covers the earlier model change.

The two additions cost 20 C++ lines. The same dump comparison isolates **58,500 raw and 3,716 gzip bytes** of growth at rest, and **58,500 raw and 3,703 gzip bytes** with the largest wave running. The summary cost is about 1.04% of the previous compressed at-rest model. The number of current-entity data requests stays zero.

## Transport and completeness

The retained schema 25 dump was restored into disposable socket-only MariaDB instances. The in-place upgrade kept the epoch and both recorded retry roots. Comparing all snapshot, piece and legacy identity projections to MariaDB covered **81,599 rows across 39 tables**, excluding execution-document wire bodies as specified. The dump contains no restores. The upgrade fixture separately exercises a recorded restore and republication. Scheduler tests protect byte-identical settled producer pieces. [Coverage, dump hash and piece sizes](dump-verification.json) · [Each table at rest and running](snapshot.md)

The Build page opens package details on demand. The producing wave supplies artifact splits. Recorded output, publication or restore membership locates the inventory. Older builds without a wave use the try endpoint. At rest neither table contributes rows to the snapshot. The modeled running wave includes 3,660 rows of each.

All values are bytes. Before means [the previous UI gate](../waves-ui-review.md). The owner's 2.2.1 baseline was a 25.4 MB raw snapshot, 16.9 MB for Repository and 3.96 MB for Release, without compression.

| Operation | Before raw / gzip | Revised raw / gzip |
| --- | ---: | ---: |
| Model at rest | 2,264,015 / 358,466 | 2,322,515 / 362,182 |
| Model with largest wave running | 5,664,542 / 836,237 | 5,723,042 / 839,940 |
| First snapshot JSON | 2,298,446 / 363,606 | 2,357,024 / 367,382 |
| First complete SSE frame | 2,298,509 / 363,671 | 2,357,087 / 367,447 |
| All first-load resources, Chrome decoded / observed transferred | 2,439,656 / 505,781 | 2,504,926 / 509,163 |
| Overview, Repository, Release, current Build and current Publication navigation, each | 0 / 0 | 0 / 0 |
| Open largest settled Wave, REST body | 3,665,665 / 524,338 | 3,665,665 / 524,338 |
| Second load of that Wave, transferred | 0 | 0 |
| Reload snapshot JSON | 2,298,446 / 363,608 | 2,357,025 / 367,383 |
| Reload complete SSE frame | 2,298,509 / 363,672 | 2,357,089 / 367,449 |

[HTTP and stream probe](transport-measurements.json) · [Native Chrome navigation, matrix clicks and cache evidence](browser-measurements.json). The open EventSource counter recorded 360,217 B at first load and can lag the complete frame. The complete-frame figures use the captured frame with level 6 and `Z_SYNC_FLUSH`. The independent HTTP probe measured the same first-frame size. Total browser resource counters are observations and include the open stream. Different live captures can include different scheduler state. The largest-running SSE envelope models **5,745,238 / 843,544 B**. Four settled pieces have median **75,007 / 11,095.5 B**. Chrome recorded **524,671 B** including headers to open the largest and **0 B** on its cached second load. The snapshot and largest piece satisfy the 1 MB and 5 MB gzip gates.

## Production accounting

[Source gate](source-gate.txt) · [Per-file ledger](lines.json) · [Build directories, settings, binary and asset hashes](builds.json)

The invariant is one current row projection per entity and a single selected instant on Wave. This revision removes redundant row projection work, consolidates presentation rules and reuses the existing rendering and navigation paths. Source including the generator totals 9,086 lines plus 292 DDL, **9,378 of 9,382**. Generated bindings remain 786 lines, counted separately. Relative to the previous UI gate, frontend code changed by +636/−660, backend by +20/−0, production by **−4 net**. Tests changed by **+221/−13, +208 net**. Relative to the accepted relational gate at 9,213 the UI change is +165, within the approved +169. Relative to 9,013 the full change is +365.

| Whole PR against main, same file categories as the previous review | Lines |
| --- | ---: |
| Schema and causes | +482 |
| Settling, pieces and their directory | +418 |
| Snapshot and compression | +454 |
| Pages | +1,379 |
| Removed or replaced production lines | −2,737 |
| Net | −4 |

Deletions include replacements. Removed mechanisms across the PR include the scoped window filter and endpoint, whole-history track, reserved heights and shrink-only behavior. No production responsibility moved into tests or the reference.

## Verification and limits

Both full local suites started on `3c14c84`. The binaries stayed unchanged through final review. The later edits affected dashboard assets, the reference and browser scenarios. The affected native check ran against the final assets at `ea585bf` and the extended tests at `ff3978a`. The previous Release rerun at 560 px exposed a split tag control. The corrected group now wraps together. Current results follow.

| Local configuration | Full CTest | Final native browser | Samples per page and width | Minimum growth / shrink samples |
| --- | --- | --- | ---: | ---: |
| Release | [43/43 in 189.33 s](release-suite.txt) | [Passed in 91.52 s](release-operator.txt) | [75](release-browser.json) | 13 / 12 |
| ASan and UBSan | [43/43 in 206.88 s](sanitized-suite.txt) | [Passed in 101.97 s](sanitized-operator.txt) | [76](sanitized-browser.json) | 3 / 1 |

Each final live minute covered all six pages at 390, 768 and 1440 px. Every combination observed growth and shrinkage above the operator, with **0 px** movement, the same pointer row and preserved keyboard focus. Both browser reports have zero runtime exceptions. Native mouse and keyboard checks exercise matrix navigation before and after expansion, try navigation, package focus, timeline inputs and speeds, paused dispatch, double submission, group acknowledgement and a publication retry. The repository checks include 560, 890 and 1024 px. A delayed history response tests page-scoped loading. Simulated network loss checks the stale indicator, frozen clock, disabled commands and recovery.

The [normal-interval Release capture](browser-with-refresh.json) also [passed](browser-with-refresh.txt). Advancing the simulator clock through several writer backoffs coincided with a failed catalog refresh. The screenshot preserves that stale state. The additional native retry scenario sets the fixture’s periodic discovery interval to 86,400 simulated seconds to exercise the action with fresh data. It observes one accepted retry and the resulting change on every subscriber. No daemon default changed. All captures use the same production assets. The live retry capture comes from the additional scenario.

The restore fixture actually restores a retained publication in private MariaDB. Browser cancellation sends no request. The confirmation path deliberately intercepts a 409 to check rejection feedback without mutating the fixture a second time. Chrome uses emulated widths and native input on localhost, with the fixture certificate pinned. Physical devices, other browser engines and production operations are outside this run. Full timestamps remain accessible in titles. Long single-line runner names may elide, with links to the identified job. Absent outcomes remain unknown until their historical rows are available.

No merge, install, deployment, production migration, tag or release was performed. The draft stays with the owner for review.
