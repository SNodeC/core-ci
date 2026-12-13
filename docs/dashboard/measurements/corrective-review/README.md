# core-ci 2.3.0 · corrective review for PR #123

The starting point is `2c28983`. [The implementation and tests](https://github.com/SNodeC/core-ci/compare/2c28983...08c8306) keep the existing six pages, URLs, layout, transport and piece format. The only daemon change projects the current reason for attention from the existing scheduler view. No SNode.C, scheduling rules, action permissions, schema or production services changed.

## Findings and operator checks

| Finding | What to check | Evidence |
| --- | --- | --- |
| Event stepping skipped transitions between jobs | Use Previous event from Live, step in both directions, then go beyond the recorded end or press End to return to Live. | [First handoff during playback](../../screenshots/corrective-review/first-handoff.png) · [Native navigation test](../../../../tests/dashboard/browser.mjs) |
| The settled wave appeared to have two active jobs | Final target states, failed tries and the links to the two subsequent retries have separate labels. No runner is occupied in this wave. | [Before](../../screenshots/final-review/retained-wave-768.png) · [After](../../screenshots/corrective-review/retained-wave-768.png) · [390 px](../../screenshots/corrective-review/retained-wave-390.png) |
| There were 79 problems and no call to action | The Overview states why intervention is unnecessary. Repository and version summaries preserve overlapping counts. Release and Build link to the superseding target. | [Overview](../../screenshots/corrective-review/retained-overview-390.png) · [Blocked Release target](../../screenshots/corrective-review/blocked-replacement.png) · [Acknowledged Build](../../screenshots/corrective-review/acknowledged-replacement.png) |
| A publication retry lost its response in a concurrent sanitizer run | Check the browser request failures, live subscriptions, accepted retries and process state for each run. The exact original POST outcome remains unknown. | [Investigation](investigation.json) · [Original failure](../final-review/sanitized-fetch.txt) |

## What settled means for wave №1

The tag for snodec 5.0.1 reached 173 targets through 214 attempts. Settlement means all member attempts have settled, their recorded final passes have been scanned and no pending cause still requires processing, publication or restore work for the wave. The [existing lifecycle calculation](../../../../core/Waves.cpp) checks these facts independently of success. The last timestamp is a bound on recorded activity. The database supplies no separate wall-clock instant for a scan without a timestamp.

Wave №1 contains **170 published targets, one failed target and two final queue records at retry handoff**. Its three failed build tries still appear as failures in the tree. Each retry has its own starting event and owns its new attempt. The queue records still refer to the old failed tries. This is how the recorded schema-25 history maps onto wave membership in the private upgrade. Nothing is executing in №1.

| Target | Failure in №1 | Last state in №1 | What followed |
| --- | --- | --- | --- |
| mqttsuite 1.3.0 · Debian trixie riscv64 | Try 2, attempt 1817, change 1965 | Changes 2160 and 2161 enrolled and queued it at 1797003556 | №3 repeats 1817 at that second. Try 3, attempt 1876, started processing in change 2162 and published in 2173. |
| mqttsuite 1.3.0 · Rocky 10 x86_64 | Try 2, attempt 1755, change 1727 | Changes 2163 and 2164 enrolled and queued it at 1797003558 | №4 repeats 1755 at that second. Try 3, attempt 1877, started processing in change 2165 and published in 2169. |
| core-ci 2.2.0 · Rocky 10 aarch64 | Try 2, attempt 1783, change 1808 | Failed | 2.2.1 published for this target. The original failure remains. Its two shared tree references count once. |

[Recorded rows and retry identities](handoffs.json) give UTC times. The label “Queued for retry” requires the queue record, the repeated attempt and the matching retry time. A queue record without this evidence reads “Last seen queued” on a settled wave. Links open the responsible wave. The separate “Now” summary identifies present-day review status. The historical view excludes current supersession and later acknowledgements. Historical problems are labelled “Recorded problems”, with no live actions.

## Event coverage and time boundaries

The Wave render supplies times from its scoped item changes, recorded acknowledgements, writer transitions, publication availability used in the tree and related retry starts. The track adds wave start, dispatch, claim, completion and last activity. Build or refresh dispatch already identifies a subwave start. There is no separate fabricated start. Missing times, other waves' unrelated activity and events outside the lifetime are excluded. One second shared by several changes gives a single position. At a given second the view includes all recorded changes through that second.

- The browser adds a controlled pending dependent to an isolated tab with a real GitHubSim wave. At claim +1, +2, +3 and +4 seconds the records block it, acknowledge the block, unblock it and queue it. A retry coincides with the unblock. An unrelated event at +5 and a retry beyond the end must stay out of the steps.
- The actual buttons and arrow keys traverse the distinct times in both directions. Each stop checks the address, clock, cursor, runner identities and retry visibility. The intermediate steps check measures and acknowledgement. Other checks exercise arbitrary seeks, playback speed, panning, zoom, exact minutes, a running event in the present second and a later retry visible only in Live. A cached historical tab stays at its chosen instant while its subscriber applies new versions.
- On the [retained browser walk](browser-measurements.json), Back from Live selects the recorded end at 1797003558. Back twice more visits 1797003556 and 1797000685. Next reverses that path. The failed count is 1 → 2 → 3 → 2 → 1, the retry count is 2 → 1 → 0 → 1 → 2 and published stays at 170. The next step returns to Live. Both retry links lead to settled waves with one published target each.

## Why no intervention is required on the retained Overview

The [transport check](../../../../tests/waves_transport.py) joins the retained item IDs to package, version and target, then compares every projected failure with the daemon's item view. It checks the exact superseding identity and attention flag. The [measured intersections](transport-measurements.json) are as follows.

| Outcome | Needs intervention | Acknowledged | Superseded by a newer publication | Targets |
| --- | --- | --- | --- | ---: |
| Failed | No | Yes | Yes | 49 |
| Failed | No | No | Yes | 29 |
| Blocked | No | No | Yes | 1 |

All **78 failed and one blocked** target have a newer version that published for that target. The **49 acknowledgements overlap** those 79. There are zero actionable failures, zero actionable blocks and zero acknowledged blocks in this restore. The other 805 targets are published. The 49 acknowledgements record review without changing the failures. For example, the superseded AISuite 1.0.0 Debian sid amd64 build still permits Retry. The blocked AISuite 1.1.0 Debian sid riscv64 target has no independent Retry. Both link to their corresponding 2.0.0 builds.

An action list cannot tell the browser whether a newer peer has ever published. Reimplementing version selection and publication history in the client would duplicate policy and require older data. The [owner projection](../../../../core/Scheduler.cpp) uses the same item view as the API. Its sparse `failures` entries carry `attention` and `superseded_by` alongside unchanged action lists. A patch clears an obsolete entry with null. Acknowledgements still come from the corresponding state change. Historical pieces are unchanged.

[An active failure and two blocked dependents](../../screenshots/corrective-review/paused-failure-mobile.png) and [the same group after acknowledgement](../../screenshots/corrective-review/acknowledged-group.png) exercise the other cases. A mixed browser projection keeps actionable roots visible and excludes the superseded root even when it still permits retry. The HTTP test checks the initial failure and its acknowledgement patch.

## Connection investigation

**The original publication retry's outcome and exact failure mechanism remain unknown.** No one replayed that operation. Each experiment used a fresh disposable database and independent simulated requests. No production service or owner account participated in the tests.

The [old full sanitizer suite](../final-review/sanitized-suite.txt) failed the exact-minute input comparison. The separate [concurrent browser failure](../final-review/sanitized-fetch.txt) reached the publication retry POST at the former line 715 after seven consecutive 241-second advances. Fetch rejected before returning an HTTP status. The saved daemon log showed a 241-second time discontinuity ending at 01:21:04.542 UTC on its simulated clock and a server write timeout on connection 238 at 01:22:06.839. That 62-second gap and the absence of a common request identifier preclude attributing the POST to that connection. There was no recorded sanitizer diagnostic. A response lost after acceptance is possible.

The [run ledger](investigation.json) includes the unsuccessful experiments. Each pair ran Release and sanitizer browsers concurrently. The layout workload uses 18 live page and width combinations per browser, plus the operator and a separate historical subscriber in the final checks. The Chrome network checks exclude a deliberately intercepted restore failure and deliberate stream disconnects before the live minute.

| Run | Observation and decision |
| --- | --- |
| baseline | Both old assertions passed. Chrome recorded **17 failed background GETs** in the sanitizer run, 16 empty responses and one reset, on dispatch history and wave pieces. This made a positive exit insufficient evidence. |
| deadline, observe, sample, paced, wall, steps | Waiting exclusively for one writer after a time jump stalled near tries 10–12. Observing the public publication, advancing one more second, splitting advances and changing the clock alone did not remove the stall. The paced runs also recorded 9 and 7 failed reads. The isolated Release stepping check reached the same writer wait. These experiments were discarded. |
| independent | Letting independent jobs continue exposed a Node worker callback socket reset in each configuration. The daemon and simulator were still running. |
| fresh, confirmed | With independent worker connections and an observed report before each deadline shift, one pair passed. The next accepted 19 and 12 publication retries but **failed** the new Chrome request check on 2 and 1 background reads. One simulator handler also reported a broken pipe. Each live tab still used one SSE connection. |
| monotonic, boundary, suite | With elapsed time separated from writer backoff, both dedicated pairs and the simultaneous full suites passed. Accepted retries were 22/20, 21/20 and 22/21 respectively, 126 total. No unexpected failed dashboard requests were recorded during those six live minutes. |

The old clock advanced realtime and monotonic time together. The scheduler uses wall deadlines. The dashboard revalidates streams after 59 elapsed seconds and can send a full snapshot when authorization is being checked. A full snapshot can trigger detail loads. Every large simulated jump was also advancing this independent interval. In the [browser fixture](../../../../tests/waves_browser.py) the monotonic clock now advances normally. Other clock tests retain their original behavior. Simulated workers use separate connections. The driver waits for the reported failed attempt and completed rendering and detail loads before moving once to its backoff deadline. It keeps independent jobs moving. No automatic POST retries or longer timeouts were introduced.

Two purpose-built concurrent pairs were warranted because the earlier clean pair was followed by a failing one. The complete suites add a third pair under concurrent MariaDB, HTTP and sanitizer load. Each minute checks requests, stream count, layout and focus. The fixture checks daemon and simulator liveness before teardown. The retained measurement separately keeps discovery pending until teardown, avoiding the old synthetic registry wait expiring during the longer walk. Its initial shared-reference check counted four cells as four tries. The retained tree showed attempt 1783 twice, so the final test requires both references and exactly three distinct failed identities.

This establishes reproducible failures in accelerated fixture traffic and a passing corrected workload. It cannot establish the exact cause of the earlier browser POST or rule out an application issue under other conditions. Timeout and epoll modification messages also occur in passing daemon logs, including 182/333 in Release and 176/355 with sanitizers. The ledger reports counts of log messages, not numbers of failed requests. No direct correlation to the original request, resource exhaustion or daemon exit was found. The dashboard still treats a lost action response as an unknown outcome.

## Final checks

| Local check on `08c8306` | Full suite | Event navigation | Other playback instants | Live minute across 18 tabs |
| --- | --- | --- | --- | --- |
| [Release](release-suite.txt) · [browser](release-browser.json) · [stream](release-history.txt) | 43/43 in 214.22 s | 25 positions, 100 visits | 42 | 1,494 samples, 0 px shift, 18/18 pointer and focus preserved |
| [ASan and UBSan](sanitized-suite.txt) · [browser](sanitized-browser.json) · [stream](sanitized-history.txt) | 43/43 in 211.67 s | 26 positions, 104 visits | 44 | 1,476 samples, 0 px shift, 18/18 pointer and focus preserved |

Exact event counts vary because several changes can share a second. Each walk visits the same sequence in both directions. The historical comparison held the address, cursor, headline, measures, tree and runners fixed as live versions advanced from 269 to 681 and 256 to 653 respectively.

| Review area | Direct evidence |
| --- | --- |
| Entity and navigation architecture | Six routes, parent links, try deep links, retry wave links, native matrix clicks after load and expansion. |
| Live interaction stability | Each anchor experienced growth and shrinkage. Minimum observations per tab were 22 grows and 10 shrinks in Release, 21 and 7 with sanitizers. Single SSE connection per monitored tab. |
| Visual consistency | Inspected rendered pages in light and dark colors and the retained screenshots. [Dark settled Wave](../../screenshots/corrective-review/dark-wave.png) uses the same lifecycle and outcome labels. |
| Information hierarchy | Root Retry precedes subordinate blocked consequences and bulk review. The handoff summary precedes the tree. History remains secondary. |
| Operational usability | Buttons, keyboard, touch emulation, active and acknowledged groups, publication retry acceptance, restore cancellation, rejection and unknown response, disconnected data and recovery. |
| Mobile usability | Six pages at 390, 768 and 1440 px, native pointer and emulated touch, plus narrow and intermediate probes, long names, 305 tries and 300 extra waves. Browser checks cover disclosure, matrix filtering and parent navigation. |
| Semantic correctness | The current daemon projection matches all retained failure identities. Checked true attempt outcomes, shared nodes, separate settled and Live views, later retry visibility, identical-second transitions and zero supported targets. |

These are Chrome results on Linux with emulated touch. No physical device or cross-browser claim is made. The [reference](../../entity-pages-reference.html) was rendered at all three widths. The screenshots are local. In the retained walk, publication №290 is a **fixture-only retirement plan** generated against the private copy. №289 was the served publication. Neither describes a new production operation.

## Transfer and source cost

Sizes are bytes. [Transport measurements](transport-measurements.json) use a private, socket-only MariaDB restore of the retained dump, with the same [prior protocol measurement](../final-review/transport-measurements.json) for comparison.

| Path | Raw | Gzip | Interpretation |
| --- | ---: | ---: | --- |
| Prior at-rest SSE | 2,358,237 | 367,612 | `2c28983` |
| Current at-rest SSE | 2,364,404 | 368,206 | +6,167 raw, +594 gzip across measured sessions |
| Largest wave modeled as running | 5,751,405 | 844,192 | Real envelope with the modeled row set and sync flush, below 1 MB |
| First browser snapshot JSON | 2,364,341 | 368,148 | Complete framed body measures 368,208 compressed |
| Reload snapshot JSON | 2,364,342 | 368,146 | Complete framed body measures 368,208 compressed |
| Current Overview, Repository, Release, Build and Publication navigation | 0 | 0 | No data request on any of those routes |
| Load №1 | 3,665,665 | 524,338 | 524,671 transferred with headers, same ETag as before |
| Reopen №1 | 3,665,665 decoded | 0 transferred | Served from the browser cache |

The [browser counters](browser-measurements.json) record 2,516,801 decoded resource bytes and 480,953 observed transferred bytes including assets. The open SSE counter lagged the complete first event at 327,449 bytes and the reload at 360,217. The table uses complete compressed frames to avoid claiming a saving from incomplete counters. A [paired serialization](paired-sizes.json) holds session metadata and the payload generator's row sets constant and adds only the 79 classified failures from the item view. That costs 583 gzip bytes at rest and 641 with the largest wave running. The generator's at-rest row set precedes the local retirement plan.

The [private upgrade and reconstruction](dump-verification.json) preserved the epoch, matched the two recorded retry roots, and reconstructed 81,599 rows across 39 tables from current rows, settled waves and old tries. All four settled pieces fit the 5 MB budget. The live integration also checked overlapping waves, subwaves, a one-target retry, immutable membership, database agreement, REST compression and flushed SSE.

[Line ledger](lines.json) · [Source gate](source-gate.txt) · [Build settings and hashes](builds.json). Production remains **9,086 source + 292 DDL = 9,378** against 9,382. This pass adds and removes 159 production lines. C++ is down one line and dashboard assets are up one. Grouping by existing keys, deriving frozen inputs and timings for the selected try, and reusing the pending animation frame replaced redundant projection work. Tests add 233 and remove 15 lines. The full PR is down four production lines from main. The 786 generated binding lines remain separate.

Both local builds ran `ctest --test-dir "$build" --output-on-failure -j3`, with leak detection and `UBSAN_OPTIONS=halt_on_error=1:print_stacktrace=1`. For the private comparison, run `tests/waves_dump.py` with the Release directory, retained dump and output directory, then `tests/waves_transport.py` with those first two arguments, a separate output directory and the generated `largest-running.json`. The latter walk checks the specific reviewed dataset. Only summaries and selected screenshots are included here. The private databases were removed after use.
