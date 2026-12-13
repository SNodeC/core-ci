# Learning core-ci in a separate window

**Review build** [a7e874e](https://github.com/SNodeC/core-ci/commit/a7e874ea429476ea221c0316694feac632e91bcd) · 13 December 2026

[Qualification results](#qualification) · [Window behavior](#two-independent-workspaces) · [Matrix measurements](#target-alignment) · [Assessment](#assessment)

Try this first. Open Help, type **lab** in Contents and choose **Investigate a failure**. Fail Library and acknowledge it. Both consumers still need Library. Now publish 2.4.1. Editor accepts it, but Viewer needs exactly 2.4.0. That one difference explains why Viewer remains blocked.

![The acknowledged, superseded failure stays in view beside the new version. Only Editor can use the new one.](images/lab-failure-768.png)

## Two independent workspaces

Help opens one named, top-level browser context. The browser chooses a window or a tab. Arrange windows side by side or switch tabs. A browser that blocks the new window gets an explicit message. The guide uses the same bundled page and assets at `/?guide`. Only dashboard startup binds the operational Timeline, subscribes to events and schedules dashboard updates.

The test followed the new browser target, verified its opener and top-level identity, then checked that repeated Help activation reused the same target and document. Closing the dashboard left the reader usable. Close and Escape dismissed the reader. A new activation reopened the appropriate chapter.

- The six [Overview](images/guide-overview-390.png), [Repository](images/guide-repository-390.png), [Release](images/guide-release-390.png), [Build](images/guide-build-390.png), [Wave](images/guide-wave-390.png) and [Publication](images/guide-publication-390.png) links here show the phone entry points. All six were exercised at 390, 768 and 1440 CSS px.
- The reader kept its 1100 × 480 viewport, 72 px reading offset and selected example while the dashboard changed entities. Browser Back and Forward left the guide alone. Two Help activations followed by one guide Back restored that exact place. The topic request uses a fragment that cannot accidentally scroll to a matching HTML ID.
- [Search](images/guide-search-768.png), chapter navigation, 114 internal links, glossary anchors and examples stayed local. The driver checked network events, resource timing, the absence of an event source, snapshot and row store, and the dashboard address. Opening a document can load static assets. It made **zero scheduler requests and zero SSE subscriptions**. The exercises and local navigation added zero requests.
- A keyboard End in the reader left Wave time alone. The real Wave controls still stepped and ran. The live test checked Try changes, a disconnect and recovery, then chapter, focus and scroll during a minute of live activity. Compare the [guide clock](images/guide-with-playback.png) with the [dashboard cursor](images/playback.png).
- At narrow widths Contents and Reading share the space. Native emulated taps checked 44 px hit areas and restored a 212 px reading offset. Additional widths covered 320, 375, 600, 601, 685, 686, 760 and 901 px. The reduced-motion run verified a zero-duration cursor transition. The guide’s measured ledger and track deviation was 0 px.

## What the eight labs teach

| Experiment | Observation to look for |
|---|---|
| [Choose a Try](images/guide-example-tries-390.png) | Wave 7 failed. Wave 8 built the artifact with the same revision. Returning to Try 1 still shows the failure. |
| [Trace a frozen input](images/lab-binding-768.png) | Select Library to highlight Editor. Publishing Ink r2 creates a conflict until Library refreshes. Compare Editor’s two frozen input sets after the refresh. |
| [Change the feed](images/lab-feed-768.png) | Start with Library and Tools. Add Editor and retire Tools, then restore №12. Repeat without retirement and all three are served after publication. Restoring leaves dispatch paused. |
| [Overlap two Waves](images/lab-overlap-768.png) | Publish B first. Editor still needs A. When both are ready, one execution belongs to two Waves. Remove the B dependency and only Wave 4 owns the execution. |
| [Change runner capacity](images/lab-parallel-1440.png) | One, two and three runners take **7, 5 and 5 steps**. A third runner cannot make Editor ready before both inputs reach the feed. Try pausing dispatch with jobs already sent. |
| [Follow a failure](images/lab-failure-768.png) | Compare acknowledgement, publishing a newer eligible version, retrying the same inputs and rebuilding a published revision. The retry preserves r1. The rebuild advances to r2. |
| [Inspect recorded time](images/lab-time-768.png) | Five recorded positions cover eight minutes. The two-minute wait, three-minute build and three minutes to the feed have proportional widths. Step or play, pause, reset and revisit the recorded states. |
| [Read a target matrix](images/guide-example-symbols-390.png) | Inspect nine combinations. Seven count toward coverage. Unsupported and absent combinations have different explanations. |

![Two runners can execute ready inputs in parallel. The writer and consumer still have prerequisites.](images/lab-parallel-1440.png)

The capacity exercise computes eligibility and occupancy for two independent inputs, one consumer and a writer. It assumes three dispatch slots, equal job lengths, immediate batches and the displayed claim order. [The completed run](images/lab-capacity-390.png) makes the idle intervals visible. It cannot predict production duration. The dependency, overlap, failure and feed exercises let a choice change the result. The Try comparison, symbols and recorded timeline deliberately inspect fixed facts. A different playback speed cannot change an outcome.

<details>
<summary>Chapter-by-chapter review · 25 chapters and 21 figures</summary>

These captures show the opening view of every chapter at 768 px in dark mode. The same chapters were checked at 390 and 1440 px in light mode.

| Chapter | Reader’s question and review finding |
|---|---|
| [From tag to package](images/chapter-g-intro-768.png) | Who makes each decision? The return path for reports is separate from the path that serves files. |
| [Targets](images/chapter-g-targets-768.png) | Which combinations count? The diagram follows one release into separate Builds. |
| [Tries](images/chapter-g-tries-768.png) | Why are two results valid? One Build keeps both attempts. |
| [Dependencies](images/chapter-g-inputs-768.png) | Why wait for Library? The diagram exposes both routes to Ink. |
| [Availability](images/chapter-g-availability-768.png) | Which output can someone install now? Membership changes independently of history. |
| [Causality](images/chapter-g-causes-768.png) | Did Editor run twice? Both arrows can lead to one execution. |
| [Overview](images/chapter-g-overview-768.png) | Where should a shift begin? Check connection, intervention, occupancy and the current feed. |
| [Repository](images/chapter-g-repository-768.png) | Which version covers more targets? Bars show proportions and the numbers retain absolute scale. |
| [Release](images/chapter-g-release-768.png) | What remains? Four targets await publication and one is building. The text links to present availability. |
| [Build](images/chapter-g-build-768.png) | How can a failed Try belong to a published Build? Current state and the selected execution answer different questions. |
| [Wave](images/chapter-g-wave-768.png) | Where did work go? The reader can follow causal branches and retry handoffs. Settlement can include failure. |
| [Publication](images/chapter-g-publication-768.png) | Why does one added build leave two outputs? The illustration includes the retirement and the unchanged member. |
| [Admission](images/chapter-g-admission-768.png) | What stays pinned? Source and declaration have distinct identities. |
| [Scheduling](images/chapter-g-runners-768.png) | Why is a slot occupied before execution? The lab separates dispatch, claim and publication. |
| [Failure](images/chapter-g-failure-768.png) | Which cause should I investigate? Start at the producer and inspect each consumer’s constraints. |
| [Retry or rebuild](images/chapter-g-retry-768.png) | Which action changes the revision? The example follows three attempts. |
| [Alert review](images/chapter-g-review-768.png) | Why did an alert disappear? Acknowledgement can overlap supersession. |
| [Pause and reconcile](images/chapter-g-pause-768.png) | What can continue during a pause? Already dispatched work can still finish. |
| [Publication delays](images/chapter-g-writer-768.png) | What is waiting for the writer? A batch can group independent outputs. |
| [Restore](images/chapter-g-restore-768.png) | What changes across the feed? Compare the retained point, current availability and dispatch state. |
| [Playback](images/chapter-g-playback-768.png) | When was the output available? The cursor distinguishes execution from publication. |
| [Symbols](images/chapter-g-symbols-768.png) | What does the glyph mean? Text accompanies colors and the selected segment. |
| [Controls](images/chapter-g-controls-768.png) | Which window receives a shortcut? Guide and dashboard controls are separate. |
| [Common questions](images/chapter-g-questions-768.png) | What should I inspect next? Short answers lead back to the relevant facts. |
| [Glossary](images/chapter-g-glossary-768.png) | Where can I check a term? Expand one definition and follow its worked example. |

</details>

## Target alignment

The old tables sized themselves from their own text. Shorter headings changed the position of every square that followed. A common label column and a fixed distance between neighboring centers now apply across comparable matrices. Column labels still come from each actual target. The same position in two different distributions does **not** imply the same architecture.

[Measured positions and dimensions](results/matrices.json) cover 74 rendered tables across 15 page/width combinations. At each width there were 300 Repository, 25 Release and 37 Publication entries. Across all widths that gives 1,810 observations. Tests compared corresponding centers across separate tables, measured the actual heading text with a DOM range, checked vertical centers, square dimensions, row heights and spacing, and followed the target identity into the Build address.

| CSS width | Collection | First center x | Pitch | Square | Horizontal gap | Row height | Largest deviation |
|---|---|---:|---:|---:|---:|---:|---:|
| 390 | All three | 146 | 54 | 44 | 10 | 50 | 0.008 |
| 768 | All three | 154.58 | 54 | 44 | 10 | 50 | 0.008 |
| 900 | All three | 156 | 54 | 44 | 10 | 50 | 0.008 |
| 901 and 1440 | Repository | 141 | 24 | 18 | 6 | 24.84 | 0.141 |
| 901 and 1440 | Release and Publication | 167 | 76 | 18 | 58 | 24.84 | 0.141 |

Vertical gaps measured 6 px on narrow layouts and 6.84 px on desktop. The tolerance was one CSS pixel. The availability tables give horizontal headings more room than the rotated Repository headings. [Repository](images/aligned-repository-1440.png) · [Release at 390](images/aligned-release-390.png), [768](images/aligned-release-768.png) and [1440](images/aligned-release-1440.png) · [Publication](images/aligned-publication-1440.png)

<img src="images/aligned-release-390.png" width="325" alt="Debian and Fedora share the same first and second column centers."> <img src="images/default-wave6-390.png" width="325" alt="The recorded Wave 6 example groups the five unfinished targets above the Debian matrix.">

The left image comes from a private restored database. The right uses the [recorded Wave 6 timings](../../../../tests/dashboard/wave6.json) projected in an isolated browser. At that instant 20 of 25 targets had reached publication. Only the unfinished distribution opened. A separate sparse-data check removed one combination and marked another unsupported. It required both distinct representations. Native matrix clicks after load and after expansion reached Builds at all three primary widths.

## Qualification

The [reproduction instructions](../../../../tests/dashboard/README.md) cover the two builds, GitHubSim, browser and retained-data commands. These runs used GCC 16.2, CMake 4.4.5, Ninja, MariaDB 11.8.10, Python 3.14.11, Node 24.24 and headless Chrome 159.0.8154.58. Both builds enabled `CORECI_WITH_SNODEC`. The first local link selected an incompatible auth archive and failed at `getSocketAddress`. Explicitly setting `snodec-auth_DIR` to the existing SNode.C 5-compatible package resolved discovery. Both builds used that same package. No package was installed.

| Final run | Suite | Browser evidence |
|---|---|---|
| Release 1 | [43/43](results/release-1.txt) | [Live report](results/release-1.json) |
| Release 2 | [43/43](results/release-2.txt) | [Live report](results/release-2.json) |
| Debug with ASan and UBSan | [43/43](results/sanitizer.txt) | [Live report](results/sanitizer.json) |

Each final run used `ctest -j3 --output-on-failure`. The sanitizer build used `-fsanitize=address,undefined -fno-omit-frame-pointer`, leak detection and UBSan halt-on-error with stack traces. Earlier [Release](results/preliminary-release.txt) and [sanitizer](results/preliminary-sanitizer.txt) passes overlapped the last reader and driver corrections and are excluded from the final gate.

- **Live.** The six pages at 390, 768 and 1440 px kept the interaction anchor at 0 px movement through growth and shrinkage. Pointer identity and keyboard focus held. The live reports include stream counts, network failures, paused dispatch, failed writer recovery, restoration confirmation, retry history and frozen inputs. The playback probe made 100 button and key visits across 25 distinct timestamps. A separate boundary check covered 41 instants.
- **Retained.** [Database coverage](results/dump-verification.json) compares stored rows with the snapshot and all four pieces, using an isolated schema 25 fixture upgraded to 26. The epoch and both recorded retry roots survived. The [browser report](results/browser-measurements.json) includes guide tests, historical handoffs, matrix clicks, navigation and cache counters. Its 38 row checks covered 3,722 observations. [Collection sizes](results/collections.json), [explicit selection with 100 consequences](results/selection.json) and [design reference](results/reference.json) are separate checks. Large synthetic projections never supplied daemon commands.
- **Transport.** The [measured gzip stream and response](results/transport-measurements.json) put the resting snapshot at 2,367,992 raw and 368,627 compressed bytes. Modeling the largest Wave as running gave 5,751,405 and 844,189 bytes. The largest settled piece was 3,665,665 and 524,338 bytes. The gzip budgets are 1,000,000 and 5,000,000 bytes respectively. Current entity navigation transferred zero data bytes. First opening Wave 1 transferred 524,671 bytes including headers. A second load received the immutable piece from browser cache with zero network bytes. The live history suite checked reconstruction, byte stability and conditional delivery.

### What failed during qualification

1. **The listener diagnostic contained binary data.** Strict UTF-8 decoding of the complete 46,116-byte daemon log fails at byte offset 549 on line 4. The HTTP redirect listener logged a rejected method containing byte `D7` followed by ASCII backslash `5C`. That second byte cannot complete the first. Later records include five expected address-in-use diagnostics. The failure survives after the file closes, ruling out an unfinished final character as its explanation. The request resembles TLS traffic. Its sender is unknown. The polling helper handled the decoding exception as a transient value error, obscuring the successful bind diagnostics.
2. **Lossless reading.** The [fixture](../../../../tests/dashboard/fixture.py) now uses UTF-8 with surrogate escape. Re-encoding reproduced every byte of the completed log, SHA-256 `9b14507e6cd33a8ea796cd55ecdb9dba5f2fcfcfce6251b04aeb17258671da47`. All five bind messages were visible. No sanitizer signature was present in that file. [Listener recovery](../../../../tests/scheduler_http.py) also exercises embedded malformed bytes, a split multibyte write, its completion and four sanitizer markers. Raw request logs stay private.
3. **Geometry and reading position.** A first mobile layout split a four-architecture row and hid a sparse combination. A 54 px pitch fits all four in that fixture. Another run found a 16 px native anchor scroll on repeated Help activation. Sending the topic independently of the HTML ID restored the previous 72 px position in one Back step.
4. **Window lifecycle.** One retained run timed out at the original 75-second limit after the tablet exercises. The [two Release traces](results/close-order.txt) demonstrate that a script-closed target can detach before the mouse reply. The driver accepts that order only for closing input and independently requires target disappearance. Other detached commands fail. The earlier timeout had no equivalent trace, so its exact cause is unconfirmed. The full retained run passed within the unchanged limit. No action was automatically retried. The [earlier connection incident](../corrective-review/README.md) also remains unassigned.

### Accounting and boundaries

The [starting gate](results/source-before.txt) reproduced **10,331 / 10,398**. The [final gate](results/source-final.txt) gives **10,324 / 10,398**. The checker asserts agreement with SPEC and rejects unexplained dashboard assets. It counts every shipped teaching example.

| Counted category | Lines |
|---|---:|
| C++ and headers | 7,459 |
| JavaScript, including lab behavior | 1,633 |
| HTML, including the manual and inline vector diagrams | 450 |
| CSS, including illustration styles | 393 |
| Python row generator | 97 |
| DDL | 292 |

Generated bindings account for 786 additional reported lines. Only the existing font binary and licence are outside the dashboard source count. Compared with `8c65355`, production changed by +58/−65 and executable tests by +246/−122. The checkout has 7,791 test source lines across C++, headers, Python, shell, CJS and MJS. These totals exclude reports, fixtures and documentation from test code. Against remote main, the complete labs feature adds 526 net production lines, including 137 HTML and 83 CSS lines.

This is local core-ci qualification. It covers Chrome with emulated viewports and touch, not physical devices or other browsers. No local GitHub workflow files were available for actionlint. No private dump, credentials or raw request logs ship with the evidence. No C++ implementation, scheduler, schema, package behavior or release metadata changed during this pass. The branch already contained the owner’s v2.3.2 version commit.

## Assessment

These are reviewer-facing self-assessments for the tested scope. Independent acceptance remains with the owner.

| Category | Grade | Evidence behind the assessment |
|---|---:|---|
| Information hierarchy | 1 | A reader can inspect unfinished targets first, or learn about them in a separate workspace. |
| Compactness and scalability | 1 | One guide document is reused. Settled coverage stays grouped. Scale cases include 305 Tries, 300 extra Waves, 200 planned builds and 240 artifacts. |
| Operational state semantics | 1 | [A past failed Try](images/dark-build.png) remains distinct from the current Build. [Writer failure](images/publication-failed.png) and [restore confirmation](images/restore-confirmation.png) have separate scopes. |
| Navigation and access to facts | 1 | Exact Build addresses, recorded handoffs, local guide history and repeated contextual jumps survived real input. |
| Responsive layout and visual consistency | 1 | Comparable tables stay within 0.141 px. The [expanded matrix](images/expanded-matrix.png) and the narrow guide use the available width without sacrificing touch targets. |
| Live interaction and viewport stability | 1 | All 18 live page and width combinations preserved the anchor, pointer and focus. Reconnection and playback left the reader independent. |
| Architectural simplicity and source economy | 1 | Native window management replaced custom docking, dragging and resizing. Startup selects one role. The corrections remove seven net production lines. |

**User Guide educational quality — 1.** A new operator can trace one release from admission to availability and try alternative decisions safely. An experienced operator can jump to a narrow question, compare the consequences and return to the same explanation. Directional diagrams, symbols, text and measurable changes make the result understandable in either theme. The labs explain their assumptions and separate fixed historical examples from experiments whose outcomes depend on the reader’s choices.
