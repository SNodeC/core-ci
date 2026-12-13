# Reading the guide while the dashboard runs

> **Historical review of the embedded reader at `129e942`.** The navigation
> and download behavior below belongs to that revision. For the independent
> guide, see the [illustrated labs](../guide-labs/README.md) and
> [window qualification](../guide-window/README.md).

If a Build says Published and the Try below it says Failed, which one do you believe? Both. The headline describes the current target. The Try tells you what happened on that run. Open Help on Build to see how to get back to the current Try, compare its inputs and check whether consumers can still install the output.

This is the kind of question the guide starts with. Each dashboard page has one Help button in the header. All six buttons open the same reader. There are 25 chapters in four parts and 104 cross-links, including links to specific sections and glossary entries. The chapter text lives in [the dashboard HTML](../../../../app/dashboard/index.html).

## See the six starting points

| Open Help on | Phone width | Tablet width, dark | Desktop width |
|---|---|---|---|
| Overview | [390 px](../../screenshots/guide/guide-overview-390.png) | [768 px](../../screenshots/guide/guide-overview-768.png) | [1440 px](../../screenshots/guide/guide-overview-1440.png) |
| Repository | [390 px](../../screenshots/guide/guide-repository-390.png) | [768 px](../../screenshots/guide/guide-repository-768.png) | [1440 px](../../screenshots/guide/guide-repository-1440.png) |
| Release | [390 px](../../screenshots/guide/guide-release-390.png) | [768 px](../../screenshots/guide/guide-release-768.png) | [1440 px](../../screenshots/guide/guide-release-1440.png) |
| Build | [390 px](../../screenshots/guide/guide-build-390.png) | [768 px](../../screenshots/guide/guide-build-768.png) | [1440 px](../../screenshots/guide/guide-build-1440.png) |
| Wave | [390 px](../../screenshots/guide/guide-wave-390.png) | [768 px](../../screenshots/guide/guide-wave-768.png) | [1440 px](../../screenshots/guide/guide-wave-1440.png) |
| Publication | [390 px](../../screenshots/guide/guide-publication-390.png) | [768 px](../../screenshots/guide/guide-publication-768.png) | [1440 px](../../screenshots/guide/guide-publication-1440.png) |

These are Chrome viewport captures from a local fixture using the retained dataset. The publication in progress belongs to that fixture. All sample identities inside the reader are illustrative.

## Try it without changing a job

Select the failed armhf square in the matrix. Its description explains the acknowledgement and the outline picks out the same target in the bar. Now select the dash. There's no matching segment because the target is unsupported. In the failure example, compare the consequences of acknowledging a library failure, trying again and publishing a newer version.

[Matrix and bar](../../screenshots/guide/guide-example-symbols-1440.png) · [Shared work](../../screenshots/guide/guide-example-causes-1440.png) · [Root failure](../../screenshots/guide/guide-example-failure-1440.png) · [Two Tries](../../screenshots/guide/guide-example-tries-1440.png) · [Feed membership](../../screenshots/guide/guide-example-availability-1440.png) · [Restore](../../screenshots/guide/guide-example-restore-1440.png) · [Timeline](../../screenshots/guide/guide-example-playback-1440.png) · [Search](../../screenshots/guide/guide-search-1440.png) · [Mobile matrix](../../screenshots/guide/guide-example-symbols-390.png) · [Dark timeline](../../screenshots/guide/guide-example-playback-768.png) · [Guide alongside Wave playback](../../screenshots/guide/guide-with-playback.png)

## What we checked

