# Operator review for core-ci 2.3.0

This pass continues [draft PR #123](https://github.com/SNodeC/core-ci/pull/123) from `7d20bac`. It changes the dashboard assets, native browser tests, [design reference](../../entity-pages-reference.html) and evidence. The earlier [schema 26 review](../waves-relational-review.md) and [directory and snapshot review](../operator-review/README.md) cover the C++ changes already on the branch. This pass adds none.

## What to look at first

[Paused dispatch and a root failure](../../screenshots/final-review/paused-failure-mobile.png) shows what happened, the affected build, its Retry and the two builds waiting on it. [After acknowledgement](../../screenshots/final-review/acknowledged-group.png), the alert clears and the failed and blocked counts remain. Acknowledgement records a review. Retry repeats a failed operation. Rebuild requests fresh work. The server still determines which actions are available.

| Page | User decision and order of information |
| --- | --- |
| Overview | Read health, progress, dispatch and the served publication together. Resolve failures first. Check active waves and runner capacity, then expand alphabetized repositories and inspect settled history. |
| Repository | Check supported progress, address root failures, then compare versions in the matrix. The legend and filter precede the grid. Dependencies, dependents and waves follow. Tag admission is scoped to the named repository. |
| Release | Check published versus supported targets, inspect outstanding reasons with their try, wave and timing, then review relations and history. Unsupported targets expand separately. |
| Build | Read current state, selected try and its recorded result, availability and reason. Choose a try, inspect positive duration intervals, timestamps, frozen inputs and packages. Current relations are labeled separately. |
| Wave | Read the cause, lifecycle, outcome and activity. Check problems, then move the sole playback cursor through the causal tree and runner activity. Follow retry and subwave links. External relations show present-day state. |
| Publication | Compare the selected operation with what is being served. Review problems and the plan or results, including retirements. Restore is secondary. Earlier and later publications lead into time-ordered publication and restore history. |

Details are collapsed. Live sections grow and shrink with their contents. History on small screens opens on demand.

## Findings and changes

| Finding | What changed | Before | After |
| --- | --- | --- | --- |
| The headline described the absence of an alert while showing a red dot | Direct failure, blocked and acknowledgement counts. Dispatch, activity, served publication, pending publication and connection state have separate labels. | [Overview](../../screenshots/operator-review/overview-390.png) | [Overview](../../screenshots/final-review/overview-390.png) |
| Selection competed with the problem | Retry-capable roots lead. Indented consequences have no independent Retry. Repeated reasons within the group appear once, long reasons expand, and selection follows the problem. Per-item and bulk acknowledgements share pending scopes. | [Failure](../../screenshots/operator-review/paused-failure-mobile.png) | [Failure](../../screenshots/final-review/paused-failure-mobile.png) · [Long reasons](../../screenshots/final-review/long-reasons.png) |
| Most mobile matrix columns could be irrelevant | Narrow views initially show columns with supported work when both kinds exist. Complete configuration is one tap away. Shared ordering uses numeric version and release labels descending, then architecture within distribution. Version and target remain in the cell's accessible name. | [Matrix](../../screenshots/operator-review/repository-390.png) | [Compact](../../screenshots/final-review/repository-390.png) · [All columns](../../screenshots/final-review/expanded-matrix.png) |
| Current success could obscure a selected failure | Current state stays above the historical result. Current actions disappear on historical tries. Recorded output membership distinguishes execution, publication and current availability. The compact selector leads with try and result. | [History](../../screenshots/operator-review/historical-try.png) | [History](../../screenshots/final-review/historical-try.png) · [305 tries](../../screenshots/final-review/hundreds-of-tries.png) |
| A running wave could have no executing job | Runner claims, pending jobs and blocks have distinct labels. The tree names target and state, includes the publishing intermediary and labels references to shared work. The cursor filters tries, changes, acknowledgements, publication nodes, retry links and occupied slots. No present-day estimate appears in playback. | [Playback](../../screenshots/operator-review/playback.png) | [Playback](../../screenshots/final-review/playback.png) · [Large wave](../../screenshots/final-review/retained-wave-768.png) |
| An operation could be mistaken for the entire feed | An operation lists its own changes and the full feed count separately. A restored publication can be current. Ordering and adjacent links use recorded times. Restore captures the confirmed point, date and output count, explains dispatch and feed-wide scope, and checks the point again before submission. | [Publication](../../screenshots/operator-review/publication-1440.png) | [Restored](../../screenshots/final-review/current-publication.png) · [Retirements](../../screenshots/final-review/retained-publication-390.png) · [Confirm](../../screenshots/final-review/restore-confirmation.png) |
| Submission can be rejected or its outcome can be lost | Requests have visible pending state and scoped duplicate prevention. Acceptance leaves the final result to the stream. Network loss freezes estimates and elapsed time, marks stale state and disables actions. | [Previous confirmation](../../screenshots/operator-review/restore-confirmation.png) | [Unknown outcome](../../screenshots/final-review/restore-unknown.png) · [Disconnect](../../screenshots/final-review/connection-lost.png) · [Failed publication](../../screenshots/final-review/publication-failed.png) |

## Independent walkthrough and limits

| Category | Observed behavior and evidence |
| --- | --- |
| Entity and navigation architecture | Started on Overview, expanded a repository, opened a cell, returned via the parent link, selected an old try and returned to the current one. Keyboard arrows and click navigation kept the address and selection in sync. Only Wave offered a time control. |
| Live interaction stability | Each browser run checked 18 page and width combinations during real fixture updates for a minute. Every anchor experienced both growth and shrinkage. The checks include exact row position, the element hit by the pointer and the active keyboard element. |
| Visual consistency | Inspected the light full pages and dark mobile views. Status text and glyphs supplement color. The selected failure remains red in both themes even with a published latest build. Long release and architecture labels wrap. |
| Information hierarchy | Retry is on the first mobile screen above group controls. Running activity and capacity precede history. The largest retained Wave initially put the entity label midway down 40 targets. The final view anchors it at the top and uses the available width on tablets. |
| Operational usability | Confirmed cancellation sent no POST. A changed selection during confirmation preserved the original target in the intercepted request. Simulated 409 and connection failure produced different feedback. No production action was submitted. |
| Mobile usability | Used native pointer, key and emulated touch input. Measured 44 px hit areas for matrix cells, parent navigation, expansion and playback buttons. Exercised 320 through 1440 px, including 600/601, 760/761 and 900/901. [Long names](../../screenshots/final-review/long-matrix.png) |
| Semantic correctness | Checked zero supported targets, pending publication, simultaneous pause and failure, acknowledgement, historical failure versus current publication, exact runner entry and exit, publication wait and completion, retries and the transition from wave end to present. [Zero support](../../screenshots/final-review/unsupported.png) · [Acknowledged failure](../../screenshots/final-review/acknowledged.png) |

The review covers Chrome on Linux, with emulated touch. Physical devices, other browsers and a separate human usability panel were outside the available environment. No numeric grade is assigned. The timeline has recorded event times and a last-activity bound. It cannot infer an independent timestamp for a scheduler scan that left no timed record. Playback uses the recorded events, with the full track as context. The end returns to the current view, where later retry links and acknowledgements may appear. Undated publications cannot establish chronological neighbors and are kept at the end of history. Distribution codenames sort by label because the catalog supplies no chronology for them.

## Transport and data scope

[HTTP measurements](transport-measurements.json) and [Chrome network accounting](browser-measurements.json) use a private, temporary MariaDB restore of the retained dump. No connection to production was required. The dump contains 289 publications and 1,879 attempts. During the local run the daemon added retirement-only plan №290 with 271 planned retirements. The last served publication was still №289, with 1,438 effective outputs. This explains the different operational state of the measured snapshots. The retained views show a local fixture including its clock and runner capacity. They do not describe the live service.

| Operation, bytes | At `7d20bac` raw / gzip | Revised raw / gzip |
| --- | ---: | ---: |
| First snapshot JSON | 2,357,024 / 367,382 | 2,358,174 / 367,541 |
| First complete SSE frame | 2,357,087 / 367,447 | 2,358,237 / 367,612 |
| All first-load resources, decoded / Chrome transferred | 2,504,926 / 509,163 | 2,509,080 / 519,418 |
| Overview, Repository, Release, current Build and current Publication navigation, each | 0 / 0 | 0 / 0 |
| Largest settled wave REST body | 3,665,665 / 524,338 | 3,665,665 / 524,338 |
| Second load of that piece, transferred | 0 | 0 |
| Reload snapshot JSON | 2,357,025 / 367,383 | 2,358,175 / 367,544 |
| Reload complete SSE frame | 2,357,089 / 367,449 | 2,358,239 / 367,616 |

Chrome counted 524,671 bytes including headers for the first settled Wave. Its next load came from cache with the same ETag and 0 transferred bytes. The browser test checks zero data requests on each current route, independently of asset transfer. Full resources include the font and static files. They are reported separately from compressed API bodies. The earlier [modeled largest running wave](../operator-review/snapshot.md) remains the basis for the unchanged running-wave transport budget. [Fixture checks](history.txt) rechecked row membership, immutability and flushed compression. The [full dump comparison](../operator-review/dump-verification.json) belongs to the prior gate.

## Accounting and reproducibility

[Line ledger](lines.json) and [source check](source-gate.txt) show **9,086 source lines plus 292 DDL lines = 9,378**, four below the ceiling. Generated bindings are 786 separately. This pass changes 315 production lines in each direction. The row projection no longer builds unused selection and output arrays. Shared rendering and target ordering replace duplicate work. The net test change is **+191** (+202 / −11). The whole PR is four production lines below main. The reference and captures are documentation.

[Build paths and hashes](builds.json) identify the unchanged GCC 16.2 binaries, updated dashboard assets and Chrome version. Both builds serve the canonical dashboard files. The full suites started at `1e7f961`. Final refinements concern frontend presentation and the browser assertions. The final browser runs use the assets at `f7e6912` and tests at `16a03cd`. The two builds use separate CTest directories.

### Local verification

Both configurations have passing results for all 43 distinct CTest checks. Only the affected browser check was rerun on the final dashboard. Each final browser pass includes a live minute on all six pages at 390, 768 and 1440 px, with simultaneous anchor checks in 18 tabs. Neither final run reported a dashboard runtime error.

| Configuration | Full run | Final browser | Anchor samples | Minimum growth / shrink events per anchor | Max movement | Pointer / focus kept | Playback instants |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |
| Release | [43/43 in 191.53 s](release-suite.txt) | [Passed in 97.81 s](release-browser.txt) | [1,386](release-browser.json) | 14 / 8 | 0 px | 18 / 18 | 43 |
| ASan and UBSan | [42/43 in 187.31 s](sanitized-suite.txt) | [Passed in 106.92 s](sanitized-browser.txt) | [972](sanitized-browser.json) | 8 / 6 | 0 px | 18 / 18 | 41 |

The full sanitizer run stopped its browser check on an exact minute. Chrome [omits zero seconds](minute.txt) from a local date input. The test now compares the represented instant and explicitly exercises a whole minute and the following second. A first correction checked the result before recording it in both [Release](release-test-order.txt) and [sanitizers](sanitized-test-order.txt). That ordering is fixed. With the final tests, the [concurrent sanitizer browser run](sanitized-fetch.txt) lost a local fetch submitting a simulated publication retry. There was no sanitizer diagnostic. The same test passed in a fresh isolated fixture. The cause of the fetch failure remains unconfirmed. No automatic resubmission was added.

The fixture supplies ten tries and two retries for boundary checks. Exact times vary with the run. The larger scenario adds 60 repositories and 300 waves, exercises a 305-try selector and spans 40 targets over two distributions. The retained fixture supplied 31 versions, 884 items and 290 publication records including the local plan. Native matrix clicks opened the expected build before and after expansion at each width. The revised reference also rendered all 18 light views.

Reproduce with the two build directories in [builds.json](builds.json). The sanitizer build used `ASAN_OPTIONS=detect_leaks=1` and `UBSAN_OPTIONS=halt_on_error=1:print_stacktrace=1`. Run `ctest --test-dir "$build" --output-on-failure -j3` for the suite or select `-R '^Y_WavesBrowser$'` for the native checks. `tests/waves_transport.py` takes the Release directory, an existing local dump and a fresh evidence directory. `tests/dashboard/reference.py` takes an output directory.

## Screenshot index

Each light capture covers the full page at its stated CSS width. The dark column shows the narrow viewport. Retained views use the private restore described above.

| Page | GitHubSim | GitHubSim | GitHubSim | Retained | Retained | Retained | Theme |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| Overview | [390](../../screenshots/final-review/overview-390.png) | [768](../../screenshots/final-review/overview-768.png) | [1440](../../screenshots/final-review/overview-1440.png) | [390](../../screenshots/final-review/retained-overview-390.png) | [768](../../screenshots/final-review/retained-overview-768.png) | [1440](../../screenshots/final-review/retained-overview-1440.png) | [Dark](../../screenshots/final-review/dark-overview.png) |
| Repository | [390](../../screenshots/final-review/repository-390.png) | [768](../../screenshots/final-review/repository-768.png) | [1440](../../screenshots/final-review/repository-1440.png) | [390](../../screenshots/final-review/retained-repository-390.png) | [768](../../screenshots/final-review/retained-repository-768.png) | [1440](../../screenshots/final-review/retained-repository-1440.png) | [Dark](../../screenshots/final-review/dark-repository.png) |
| Release | [390](../../screenshots/final-review/release-390.png) | [768](../../screenshots/final-review/release-768.png) | [1440](../../screenshots/final-review/release-1440.png) | [390](../../screenshots/final-review/retained-release-390.png) | [768](../../screenshots/final-review/retained-release-768.png) | [1440](../../screenshots/final-review/retained-release-1440.png) | [Dark](../../screenshots/final-review/dark-release.png) |
| Build | [390](../../screenshots/final-review/build-390.png) | [768](../../screenshots/final-review/build-768.png) | [1440](../../screenshots/final-review/build-1440.png) | [390](../../screenshots/final-review/retained-build-390.png) | [768](../../screenshots/final-review/retained-build-768.png) | [1440](../../screenshots/final-review/retained-build-1440.png) | [Dark](../../screenshots/final-review/dark-build.png) |
| Wave | [390](../../screenshots/final-review/wave-390.png) | [768](../../screenshots/final-review/wave-768.png) | [1440](../../screenshots/final-review/wave-1440.png) | [390](../../screenshots/final-review/retained-wave-390.png) | [768](../../screenshots/final-review/retained-wave-768.png) | [1440](../../screenshots/final-review/retained-wave-1440.png) | [Dark](../../screenshots/final-review/dark-wave.png) |
| Publication | [390](../../screenshots/final-review/publication-390.png) | [768](../../screenshots/final-review/publication-768.png) | [1440](../../screenshots/final-review/publication-1440.png) | [390](../../screenshots/final-review/retained-publication-390.png) | [768](../../screenshots/final-review/retained-publication-768.png) | [1440](../../screenshots/final-review/retained-publication-1440.png) | [Dark](../../screenshots/final-review/dark-publication.png) |

### Targeted states

- **Attention and dispatch** · [paused failure mobile](../../screenshots/final-review/paused-failure-mobile.png) · [paused failure](../../screenshots/final-review/paused-failure.png) · [acknowledged](../../screenshots/final-review/acknowledged.png) · [acknowledged group](../../screenshots/final-review/acknowledged-group.png)
- **Configuration and connectivity** · [long reasons](../../screenshots/final-review/long-reasons.png) · [connection lost](../../screenshots/final-review/connection-lost.png) · [unsupported](../../screenshots/final-review/unsupported.png) · [expanded matrix](../../screenshots/final-review/expanded-matrix.png)
- **Investigation** · [long matrix](../../screenshots/final-review/long-matrix.png) · [historical try](../../screenshots/final-review/historical-try.png) · [hundreds of tries](../../screenshots/final-review/hundreds-of-tries.png) · [playback](../../screenshots/final-review/playback.png)
- **Publication and restore** · [publication failed](../../screenshots/final-review/publication-failed.png) · [current publication](../../screenshots/final-review/current-publication.png) · [restore confirmation](../../screenshots/final-review/restore-confirmation.png) · [restore unknown](../../screenshots/final-review/restore-unknown.png)
