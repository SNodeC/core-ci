# Dashboard reference comparison

The subsequent timing-tile review supersedes the 900 px build timing and ceiling findings below. [Final build comparison and screenshots](build-timing-review.md)


Chrome rendered the shared HTML export and the local GitHubSim dashboard at device scale factor 1. Each image puts the reference on the left. The reference contains 647 builds. The recorded default wave contains 173 builds across six releases and 20 slots. The expanded comparison shows a publication at the cursor. The build comparison opens the first target of snode.c in each grid.

| View | 1440 px | 900 px | 760 px |
| --- | --- | --- | --- |
| Overview | [1440 px](../screenshots/mockup-comparison/overview-1440.png) | [900 px](../screenshots/mockup-comparison/overview-900.png) | [760 px](../screenshots/mockup-comparison/overview-760.png) |
| Expanded graph, Details and runner lanes | [1440 px](../screenshots/mockup-comparison/expanded-1440.png) | [900 px](../screenshots/mockup-comparison/expanded-900.png) | [760 px](../screenshots/mockup-comparison/expanded-760.png) |
| Build | [1440 px](../screenshots/mockup-comparison/build-1440.png) | [900 px](../screenshots/mockup-comparison/build-900.png) | [760 px](../screenshots/mockup-comparison/build-760.png) |
| Version breakdown | [1440 px](../screenshots/mockup-comparison/version-tooltip-1440.png) | [900 px](../screenshots/mockup-comparison/version-tooltip-900.png) | [760 px](../screenshots/mockup-comparison/version-tooltip-760.png) |
| Target history | [1440 px](../screenshots/mockup-comparison/target-tooltip-1440.png) | [900 px](../screenshots/mockup-comparison/target-tooltip-900.png) | [760 px](../screenshots/mockup-comparison/target-tooltip-760.png) |

## Element measurements

Each row in the compressed CSV identifies the reference and dashboard element, display text, entity and measured values. Elements are paired within their semantic role, preferring matching entities, state and text. Unpaired elements are listed individually. The full-height screenshots include the application footer. The simulator-only controls and footer note are excluded from the comparison. [Element table (CSV, gzip)](mockup-elements.csv.gz) · [Per-view results](mockup-comparison.json)

| Width | View | Reference elements | Dashboard elements | All ten fields equal | Geometry differs | Computed style differs | Reference only | Dashboard only |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1440 | overview | 278 | 224 | 119 | 72 | 0 | 87 | 33 |
| 1440 | expanded | 959 | 455 | 13 | 395 | 3 | 548 | 44 |
| 1440 | build | 362 | 238 | 85 | 94 | 4 | 179 | 55 |
| 1440 | version-tooltip | 19 | 11 | 0 | 11 | 0 | 8 | 0 |
| 1440 | target-tooltip | 5 | 6 | 0 | 5 | 0 | 0 | 1 |
| 900 | overview | 277 | 224 | 119 | 72 | 0 | 86 | 33 |
| 900 | expanded | 959 | 455 | 98 | 310 | 3 | 548 | 44 |
| 900 | build | 362 | 238 | 15 | 164 | 4 | 179 | 55 |
| 900 | version-tooltip | 19 | 11 | 0 | 11 | 0 | 8 | 0 |
| 900 | target-tooltip | 5 | 6 | 0 | 5 | 0 | 0 | 1 |
| 760 | overview | 277 | 224 | 119 | 72 | 0 | 86 | 33 |
| 760 | expanded | 959 | 455 | 98 | 310 | 3 | 548 | 44 |
| 760 | build | 362 | 238 | 86 | 93 | 4 | 179 | 55 |
| 760 | version-tooltip | 19 | 11 | 0 | 11 | 0 | 8 | 0 |
| 760 | target-tooltip | 5 | 6 | 0 | 5 | 0 | 0 | 1 |

The ten comparisons are font family, size, weight, text colour, padding, border, width, height, x and y. The CSV also records background, SVG fill and stroke, classes and an explanation on each row. Rows marked equal match on the ten requested properties. The screenshot pairs use different waves.

### Measured differences

