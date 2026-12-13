# What needs my attention?

Open Overview on the retained data. You’ll see 78 failed targets and one blocked target. Do you have 79 jobs to fix? **No.** Each has a newer published version on that target. The 49 acknowledgements are part of those 79. The failed jobs still count as failed. The pending writer on this screen belongs to the local test fixture.

That’s the starting point for this revision. An operator should be able to decide what to do next, then follow the evidence down to a single Try. If you’re learning how the pieces fit together, you can leave the guide open while you follow that trail.

[Draft PR #125](https://github.com/SNodeC/core-ci/pull/125) · [Design reference](../../entity-pages-reference.html) · [Proposed SPEC amendment](proposed-spec.py) · [All measurements](comparisons.csv)

## Take a walk through the dashboard

| Where you are | What to look for |
|---|---|
| Overview | [A paused system with an active problem](../../screenshots/operator-first/paused-failure-mobile.png) keeps Retry next to the root cause. When the list grows beyond ten repositories, work in progress, running Waves and problems needing intervention stay visible. [Find a settled repository](../../screenshots/operator-first/found-359.png) by name or [show them all](../../screenshots/operator-first/settled-360.png). A repository under inspection stays in place. Busy runners have individual rows. Idle capacity is a count. |
| Repository | Start with the highest version number. Its admission date and availability are separate facts. Compare earlier versions or open any distribution for the full version × target comparison. In the [earlier view](../../screenshots/operator-first/129e942-repository-390.png) a completed comparison opened before you chose one. [Now](../../screenshots/operator-first/default-repository-390.png) you can see which distributions have gaps first. |
| Release | In the [2.3.1 example](../../screenshots/operator-first/default-wave6-390.png), 20 of 25 reached publication. Debian sid riscv64 is building. The armhf builds on trixie, sid and forky and the riscv64 build on forky await publication. Try 1 and Wave №6 apply to all 25. One Debian matrix shows twelve cells. Open the other four groups to reach all 25 distinct Builds. A dash means unsupported. A dot marks a missing combination. Check Build for present availability. |
| Build | [Try 3 failed](../../screenshots/operator-first/historical-try.png) even though a later Try reached publication. Read the selected result first, then inspect the timing or open a frozen producer group to trace its revision and output. A [305-Try selector](../../screenshots/operator-first/hundreds-of-tries.png) keeps the result in view. Current relations are labelled separately. |
| Wave | Compare the [old tree](../../screenshots/operator-first/129e942-wave-768.png) with the [new starting point](../../screenshots/operator-first/default-wave-768.png). The triangle opens or closes the targets and descendants together. A dot ends a path. The ratio and direct branch count have separate columns. Paths to live work open by default. Explicit choices take precedence, and Needs attention remains outside the tree. |
| Publication | [№202](../../screenshots/operator-first/default-publication-390.png) succeeded. None of the 37 individual outcomes were available in that record. Four release summaries show unknown numerators. [Open one](../../screenshots/operator-first/operation-expanded.png) to inspect its builds. A plan, its results and the entire current feed have different scopes. [A failed operation](../../screenshots/operator-first/publication-failed.png) has its own Retry. [Restore](../../screenshots/operator-first/restore-confirmation.png) still asks you to confirm the exact point and feed-wide effect. |

**One failure, 100 blocked targets.** The [browser projection](selection.json) shows one root row and a consequence count. Expanding it selects nothing. Selecting one item and folding the group keeps that item in Review selection. Explicit group selection then lists 101 states. Changing one recorded state removes that selection and leaves the other 100 intact. No simulated ID was sent to the daemon.

**A settled Wave with unsuccessful work.** Wave №1 reached 170 of 173 published. Tries 1755 and 1817 failed and handed work to retry Waves №4 and №3 respectively. Both retry Waves settled with one published target each. Try 1783 is the remaining failure, superseded today. Its two causal references belong to one execution. The [four grey × cells](../../screenshots/operator-first/past-failures.png) therefore represent three failed Tries. They still link to the original attempts. Review status comes from the matching recorded state. An unrelated later Try cannot supply it.

Step back from the end. The recorded totals move from one failure and two handoffs to [two failures and one handoff](../../screenshots/operator-first/first-handoff.png), then three failures and no handoffs. Step forward to see the same changes in reverse. The 170 publications stay constant. The present-day supersession disappears in playback. [The actual instants and links](retained.json) are under `retained.handoffs`. Each simulator run also visited 25 distinct timestamps by button and keyboard in both directions, including changes between claim and completion.

## Read while you work

There is one Help button. Click it on Release and read about target coverage. Follow the link about availability. Visit a Build, change Try, or use browser Back. You keep your place in the guide. Click Help again to jump to Build, then use the guide’s Back button to return to the explanation you were reading. Only an explicit close dismisses the reader.

Chrome opened all six chapters at three widths. It visited all 25 chapters, checked all 105 cross-links, used [search](../../screenshots/operator-first/guide-search-390.png), opened a glossary definition with Enter and exercised seven examples. The extra link explains why reaching publication does not guarantee a package remains in the feed. Examples left the snapshot, row tables, selection, pending actions and dashboard address unchanged. Guide navigation made zero requests.

The desktop test dragged and resized the reader to 400 × 515 px. It held the example choice, controls, geometry and reading position at 72 px across the route sequence, including browser Back and Forward. Activating Help twice at the destination took just one guide Back to return. The mobile check moved the guide and restored a reading offset of 316 px. The [playback check](../../screenshots/operator-first/guide-with-playback.png) used End in the guide and then advanced the actual Wave. The [connection test](../../screenshots/operator-first/connection-lost.png) kept the reader open through loss and recovery.

Try the [symbol matrix](../../screenshots/operator-first/guide-example-symbols-390.png), [failure](../../screenshots/operator-first/guide-example-failure-390.png), [shared work](../../screenshots/operator-first/guide-example-causes-390.png), [Tries](../../screenshots/operator-first/guide-example-tries-390.png), [availability](../../screenshots/operator-first/guide-example-availability-390.png), [restore](../../screenshots/operator-first/guide-example-restore-390.png) and [playback](../../screenshots/operator-first/guide-example-playback-390.png) examples.

## Screenshots

The pairs show the first 840 CSS pixels at the same width. Before images come from the [main comparison](../grouped-collections/README.md). After images are fresh captures. The 2.3.1 sample replays [recorded timestamps](../../../../tests/dashboard/wave6.json) in an isolated tab because that release postdates the dump.

| View | 390 px | 768 px | 1440 px | Dark | Help |
|---|---|---|---|---|---|
| Overview | [before](../../screenshots/grouped-collections/before-overview-390.png) · [after](../../screenshots/operator-first/default-overview-390.png) | [before](../../screenshots/grouped-collections/before-overview-768.png) · [after](../../screenshots/operator-first/default-overview-768.png) | [before](../../screenshots/grouped-collections/before-overview-1440.png) · [after](../../screenshots/operator-first/default-overview-1440.png) | [768](../../screenshots/operator-first/dark-overview-768.png) | [390](../../screenshots/operator-first/guide-overview-390.png) |
| Repository | [before](../../screenshots/grouped-collections/before-repository-390.png) · [after](../../screenshots/operator-first/default-repository-390.png) | [before](../../screenshots/grouped-collections/before-repository-768.png) · [after](../../screenshots/operator-first/default-repository-768.png) | [before](../../screenshots/grouped-collections/before-repository-1440.png) · [after](../../screenshots/operator-first/default-repository-1440.png) | [768](../../screenshots/operator-first/dark-repository-768.png) | [390](../../screenshots/operator-first/guide-repository-390.png) |
| Release | [before](../../screenshots/grouped-collections/before-release-390.png) · [after](../../screenshots/operator-first/default-release-390.png) | [before](../../screenshots/grouped-collections/before-release-768.png) · [after](../../screenshots/operator-first/default-release-768.png) | [before](../../screenshots/grouped-collections/before-release-1440.png) · [after](../../screenshots/operator-first/default-release-1440.png) | [768](../../screenshots/operator-first/dark-release-768.png) | [390](../../screenshots/operator-first/guide-release-390.png) |
| 2.3.1 | [before](../../screenshots/grouped-collections/before-wave6-390.png) · [after](../../screenshots/operator-first/default-wave6-390.png) | [before](../../screenshots/grouped-collections/before-wave6-768.png) · [after](../../screenshots/operator-first/default-wave6-768.png) | [before](../../screenshots/grouped-collections/before-wave6-1440.png) · [after](../../screenshots/operator-first/default-wave6-1440.png) | — | — |
| Build | [before](../../screenshots/grouped-collections/before-build-390.png) · [after](../../screenshots/operator-first/default-build-390.png) | [before](../../screenshots/grouped-collections/before-build-768.png) · [after](../../screenshots/operator-first/default-build-768.png) | [before](../../screenshots/grouped-collections/before-build-1440.png) · [after](../../screenshots/operator-first/default-build-1440.png) | [768](../../screenshots/operator-first/dark-build-768.png) | [390](../../screenshots/operator-first/guide-build-390.png) |
| Wave | [before](../../screenshots/grouped-collections/before-wave-390.png) · [after](../../screenshots/operator-first/default-wave-390.png) | [before](../../screenshots/grouped-collections/before-wave-768.png) · [after](../../screenshots/operator-first/default-wave-768.png) | [before](../../screenshots/grouped-collections/before-wave-1440.png) · [after](../../screenshots/operator-first/default-wave-1440.png) | [768](../../screenshots/operator-first/dark-wave-768.png) | [390](../../screenshots/operator-first/guide-wave-390.png) |
| Publication | [before](../../screenshots/grouped-collections/before-publication-390.png) · [after](../../screenshots/operator-first/default-publication-390.png) | [before](../../screenshots/grouped-collections/before-publication-768.png) · [after](../../screenshots/operator-first/default-publication-768.png) | [before](../../screenshots/grouped-collections/before-publication-1440.png) · [after](../../screenshots/operator-first/default-publication-1440.png) | [768](../../screenshots/operator-first/dark-publication-768.png) | [390](../../screenshots/operator-first/guide-publication-390.png) |

[All captures](../../screenshots/operator-first/) · [Open versions](../../screenshots/operator-first/expanded-768.png) · [Open comparison](../../screenshots/operator-first/expanded-matrix.png) · [Long names](../../screenshots/operator-first/long-matrix.png) · [Acknowledged](../../screenshots/operator-first/acknowledged-replacement.png) · [Blocked and superseded](../../screenshots/operator-first/blocked-replacement.png) · [Dark reader](../../screenshots/operator-first/reader-wave-768.png)

## What changed at the same width?

Chrome 159.0.8154.58 on Linux used the same private MariaDB restore and local server for all four sets of dashboard assets. The [comparison](../../../../tests/dashboard/compare.mjs) reads old assets from Git in memory. It stops the stream for these measurements, resets earlier explicit disclosure preferences between widths and uses 840 px viewports. The seeded local retirement plan adds one attempt and publication to the dump. The browser sees 6 repositories, 31 releases, 40 targets, 884 items, 1,880 attempts, 4 Waves and 290 publications.

Each cell below gives the default content section height in CSS pixels at **390 / 768 / 1440**. The headline, controls outside that section, relations and history are separate. The [CSV](comparisons.csv) contains whole page heights as well.

| Content | [Main](260e7bc.json) | [Grouping](bbc8aa8.json) | [Guide](129e942.json) | [Final assets](451ddff.json) |
|---|---|---|---|---|
| Overview | 571 / 307 / 223 | 571 / 307 / 223 | 571 / 307 / 223 | 571 / 307 / 223 |
| Repository | 5089 / 2258 / 490 | 2391 / 1693 / 623 | 2391 / 1693 / 623 | 698 / 434 / 341 |
| Release | 3668 / 1169 / 819 | 291 / 291 / 221 | 291 / 291 / 221 | 511 / 291 / 221 |
| Build | 958 / 888 / 564 | 485 / 415 / 337 | 485 / 415 / 337 | 485 / 415 / 337 |
| Wave | 17181 / 13485 / 7314 | 1873 / 1765 / 1088 | 1873 / 1765 / 1088 | 297 / 297 / 140 |
| Publication | 3826 / 1724 / 1206 | 247 / 247 / 191 | 247 / 247 / 191 | 423 / 247 / 191 |

A settled Repository now opens 71% shorter on mobile. No completed distribution opens automatically. The tradeoff on small screens is deliberate. Release and Publication use the same second line for results across each collection, so names, progress tracks and numbers keep their space even when a group contains failures or missing results. The partial release shows the five unfinished targets above the fold at all three widths. [The separate replay walk](collections.json) includes the 2.3.1 heights.

### Visibility and rendering cost

The following observations use 390 px for individual pages and 1440 px for the enlarged Overview. The two sides are the guide revision and the final dashboard. Each arrow compares the same route. Timings are milliseconds.

| Surface | Rows and cells | Groups | Matrix cells | Main elements | Hidden elements | Initial render | Update median |
|---|---|---|---|---|---|---|---|
| Overview | 7 → 7 | 2 → 8 | 0 → 0 | 405 → 297 | 260 → 149 | 9.6 → 6.6 | 1.4 → 1.9 |
| Repository | 180 → 1 | 9 → 10 | 144 → 0 | 3755 → 330 | 3168 → 186 | 35.3 → 4.1 | 6.9 → 1 |
| Release | 0 → 0 | 9 → 9 | 0 → 0 | 1215 → 296 | 1142 → 188 | 17.4 → 6 | 2.3 → 1.9 |
| Build | 0 → 0 | 6 → 6 | 0 → 0 | 479 → 348 | 408 → 267 | 7.8 → 6.3 | 1.8 → 0.9 |
| Wave | 45 → 1 | 27 → 6 | 13 → 0 | 9674 → 2460 | 8982 → 2113 | 93.5 → 44.7 | 17 → 6.8 |
| Publication | 0 → 0 | 7 → 7 | 0 → 0 | 7344 → 546 | 7275 → 457 | 85.1 → 8.3 | 9.3 → 1.9 |
| Repositories-60 | 61 → 1 | 2 → 2 | 0 → 0 | 1503 → 429 | 548 → 377 | 8.9 → 2.8 | 2.5 → 1.9 |
| Repositories-360 | 361 → 1 | 2 → 2 | 0 → 0 | 6303 → 429 | 848 → 377 | 41.7 → 2 | 11.4 → 1.3 |

Visibility counts use Chrome’s rendered boxes within main, including content below the fold. “Rows and cells” counts matching row, lane, branch, repository, version, failure and cell elements. Matrix rows and cells can both match. These are screen elements, never a count of unique jobs. Groups count visible disclosure summaries. A zero in the first column can mean the page consists of summaries and the selected result. Matrix cells count only direct targets inside matrices. The main revision used a different representation for some targets. Blank fields in the CSV mean there was no matching control or track.

The previous implementation built every target even behind closed disclosures. The existing keyed renderer now creates detail rows when requested. A closed branch retains the causal structure so its paths can reflect outstanding descendants. The cost is visible in the remaining hidden elements. There is no second store, generic virtualization layer or new cache.

“Initial” rebuilds content and history from loaded data and forces layout. “Update” is the median of five timestamp updates and layouts. This measures presentation costs separately from discovery, network, decoding and row reconstruction. The CSV also records synchronous disclosure and collapse times for the first available closed control, plus JavaScript heap bytes after garbage collection. The selected control can differ between revisions. The heap covers the whole tab and previously loaded pieces. It is not a per-view allocation. The individual JSON files retain the five samples and control context. Treat single-run timings as observations subject to host load.

The 60 and 360 repository cases add browser-only settled repositories with one target each. At 360, typing a name displayed the one match. Showing all 360 and returning to the match took [93.38 and 49.71 ms](interaction.json) through native click dispatch and two frame callbacks, including browser automation overhead. These stress cases exercise row cardinality. They do not model hundreds of independent production histories.

## Geometry and interaction

The [geometry probes](geometry.json), [retained walk](retained.json) and three live runs below contributed **143 sets of measurements**. [Maximum deviations](alignment.json) were 0 px for the measured label starts, disclosure origins, number column ends, table cell edges and track starts, ends and widths. The largest vertical centre difference was 0.0078125 CSS px. Default peer heights matched. Coverage rows were 30 px at 1440, 44 px at 768 and two 44 px lines at 390. The reader’s example grid kept equal row heights and its seven supported cells matched seven segments.

The [digit changes](digits.json) covered 9 → 10, 99 → 100 and 999 → 1000 of 1000 at widths 320, 375, 390, 600, 601, 760, 761, 768, 900, 901, 1100 and 1440. Two projected runner durations changed independently. No neighboring track, label or number edge moved. These deterministic changes use the normal renderer on an isolated projection. Each geometry array records row height, name x, track left/right/width, count left/right, text end, result x, then track left/right/width and time end per runner. No synthetic action was submitted.

The [main](../compact-status/live.json), [grouping](../grouped-collections/sim.json) and [guide](../guide/simulation.json) runs already had 0 px movement and stable pointer and focus in 18 views each. Their [main](../compact-status/retained.json), [grouping](../grouped-collections/retained.json) and [guide](../guide/retained.json) transport records show zero current navigation bytes and zero cached Wave bytes. These are earlier measurements. There was no reader before the guide revision. That revision closed it during navigation, so only this version has a retained reading position to measure. Earlier revisions did not have all of the current geometry probes. The four-way CSV reports comparable track spreads where tracks existed.

## Qualification

The complete local tests used GCC 16.2.0, Release and Debug with address and undefined behavior sanitizers, frame pointers, leak detection and halt on undefined behavior. Both configurations ran CTest with three jobs. Release 1 overlapped the sanitizer run. Release 2 used another fresh fixture. Each test run exercised the final production files at `451ddff6561fd97ecfc7006af3902a13b59ad56f`. Later changes affect only the separate comparison probe and review materials. The final probe ran against all four revisions. The workflows directory was removed in `f07bb61`. Running actionlint found no project to lint. No hosted results are claimed.

| Complete CTest run | Result | Seconds | Live samples | Build cycles | Accepted writer retries | Playback boundary instants |
|---|---|---:|---:|---:|---:|---:|
| [Release 1](release1.txt) · [Chrome](release1.json) | 43/43 | 195.83 | 1,458 | 20 | 22 | 42 |
| [ASan/UBSan](sanitizer.txt) · [Chrome](sanitizer.json) | 43/43 | 210.40 | 1,422 | 20 | 20 | 42 |
| [Release 2](release2.txt) · [Chrome](release2.json) | 43/43 | 197.97 | 1,476 | 21 | 20 | 43 |

GitHubSim exercised overlapping activity, dispatch, failure and acknowledgement, publication and restore, refusal and an unknown outcome, disconnection and recovery. Each live minute covered all six routes at three widths. Every anchor saw growth and shrinkage above it. Across 4,356 samples the maximum movement was 0 px. Pointer identity and focus held. There was one live stream per view, no unexpected request failures during these minutes and no loss of guide chapter, focus or position.

The [browser tests](../../../../tests/dashboard/browser.mjs) use mouse, keyboard and emulated touch. They include 300 extra Waves, 60 extra repositories, 305 Tries, 240 files, 200 planned builds, 200 retirement rows, sparse combinations, long labels and a new failure in an explicitly closed group. The [guide tests](../../../../tests/dashboard/guide.mjs) also check keyboard isolation, 44 px mobile hit areas and guide-local history. The design study rendered all 18 combinations. I visually checked both schemes, including the settled and partial releases, the old failed Try, restore confirmation and the open guide. This was Chrome testing on Linux. It did not include another browser engine, physical phones or a user study.

### Three earlier intermittent observations

* **Lost publication response.** The [original investigation](../corrective-review/README.md) found accelerated fixture traffic and failed background reads. The exact earlier POST outcome and cause are still unknown. No one resubmitted that request. This pass observed 62 independent accepted writer retries in three fresh minutes, with no unexpected request failures. At teardown the daemon and simulator were still running. The fixture counted timeout and epoll messages in passing runs too, respectively 224/332, 217/348 and 223/318. They do not establish the cause of the earlier loss.
* **Matrix click.** The [earlier missed navigation](../grouped-collections/README.md) lacked a conclusive trace. The current checks open the group, wait for a visible cell, read its exact hash, verify the pointer hit and click natively. They passed after load and after expansion at each retained width and in each simulator suite. The original cause remains unconfirmed.
* **Last second of playback.** The [earlier synthetic assertion](../guide/README.md) mixed a synthetic last second with live patches that can clear its clock. That interleaving is plausible and unproven. The isolated clock checks and the separate live-stream checks both passed. No production timer or connection workaround was introduced.

Development checks also exposed a comparison that intercepted the login transition, a test inspecting an unopened group, clicks landing on an overlapping reader and disclosure preferences carried from one benchmark width to the next. The final measurements use authenticated assets, visible controls and independent width defaults. The real navigation tests deliberately retain user choices.

### Data and transport

The [private restore](dump-verification.json) upgraded schema 25 to 26, recovered two recorded retries and reconstructed all available row columns from the snapshot and four pieces. It included 1,879 persisted attempts before fixture activity. The [transport check](transport-measurements.json) verified the projected failures and compressed size limits. No production system was contacted.

| Data | Raw bytes | Gzip bytes |
|---|---:|---:|
| First SSE frame on the private restore | 2,366,290 | 368,433 |
| Largest retained Wave modeled as running | 5,751,405 | 844,187 |
| Wave №1 immutable piece | 3,665,665 | 524,338 |
| Reload frame, recompressed from browser payload | 2,366,394 | 368,493 |

Current Overview, Repository, Release, Build and Publication navigation made zero additional data requests. Chrome received 524,671 bytes including HTTP overhead on first opening Wave №1 and zero on the cached load. Complete frames avoid treating a partial browser counter on an open stream as the payload size.

## Source and owner decision

[Source counts](sources.csv) cover the shipped dashboard, daemon, generator and 292 lines of DDL. Executable dashboard JavaScript totals 1,327 lines, styles 310 and HTML including the manual 313. The source gate reports 786 generated binding lines separately. No backend, schema, transport, scheduler, authorization, dependency or installation code changed.

Relative to `129e942`, production changed by +153 / −145, including +8 net JavaScript, −1 CSS and +1 HTML. Sharing coverage and disclosure code made room for the reader, separate branch counters and exact historical distinctions. **9,798 / 9,798** uses the full approved allowance of 420 lines over main. Test code changed by +411 / −53. Test counts include C++, headers, Python, shell and JavaScript under tests. JSON fixtures are counted separately.

The [owner script proposal](proposed-spec.py) places the operator’s purpose and next decision first, supersedes automatic Help closure and makes alignment measurable. A dry run intercepted the write and verified both hashes. **Pending owner adoption.** The actual SPEC remains unchanged at `11cdbf4be0996c701101c7a886c81879f49030a4e5d742f4a10c83fb7388c204`. The proposed result is `875ceb6e6b30dff46e474ecceaad33c7223a9e7860b1bc55734be5fc58bbed70`.

## Operator review

These are my assessments of the tested revision. Independent acceptance remains with the owner.

| Category | Grade | Evidence behind the assessment |
|---|---:|---|
| Information hierarchy | 1 | The root problem and its action precede consequences. A release names the outstanding platforms before the successful groups. |
| Compactness and scalability | 1 | A settled repository starts with one version and no matrix cells. A single named search reaches a quiet repository among 360. |
| Operational state semantics | 1 | The same failed attempt is still a failure after retry. Its review state and present urgency remain distinct. Missing publication results stay unknown. |
| Navigation and access to facts | 1 | A cell reaches the exact Try. A reader can follow a glossary link, investigate that Try and return to the same explanation. |
| Responsive layout and visual consistency | 1 | Track positions hold across digits and widths. Labels remain available through disclosure. Phone rows reserve a second line for status. |
| Live interaction and viewport stability | 1 | The interaction point held through growth and shrinkage in every tested view. Guide navigation and the dashboard kept independent state. |
| Architectural simplicity and source economy | 1 | The same projection and keyed elements handle these workflows. Explicit disclosure governs whether detail is built. No added service or dependency. The source budget has no spare lines. |
