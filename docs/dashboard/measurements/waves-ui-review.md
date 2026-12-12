# Six-page dashboard gate

This is the historical report for `b3c1316`. See the [operator review](operator-review/README.md) for current behavior, captures and measurements.

Production/UI source: `dbc242b8e00d091ed24ac144f615a9747afaf7da`. Canonical checkout: `/home/voc/projects/snodec/core-ci`, branch `waves-history`, draft PR #123. This pass replaces the previous dashboard presentation with the owner's six-page reference. It changes no C++ backend, schema, cause, settling, snapshot or compression code.

The [owner's HTML](https://github.com/SNodeC/core-ci/blob/b3c1316742acff8b22363b0d0d80f6018f956378/docs/dashboard/entity-pages-reference.html) is committed verbatim: SHA-256 `c04eb5c0c7bdc5fe3f29845ce01a7da4a27c205e946aac31018d925f9dd33dde`. SPEC remains at `3288a736784c528dc32c6f6d06d3dc1fbaa4fe935f0c1d1332bd1b11d0b35733`. The test renderer only omits the mockup toolbar and resolves its Geist font locally; these substitutions do not modify the reference or ship in the dashboard.

## Model and presentation

The governing invariant is that each entity renders its own facts together, and that keyed identities retain focus and the operator's viewport position while sections above them change. The existing committed row store remains the sole data source. This pass introduces no new API, persistent state, cause representation or history cache.

| Problem feature | Implementation |
| --- | --- |
| Shared visual order | Headline/actions, measures, content, attention, identity history, relations, runner lanes, collapsed Details. Empty positions are omitted. The reference supplies the typography, spacing, panels, controls and responsive breakpoints. |
| Overview | Repositories expand into version summary rows with pipeline bars and wave links. Expansion contains no target cells. Running waves sort first. |
| Repository | Versions × targets, distribution headings, release/architecture labels, linked cells and the state legend. |
| Release | Targets with state, latest try, wave and duration; the version's waves and linked relations. |
| Build | Native try tabs with wave/cause, selected try result, recorded queue/execution phases, frozen inputs and package details. Keyboard arrows select the corresponding try. Recorded timing and scheduler estimates remain available. |
| Wave | Recorded cause, grouped cause tree across repositories, publication intermediates derived from recorded availability, subwaves and attached retry waves. This is the only playback page. |
| Publication | Frozen published builds grouped by release, retained-publication restore selector, publications/restores history, wave links and predecessor/successor identities. |
| Growing sections | No section maximum heights, internal scroll containers or shrink-only freeze. Matrix columns form additional chunks at narrow widths; all rows remain present. |
| Stable interaction | One render boundary anchors the focused element or pointer row. Native scrolling absorbs the change; the remaining offset also handles fractional scrolling and document-edge clamping. Navigation to another identity starts at the top. Try navigation restores the selected tab's focus. |

The mockup's internal horizontal scrollers yield to the later growing-sections amendment. At 390 px the test's 40-target matrix has nine target columns per chunk. Deep tree nodes and mobile table rows wrap within the viewport. Long lane identities use the reference's ellipsis treatment; their full identity remains in the link/title, and their duration stays on the same row.

The mockup contains sample facts that the daemon does not record, including feed size and signature time. Those numbers are not fabricated. Historical package rows remain on demand: `artifact_splits` comes from the producing wave, inventory from the recorded output/publication/restore pieces, with the legacy try endpoint for builds predating waves. Historical try tabs do not invent outcomes before their piece is opened. Missing recorded historical metadata keeps the required “not recorded before 2.1.0” wording.

## Verification

The full Release run executed all 43 checks: 42 passed and the browser fixture failed when it signed callbacks from streamed display time after advancing the fixture clock through writer backoffs. The fixture now signs from its authoritative clock, and waits for every subscriber to render a terminal publication failure before retrying it. Expiry has separate checks; the layout fixture has a sufficient token lifetime for its accelerated clock. No application authentication or retry policy changed. [Full Release log](waves-ui-release-suite.txt).

The affected Release browser check passes on the final UI source in **84.00 s**. The full ASan/UBSan suite passes **43/43 in 209.42 s**; its affected browser check also passes after the final asset changes in **90.70 s**. C++ sources are unchanged across these asset-only corrections; unrelated passing checks were not repeated. [Final Release browser check](waves-ui-release-browser-rerun.txt), [full sanitizer log](waves-ui-sanitized-suite.txt), [final sanitizer browser check](waves-ui-sanitized-browser-rerun.txt), [builds, dependencies and asset hashes](waves-ui-builds.json).

Both final native browser runs cover all six pages at **390, 768 and 1440 px**, each for a real live minute. Every combination observes both growth and shrinkage above its anchor, **0 px** movement, the same pointer row, and retained focus. Release observes at least seven growth and four shrink samples per combination; sanitizer observes at least two and one. They also check viewport width, absence of internal scrolling, real matrix clicks after load/expansion, try-tab mouse/keyboard navigation, scope/loading behavior, disabled-action reasons, address identities, playback input mapping/speeds and publication placement in the cause tree. [Release browser evidence](waves-ui-browser-release.json), [sanitizer browser evidence](waves-ui-browser-sanitized.json).

The production restore separately checks actual repository matrices at all three widths before clicking their cells, including after Overview expansion. Shared typography, padding, rules and radii compare against **864 reference properties in each configuration, with zero differences**. This compares the common presentation roles, not fictional data or identical page geometry. [Reference comparison](waves-ui-reference-comparison.json), [all 18 final screenshots](../screenshots/waves-ui-parity).

The full suites retain the tag/retry-one-target/overlap/subwave, row reconstruction, immutable piece and upgrade checks. The already accepted production-dump all-column reconstruction, per-table snapshot accounting, recorded retry/restore upgrade and producer-piece immutability proof remain in the [relational gate report](waves-relational-review.md); the UI pass does not repeat unchanged backend experiments.

## Production-dump transport

The same retained schema-25 dump was restored into private socket-only MariaDB instances, which were removed afterwards. Dump SHA-256 remains `26e819eda9c17e4493fb04de1e7956caad9aa1a2dd4050a1ee7dea9b1d426930`. No new production dump or production write occurred.

All sizes below are bytes. Gzip body sizes exclude HTTP framing unless identified as Chrome-reported transfer.

| Operation | Before: accepted preceding gate | Final UI |
| --- | ---: | ---: |
| First-load snapshot JSON, raw / gzip | 2,289,108 / 362,369 | 2,298,446 / 363,606 |
| First-load complete browser SSE frame, raw / gzip | 2,289,171 / 362,430 (HTTP probe) | 2,298,509 / 363,671 |
| All first-load resources, Chrome decoded / transferred | 2,411,855 / 486,228 | 2,439,656 / 505,781 |
| Overview, Repository, Release, current Build, current Publication navigation | 0 data bytes each | 0 data bytes each |
| Largest settled Wave piece, raw / gzip body | 3,665,665 / 524,338 | 3,665,665 / 524,338 |
| Opening that piece, Chrome transfer | 524,671 | 524,671 |
| Loading that piece again | 0 transferred | 0 transferred from browser cache |
| Reload snapshot JSON, raw / gzip | 2,289,108 / 362,369 | 2,298,446 / 363,608 |
| Reload complete browser SSE frame, raw / gzip | — | 2,298,509 / 363,672 |

The separate final HTTP probe measures **2,298,509 raw / 363,673 gzip B** for its snapshot frame. Browser frames are separate captures. Open EventSource encoded-transfer counters can trail the decoded frame (the final reload counter reports 343,833 B); the complete-frame sizes above use the captured frame and the server's zlib level/`Z_SYNC_FLUSH` format, rather than claiming that partial counter is a complete reload. Closed REST transfers and cache hits use Chrome's completed request accounting. [Transport probe](waves-ui-transport.json), [navigation, complete frames and cache evidence](waves-ui-navigation.json).

The owner's 2.2.1 baseline remains 25.4 MB raw snapshot, 16.9 MB repository navigation and 3.96 MB release navigation, with compression absent. The accepted unchanged row model is **2,264,015 raw / 358,466 gzip B** at rest and **5,664,542 / 836,237 B** with the largest wave running; its stream-envelope model is 839,793 gzip B. The four settled pieces have median **75,007 raw / 11,095.5 gzip B**, largest **3,665,665 / 524,338 B**. The 1 MB snapshot and 5 MB piece gzip gates remain satisfied. [Accepted per-table raw/gzip accounting](waves-relational-snapshot.md). Totals from separate runtime captures include their respective snapshot contents; the static UI change is not claimed to cause the snapshot-size difference.

## Line accounting and handover

Production is **9,382 / 9,382 lines**: **9,090 source/assets/generator + 292 DDL**. The approved UI increase is **+169 against 9,213**. Against the owner's earlier 9,013 review baseline the complete change is +369; against the original 9,382 it is net zero. Generated bindings remain **786**, separately reported. UI tests change by **+169 / −38 = +131 net**, separately from production; see the [per-file ledger](waves-ui-lines.json).

| Whole-PR accounting against the original 9,382 | Lines |
| --- | ---: |
| Added: schema and causes | 482 |
| Added: settling and pieces | 398 |
| Added: snapshot and compression | 454 |
| Added: pages | 1,388 |
| Removed/replaced production lines | −2,722 |
| Net production change | 0 |

The removal bucket includes replaced lines and formatting; it is not a claim that every removed line was an obsolete mechanism. Removed mechanisms include the window/scoped-history/older-filter machinery, the whole-history track, reserved-height/shrink-only mechanisms, and this pass's duplicate fact renderer, duplicate tag-input state and duplicate Build history list. The one-shot scroll correction is replaced at the render boundary. No production responsibility moved into test or documentation files to evade the ceiling.

Fresh screenshots and evidence belong to this UI gate; the preceding PR screenshots are superseded. The owner-requested local simulator/browser remains available at `https://localhost:9454/` with certificate errors ignored in its isolated review profile. The retained dump and persistent builds remain outside the checkout; disposable production-restore databases are removed. PR #123 stays draft for owner review. No installation, production migration, deployment, merge, tag or release is performed.
