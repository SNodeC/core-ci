# core-ci 2.3.0 — waves history review gate

Canonical checkout `/home/voc/projects/snodec/core-ci`, branch `waves-history`, based on `main` at `5ab450e` (2.2.1). Final production source: `f81a23c`; the evidence commit adds only this report and verification artifacts. This is the owner-review gate: feature push and draft PR only. No installation, tag, release, merge or deployment.

The governing invariant is that each recorded attempt owns its cause and rows. Current mutable facts and running-wave rows are in the snapshot; settled-wave facts are in an immutable piece. Unknown historical causes and timestamps remain unknown. The owner's growing-sections steering applies everywhere. No additional SPEC change was made.

## Production measurement

The one completed daemon-account `mariadb-dump --single-transaction` is retained at `/var/backups/core-ci-waves-history-20261211.sql` on `core.vchrist.at` and locally at `/tmp/codex/artifacts/core-ci/waves-history/production.sql`. It is 130,332,352 bytes, SHA-256 `26e819eda9c17e4493fb04de1e7956caad9aa1a2dd4050a1ee7dea9b1d426930`. The [initial preflight](waves-history-preflight.md) records the first empty authentication failure and the successful dump. No further production action was taken.

Measurements restore that dump into isolated, socket-only MariaDB instances and upgrade schema 25 to 26 in place. The control epoch and the time/operator/repeated-attempt facts of both recorded retries are preserved. Private instances and their data directories are removed; the dump is kept. MB below means 1,000,000 bytes; gzip uses level 6.

| Row payload and identity directories | Raw B | Gzip B | Gate |
| --- | ---: | ---: | --- |
| Snapshot, no running waves | 2,227,569 | 349,923 | < 1 MB |
| Snapshot, largest wave treated as running | 5,560,160 | 819,006 | < 1 MB |
| Settled pieces, median of 4 | 54,879 | 7,702 | |
| Largest settled piece | 3,571,870 | 509,104 | < 5 MB |

[Per-table snapshot accounting, all four pieces and build-page row slices](waves-history-current-snapshot.md). At rest, both `artifact_splits` and `inventory` transmit zero rows. Running-wave rows use exactly the same ownership projection as settled pieces. Older tries, shared frozen requests, and publication-retry inventory remain reachable through their recorded identities and originating pieces; pre-wave facts use build/try/publication identities. Signed execution document bodies remain excluded as required by SPEC.

## Complete user path

The 2.2.1 baseline is the owner's production review: snapshot 25.4 MB raw, repository navigation 16.9 MB, release navigation 3.96 MB, with no compression. Those bytes were also the wire sizes; no historical gzip baseline or other page figures were supplied. They are not invented here.

| Operation on the private production restore | Before raw / wire | After raw / gzip B |
| --- | --- | ---: |
| Snapshot, complete flushed SSE event | ~25.4 MB / ~25.4 MB | 2,249,765 / 353,205 |
| Largest wave treated as running, complete SSE envelope | unavailable | 5,582,356 / 822,281 |
| Current Overview navigation | unavailable | 0 / 0 |
| Current Repository navigation | ~16.9 MB / ~16.9 MB | 0 / 0 |
| Current Release navigation | ~3.96 MB / ~3.96 MB | 0 / 0 |
| Current Build navigation | unavailable | 0 / 0 |
| Current Publication navigation | unavailable | 0 / 0 |
| Open the largest settled Wave | unavailable | 3,571,870 / 509,104 |
| Reload, browser snapshot JSON | ~25.4 MB / ~25.4 MB | 2,249,702 / 353,151 |

The largest-running SSE is the measured payload inserted into the real session envelope and passed through the server's gzip level and per-event sync-flush framing. Other figures are actual server/browser measurements. Browser first load: 2,371,184 decoded resource-body bytes / 475,739 transferred bytes including assets and headers. Its complete compressed snapshot event is 353,214 transferred bytes; reload is also 353,214. Small gzip differences between independent authenticated sessions reflect per-session metadata. Opening the largest piece transfers 509,437 bytes including headers. A second browser load serves that piece from its HTTP cache: **0 transferred bytes**, same 3,571,870 decoded bytes. [Transport](waves-history-transport.json), [navigation and cache evidence](waves-history-navigation.json).

Build Details needs the selected try's artifact split metadata and its output inventory. Across 1,589 build tries, 1,438 contain them: median artifact slice 2,539 raw / 689 gzip B and inventory slice 436 / 257 B. The largest slices are 118,806 / 8,146 and 19,923 / 4,349 B. Example `core-ci/2.2.1/debian-trixie-amd64`, attempt 1785: 1,215 / 437 artifact bytes and 272 / 214 inventory bytes, both from wave №2's whole 89,201 / 12,527 B piece. These slices are accounting only; no scoped history transport was introduced.

## Model, interfaces and pages