| Question | Evidence |
|---|---|
| Can I keep working? | While Help was open, a repository expanded and the dashboard's Wave controls advanced the cursor. A guide-local End key left the underlying Wave alone. Changing entity by link, matrix, breadcrumb, hash, Back or Forward closed the guide. Changing only the Try closed it too. |
| Can I find my place again? | All 18 contextual entries opened the right chapter. Chrome visited all chapters at each width, followed all cross-links, searched for frozen inputs and opened a glossary entry with Enter. Guide Back restored the mobile scroll position at 277 px. The dashboard address, browser history length and page scroll stayed unchanged during reading. |
| Can examples affect the system? | The guide walk generated zero requests. The test exercised sample controls and compared the snapshot, all row maps, pending actions, failure selection and address within one synchronous turn. This lets genuine live updates continue between interactions. |
| What if a job finishes while I'm reading? | In a 60-second GitHubSim run the reader kept its chapter, focus and scroll while the dashboard received changes from version 276 to 678. The selected historical instant and rendered Wave stayed intact. The other 18 views grew and shrank across 1,476 samples. Maximum movement was 0 px. Pointer identity and focus held. |
| Does it fit? | Native mouse input moved the reader 240 px left and 20 px down and resized it to 400 × 515. Emulated touch operated the reader and matrix with at least 44 × 44 px hit areas on the tested controls. The walkthrough covered 390, 768 and 1440 px, with additional resize checks at 320, 375, 600, 601, 760 and 901 px. The three sample target rows had equal heights. |
| Does it preserve dashboard behavior? | 21 simulated build cycles, 20 accepted publication retries, zero live network failures, 25 distinct event positions and 100 event visits. The retained and simulated checks sampled 3,189 dashboard rows. No runtime exceptions were recorded. |

[Native browser checks](../../../../tests/dashboard/guide.mjs) · [Retained measurements](retained.json) · [GitHubSim measurements](simulation.json) · [Transport](transport.json) · [Dashboard integration checks](ctests.txt)

The review checked admission, retry eligibility, state-bound acknowledgement, supersession, restore effects and publication scope against [SPEC](../../../../SPEC.md), [scheduler decisions](../../../../core/Scheduler.cpp) and the [dashboard](../../../../app/dashboard/app.js). The keyboard and time examples follow the [Wave controls](../../../../app/dashboard/timeline.js). The [design reference](../../entity-pages-reference.html) shows a preview of the entry point. It does not carry a second manual.

## What it costs

| Shipped source since `bbc8aa8` | Added | Removed | Net lines | Extra bytes on disk |
|---|---:|---:|---:|---:|
| HTML, including the text, diagrams and controls | 262 | 0 | 262 | 29,939 |
| JavaScript | 112 | 6 | 106 | 5,438 |
| CSS | 46 | 2 | 44 | 3,244 |
| Total | 420 | 8 | 412 | 38,621 |

The guide ships in the same three assets, so the first load pays that cost. Opening it needs no further download. The source gate measured 9,498 lines including the generator plus 292 DDL lines, or **9,790 of 9,798**. Generated bindings are reported separately at 786 lines. Test changes were +250 / −5 lines including the approved gate update. No change to C++, the database, scheduling, authorization, routes or stream format.

The current SSE frame was 2,366,290 bytes raw and 368,446 bytes gzip. Modeling the largest Wave as running gave 5,751,405 and 844,189 bytes. The largest settled piece was 3,665,665 and 524,338 bytes. It transferred 524,671 bytes including overhead on first opening and zero on a cache hit. Current navigation used zero data bytes. The private dump check reconstructed all recorded columns across the snapshot and four pieces.

## Qualification limits and development findings

Both targeted CTest checks passed, as did the source gate, private dump check, retained transport walk and GitHubSim browser run. Chrome 159 on Linux provided mouse, keyboard and emulated touch. No physical device, second browser engine, operator study, full Release suite or sanitizer run is claimed for this frontend change. The [earlier connection qualification](../grouped-collections/README.md) still applies.

An early check mistook a legitimate snapshot update for a guide mutation. Another tried to tap a closed example. The final checks compare state synchronously and verify the actual touch target. A synthetic last-second playback assertion also failed once. A live patch can reset the clock it injects, so the test now isolates only that synthetic boundary and asserts the exact time. The original failure did not record enough information to prove the interleaving. The independent live tests keep their streams open.

A serialized retained walk reached the deliberately withheld registry request's timeout and correctly showed Stale. Live classification checks now run before those independent browser walks, which run together. No production timeout or connection handling changed.