- At 1440, 900 and 760 px, all 12 overview comparison boxes matched on the ten properties. These include the controls, clock, track, measures line and grid headers. The grid begins 6 px below the track in every capture.
- The eight filters appear in pipeline order with Unsupported last. Native links and buttons retain keyboard focus. The same six repository names have identical widths in both pages. Their vertical positions differ because the simulator supplies a fixed repository depth table and the dashboard lists repositories from the scope in name order.
- Each expanded runner view has 20 unnumbered rows. Where the writer occupies different rows, its semibold label and publication colour move to that row. The same row can show a different build label, progress and remaining time. Waiting and queued target cells have different borders because the recorded states differ. Release counts, target counts, occupancy intervals and graph membership account for the unpaired drawing and grid elements. The CSV identifies the additional native links and persistent DOM elements.
- At 1440 px in the expanded capture, the dashboard retains its two-line measures reserve while playback shows values that fit on one line. The mockup shrinks to one line. This moves the track down 22.84375 px. Reserving the height on load or width change keeps the operator’s place through patches and cursor changes.
- At 900 px on the build page, both views have 837 px of timing space. The mockup timing fields take 679.15625 px before gaps. With the recorded values the dashboard fields take 883.984375 px before gaps. Six 22 px gaps bring those totals to 811.15625 and 1015.984375 px. Two timing lines move the dashboard track down 40.84375 px. The 1440 and 760 px build captures match the 12 comparison boxes. Keeping a populated row on one line at 900 px requires a typography or layout decision.

### Font and UTC times

The previous bundled Geist font covered weights 400–700 and lacked the publication-number glyph. Chrome resolved two Geist subsets for the reference. The dashboard now serves one local WOFF2 containing the union of their glyphs at weights 100–900. All 225 previously bundled code points remain, with 101 added. The asset grows from 22,888 to 42,492 bytes. Five strings including ‘№12’ and ‘19:55 UTC’ matched the reference to the browser’s full measured precision at each of four weights. The CSS from the reference remains verbatim within the dashboard stylesheet.

The font was generated with fontTools from Geist 1.800, upstream TTF SHA-256 `73894e0448cae90a92b6c2f8732b7bb9acb7b94c418bff559dad4a18e1de9659`. The two reference subsets were `gyByhwUxId8gMEwcGFU.woff2` and `gyByhwUxId8gMEwYGFWfOw.woff2` (Google Fonts Geist v5). The original licence accompanies the dashboard asset. [Upstream font](https://github.com/google/fonts/tree/main/ofl/geist)

Within the current UTC day the clock and timing fields show HH:MM UTC. Earlier dates include the UTC calendar date. Timestamp tooltips include seconds. The Chrome integration test covers the UTC midnight boundary in the America/Los_Angeles browser time zone, measure order, the Unsupported filter and fixed lane elements across changes of occupancy.

### SSE

| Dashboard revision | Sample seconds | Patch frames | Patch bytes | Patch B/min | B/min including initial snapshot |
| --- | ---: | ---: | ---: | ---: | ---: |
| 755dc17 | 60.179 | 63 | 130,813 | 130,424 | 174,489 |
| a71766d | 60.519 | 62 | 146,433 | 145,178 | 188,995 |
| This revision | 60.217 | 66 | 135,440 | 134,951 | 178,987 |

The earlier main baseline measured 72,730 patch B/min and 106,933 B/min including its snapshot. Main predates the durable Timeline state and writer histories. [Main baseline](page-template-performance.json)

All three PR runs used the GitHubSim default scenario, seed 1 and 20 slots. The sampler waited for at least 20 attempts before starting its minute. Each initial snapshot was 44,196 bytes. The two original runs differed by 15,620 patch bytes and one fewer patch frame. Average frame size rose from 2,076 to 2,362 bytes. Those recordings retained aggregate counts only, so the exact historical records that contributed the difference cannot be recovered.

The SSE producer, projection, schema and simulator scenario did not change between the two revisions. The server combines committed changes over 250 ms. Independent clients on one running wave received 98 common patch versions, 414,976 bytes and identical payload hashes for every version. In consecutive 60-second windows the same client received 326,145 bytes for 405 item transitions and 87,399 bytes for 29. Neither window contained an empty patch. A settled minute produced one snapshot on connection, zero patches and two heartbeat comments totalling 28 bytes. These measurements attribute the variable rate to the records and batching in the observation interval. They establish no removable protocol addition in the visual revision. [Byte attribution and live samples](mockup-wave.json)

### Live stability and line count

Chrome sampled the headings, matrix scroll position, focused target and release offset once per second for 60 seconds during a running wave at each width. Each tab received 69 patches. All heading and release shifts measured 0 px. The same target retained keyboard focus and stayed under the pointer. [Per-second samples](mockup-focus.csv)

The All scope contained 173 builds and six releases, with 253,065 response bytes, 6.639 ms server time and 57.49 ms local HTTPS round trip at the sampled state. The slim-source check counted 6,493 C++ lines, 1,752 JavaScript, 176 CSS, 50 HTML, 92 Python generator and 218 DDL, totalling 8,781. Generated bindings add 593 separately reported lines. Relative to a71766d, production source is line-neutral and browser tests grew by 11 net lines. The existing ceiling is 7,360.
