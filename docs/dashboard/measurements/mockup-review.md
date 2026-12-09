# Dashboard reference comparison

Chrome rendered the shared HTML export and the local GitHubSim dashboard at device scale factor 1. Each image puts the reference on the left. The reference contains 647 builds. The recorded default wave contains 173 builds across six releases and 20 slots. The expanded comparison selects the first completed publication in each history. The build comparison opens the first target of snode.c in each grid.

| View | 1440 px | 900 px | 760 px |
| --- | --- | --- | --- |
| Overview | [1440 px](../screenshots/mockup-comparison/overview-1440.png) | [900 px](../screenshots/mockup-comparison/overview-900.png) | [760 px](../screenshots/mockup-comparison/overview-760.png) |
| Expanded graph, Details and runner lanes | [1440 px](../screenshots/mockup-comparison/expanded-1440.png) | [900 px](../screenshots/mockup-comparison/expanded-900.png) | [760 px](../screenshots/mockup-comparison/expanded-760.png) |
| Build | [1440 px](../screenshots/mockup-comparison/build-1440.png) | [900 px](../screenshots/mockup-comparison/build-900.png) | [760 px](../screenshots/mockup-comparison/build-760.png) |
| Version breakdown | [1440 px](../screenshots/mockup-comparison/version-tooltip-1440.png) | [900 px](../screenshots/mockup-comparison/version-tooltip-900.png) | [760 px](../screenshots/mockup-comparison/version-tooltip-760.png) |
| Target history | [1440 px](../screenshots/mockup-comparison/target-tooltip-1440.png) | [900 px](../screenshots/mockup-comparison/target-tooltip-900.png) | [760 px](../screenshots/mockup-comparison/target-tooltip-760.png) |

## Element measurements

Each row in the compressed CSV identifies the reference and dashboard element, display text, entity and measured values. Elements are paired within their semantic role, preferring matching entities, state and text. Unpaired elements are listed individually. The full-height screenshots include the application footer. The mockup controls and footer note are excluded from the comparison. [Element table (CSV, gzip)](mockup-elements.csv.gz) · [Per-view results](mockup-comparison.json)

| Width | View | Reference elements | Dashboard elements | All ten fields equal | Geometry differs | Computed style differs | Reference only | Dashboard only |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1440 | overview | 274 | 215 | 112 | 68 | 0 | 94 | 35 |
| 1440 | expanded | 976 | 475 | 89 | 335 | 4 | 548 | 47 |
| 1440 | build | 362 | 240 | 86 | 95 | 4 | 177 | 55 |
| 1440 | version-tooltip | 19 | 11 | 0 | 11 | 0 | 8 | 0 |
| 1440 | target-tooltip | 5 | 6 | 0 | 5 | 0 | 0 | 1 |
| 900 | overview | 274 | 215 | 34 | 146 | 0 | 94 | 35 |
| 900 | expanded | 976 | 475 | 34 | 390 | 4 | 548 | 47 |
| 900 | build | 362 | 240 | 15 | 166 | 4 | 177 | 55 |
| 900 | version-tooltip | 19 | 11 | 0 | 11 | 0 | 8 | 0 |
| 900 | target-tooltip | 5 | 6 | 0 | 5 | 0 | 0 | 1 |
| 760 | overview | 274 | 215 | 112 | 68 | 0 | 94 | 35 |
| 760 | expanded | 976 | 475 | 89 | 335 | 4 | 548 | 47 |
| 760 | build | 362 | 240 | 87 | 94 | 4 | 177 | 55 |
| 760 | version-tooltip | 19 | 11 | 0 | 11 | 0 | 8 | 0 |
| 760 | target-tooltip | 5 | 6 | 0 | 5 | 0 | 0 | 1 |

The ten fields are font family, size, weight, text colour, padding, border, width, height, x and y. The CSV also records background colour and SVG fill and stroke. Whole-element equality includes absolute position. Different text widths, release order, row counts, occupied intervals, dependency graphs, and progress fractions affect that result.

At all three widths the grid begins 6 px below the track. In the 900 px overview the additional Unsupported filter wraps onto the second measures line. Its filter border adds 2 px. In the 900 px build comparison the recorded dispatch, claim, finish and publication times occupy a second timing line. That adds 40.84375 px above the track. The expanded views contain different release counts. Each additional release row contributes 24 px. The writer and build labels have different weights in the reference CSS, and the same numbered slot can hold different jobs in the two waves. Waiting targets have a ring while queued targets have a fill.

The complete reference style block is present verbatim. The measured result does not establish literal DOM identity. In particular the dashboard retains native build links and keyboard-operable controls where the mockup uses clickable divs and spans. Rows without a measured counterpart remain visible in the CSV.

## Recorded wave

The track uses recorded attempt intervals. Within the selected history the lanes assign each attempt in dispatch time and attempt-ID order to the first free display slot, including publication and restore attempts. Rows remain in slot order while the cursor moves. The scheduler records occupancy and no numbered slot identity. A view with a different historical start can assign a different display slot. There is no schema change in this revision.

Chrome sampled the focused target of snodec 5.0.0 once per second for a minute at each width. All heading and release offsets had a maximum shift of 0 px. The focused DOM element and the target under the pointer were preserved. The CSV contains each sample, including the number of received patches. [Live samples](mockup-focus.csv) · [Wave measurements](mockup-wave.json)

The measured minute contained 62 patch frames and one snapshot. The normalized rates were 145,178 B/min for patches and 188,995 B/min including the snapshot. The earlier main run with the same scenario and seed measured 72,730 and 106,933 B/min respectively. These samples cover different event counts. This presentation change modifies no SSE producer or payload. [Main measurement](page-template-performance.json)

The All endpoint returned 289,426 bytes. Its Server-Timing header reported 8.122 ms and the local HTTPS round trip took 62.18 ms. The dashboard integration test exercised navigation and UTC editing in Chrome with the browser time zone set to America/Los_Angeles, historical writer occupancy, retry history, graph readiness, filters, focus and reconnect.