| Problem feature | Final responsibility | Removed mechanism |
| --- | --- | --- |
| Cause belongs to an attempt | Schema 26 `attempts.cause`; retry event stores operator and repeated attempt; one pending cause records work awaiting build/publication | Request-owned cause and triggering-binding flags; latest-history lookup for publication causes |
| A wave includes causal subwaves | Recorded attempt/output/publishing-actor references derive the tree; shared publishers retain each build slot's cause | Flattened root inheritance for automatic retries |
| Settled pieces never change | Final attempts plus completed refresh scan and no pending causal work; one projection serves every owned row | Window selection and old-history predicates |
| Every fact stays reachable | Current snapshot, full committed patches, immutable wave pieces and pre-wave identity reads | Snapshot window and scoped history endpoint |
| Responses and live events compress | Negotiated gzip/deflate, flushed after each stream event; immutable pieces have representation ETag and private immutable Cache-Control | Uncompressed REST/SSE transport |
| One entity per page | Overview, Repository, Release, Build, Wave and Publication share the requested section order and compute only their own scope | Overview release grid, relation matrices and non-Wave time controls |
| Growing sections preserve the operator's place | Keyed nodes, pointer/focus scroll anchoring, naturally growing/shrinking full sections | Max heights, internal section scrolling, reserved/shrink-only layout state |

Overview expands repositories into one version summary and pipeline bar, with running waves first in history. Repository owns the versions-by-targets matrix. Release owns its targets and waves. Build exposes tries as identity-addressed tabs with recorded causes. Wave owns the causal tree across repositories, subwaves, retry attachments and the sole scroll-zoom playback track, input mapping and playback speeds; actions show their real disabled reason away from present and the header reads `Playback · <local time>`. Publication owns its frozen results, earlier publications and restores. Dependencies/dependents remain state-bearing links. Runner lanes occur on Overview and Wave. Older URLs open the corresponding entity Live.

All metadata absences use `not recorded before 2.1.0`. Failure text distinguishes unacknowledged failure and shows acknowledgement time/operator. Publication results remain those of that publication when a later try changes. Cold historical retry navigation follows the first try's frozen-request piece. These are fixes at the ownership/projection boundaries, not timing workarounds.

## Verification

- Full Release: **43/43**, 132.11 s. Full Debug ASan/UBSan: **43/43**, 140.56 s, on the final production source. [Release log](waves-history-release-suite.txt), [sanitizer log](waves-history-sanitized-suite.txt). The screenshot driver was subsequently tightened to compare the document's client width and capture the entire viewport; that changed browser check was rerun in both configurations.
- GitHubSim live tag wave across repositories through settlement; independent single-target operator retry with operator/repeated-try attachment; overlapping waves; publishing-actor subwave tree. Automatic shared-publisher retries keep per-slot roots. Catalog changes during building or publication waiting cannot steal the earlier result's cause. A settled piece remains byte-identical after future work.
- A mid-wave subscriber reconstructs current/running rows against MariaDB; every returned settled-piece column matches MariaDB. On the production restore, the union of current rows, four pieces and legacy identities reconstructs **every available row column**, including 24,349 artifact splits and 24,349 inventory rows. [Coverage and upgrade evidence](waves-history-row-coverage.json).
- REST gzip/deflate negotiation, streaming decompression before a later event or EOF, immutable ETag/304, browser-cache second load at zero transfer, and all current-page navigation at zero data requests.
- Six pages × 390/768/1440 px, a real 60-second live minute: pointer row and focused history link keep their viewport position while failure text and histories grow/shrink. Native mouse matrix clicks succeed after loading and after expansion. No horizontal page overflow, dynamic section maximum heights or internal section scrolling. Native Wave wheel/zoom/pan/pinch/track/thumb/edge/key/playback input verified. Delayed piece loading shows whole-scope placeholders, then mounts all computed data together. [Release browser evidence](waves-history-layout-release.json), [sanitizer evidence](waves-history-layout-sanitized.json).
- C++ formatting and diff checks pass. Canonical formatting/analysis settings match the shared baseline; the existing CMake discovery adjustment includes `ci/*.cmake`. SPEC hash remains `59835383fae16f8a6c4976144daf82716e790af0ee2beb2edf9264bb45f7b2ef`.

## Production line accounting

The ceiling stays **9,382**. Final production is **9,013**: 8,755 source/asset/generator lines + 258 DDL, a reduction of **369**. Generated bindings: 719 lines reported separately.

| Category, against the 9,382 baseline | Lines |
| --- | ---: |
| Schema and causes, added/replacement lines | +286 |
| Settling and pieces, added/replacement lines | +419 |
| Snapshot and compression, added/replacement lines | +434 |
| Pages, added/replacement lines | +1,207 |
| Removed/replaced mechanisms, all deleted lines | −2,715 |
| Net | −369 |

This is gross addition/deletion accounting, not compressed source or excluded production responsibilities. Tests: +1,032 / −879 = **+153 net**. [Per-file accounting](waves-history-lines.json). No technical deviation from the size gates or requested behavior is proposed.

## Review material and retained work

[Screenshots: all six pages at all three widths](../screenshots/waves-history/). The draft PR embeds all six 1440 px pages; 390/768 px full-page captures remain in that directory.

Persistent agent builds remain at `/home/voc/projects/snodec/build/codex/core-ci/waves-history-release` and `waves-history-sanitized`. GCC, Release and Debug with `-fsanitize=address,undefined -fno-omit-frame-pointer`; dependencies discovered through their CMake package interfaces. Private MariaDB instances and test daemons are stopped/removed by their harnesses. The retained dump and compact external verification evidence are under `/tmp/codex/artifacts/core-ci/waves-history/`; no database dump or restored data is committed.

Owner review is the remaining gate. The code is not installed or deployed, and no production tag, release or merge has been created.
