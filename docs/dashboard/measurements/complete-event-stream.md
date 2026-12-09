# Complete event stream review

PR #117 merged at `0708e22ab5a6f3eeddb3144e467f639c7878ed57`. This prototype replaces the dashboard-specific projection. Its invariant is that subscribers applying the same ordered commits to the same snapshot agree with MariaDB at that version.

## What travels

| Fact | Source and delivery |
| --- | --- |
| Committed rows | The generated bindings name tables, keys and columns. The persistence change mask compares the final transaction value with the installed pre-transaction row. An insert sends the key and all allowed non-key columns. An update sends the key and only the changed columns. A deletion sends the key and a JSON null. A column set to null travels as a member with a null value. |
| Edges | The existing C++ graph owns the two-key relation. Its inserts and deletes travel in the same row format. Edges have zero non-key columns. Giving them a second row container would duplicate one entry for every edge. The late comparison checks all of them. |
| Secrets | The entire deny list is `documents.body`, the frozen execution document distributed on the signed claim path. Primary keys, public artifact digests, identities and served checksums travel. The schema audit found no other secret-bearing column. Service credentials and signing keys live outside these tables. |
| Owner actions | The daemon supplies the allowed actions for a current failed item in the snapshot and only changed lists on subsequent commits. Playback disables both actions. This prototype retains attempt-bound acknowledgement. |
| Resume | Each commit has a time, version and native SSE ID containing a 128-bit daemon run identifier and the version. All authorized clients share the encoded patch. A 250 ms delivery batch preserves each commit's frame. Restart, eviction or an uncertain database reload requires a new snapshot. |
| Scope | The snapshot supplies the relational base, current attempts and facts, plus the selected window. The scoped endpoint supplies older attempts, timing and action rows, state and availability changes, writer history, selections and other scoped records. The browser joins by primary and foreign keys. A delayed history response fills missing columns and cannot overwrite a newer value already delivered by SSE. |
| Runtime status | Capacity, daemon identity, authenticated session, discovery readiness and service errors are daemon facts. They remain outside table rows. Heartbeats are SSE comments. |

The generator enforces the SPEC's key-only `edges` schema. Adding a non-key column there would require an explicit change to the graph model and currently fails generation. Other generated relations share one change projector. The stream excludes zero additional columns.

There is one serialized history buffer per daemon. At 63,210 patch B/min, 1,048,576 bytes retain approximately **16.59 minutes**. Burst ingestion can shorten that interval. The cap covers frame strings, excluding container bookkeeping, socket buffers and the temporary string for a flush. No database change log was added. [Projection](../../../persistence/StateSql.cpp) · [Transport](../../../app/Dashboard.cpp) · [Browser store](../../../app/dashboard/rows.js)

## Why the transfer is about 64 KB/min

GitHubSim default scenario, seed 1, 20 slots, real time. The subscriber joined at full occupancy with `window=all`. These counts include SSE frame bytes before HTTP chunking and TLS.

| Capture | Seconds | Patch frames | Patch bytes | Patch B/min | Initial snapshot bytes |
| --- | ---: | ---: | ---: | ---: | ---: |
| Merged-dashboard benchmark | 60.217 | 66 | 135,440 | 134,951 | See linked benchmark |
| Instrumented repeat of the original 63,900 B/min observation | 60.172 | 184 | 64,608 | 64,423 | 155,612 |
| With committed prerequisite selections | 60.340 | 183 | 64,362 | 63,999 | 189,488 |
| Final executable, same scenario | 60.306 | 178 | 63,533 | **63,210** | **189,488** |

The initial 63,900 observation preserved only its aggregate. The repeat retained every frame. Its table and column reports account for all 64,608 bytes. The two samples vary with the scheduler and GitHub response timings. [Original repeat by table](row-stream-tables.csv) · [By column and operation](row-stream-columns.csv) · [Merged-dashboard benchmark](mockup-review.md#sse)

In the 63,999 B/min capture, 344 row mutations accounted for 43,691 bytes. Encoded column names and new values alone took 34,784 bytes. The remaining 8,907 row bytes covered table names, keys, containers and punctuation. The commit metadata and SSE envelopes took another 20,671 bytes. The largest table was attempts at 20,931 bytes, followed by item state history at 5,497 and artifact splits at 5,142. This accounts for the gap from the 5 KB/min estimate using actual transmissions. The normalized first minute including its initial snapshot was 252,420 B/min. [Prototype by table](row-stream-gate-tables.csv) · [Every transmitted column, bytes and change count](row-stream-gate-columns.csv)

The timer-driven column was `attempts.poll_at`. Beyond its initial value on 20 inserts, 81 deadline updates occupied 1,620 bytes of column data. Of these, 45 were the only change in their commit. Their complete frames occupied 6,895 bytes. The other 36 updates accompanied run discovery. Successive deadline updates for the same attempt were 11–18 seconds apart in this sample. The simulator configures a two-second poll delay, while the daemon default is five minutes. Passes opened or completed on scheduler activity. No periodic progress, last-seen or heartbeat column appeared in this capture. All committed deadlines remain in the stream. The independent subscriber rejects any repeated unchanged column on an update.

Server timing used a link-time wrapper around the production post-commit dashboard callback. The steady-clock measurement includes action comparison, projection, JSON encoding and retention. It excludes database execution, deferred flush, socket delivery and logging the measurement. In the 179 callbacks strictly inside the capture's first and last wall-clock seconds, mean time was 33.5 µs, median 29.0 µs, p95 66.4 µs and maximum 153.0 µs. The boundary seconds are excluded because the timing log uses wall-clock seconds to associate entries with the wire capture. The final executable repeated the same scenario after the reload-readiness fix. Across 176 interior callbacks, mean was **31.4 µs**, median **27.5 µs**, p95 **59.9 µs** and maximum **115.5 µs**. A separate SQL comparison matched 1,292 rows at version 206 on that executable. [Final wire and timing totals](row-stream-final.json) · [Final column bytes and counts](row-stream-final-columns.csv)

## Selection table proposed for owner review

Schema 22 upgrades to 23 in place. The prototype table is append-only. A change to a prerequisite's selected producer or concrete output writes a record in the same transaction. An unselected prerequisite has a null producer. A selected producer waiting for an output has a null output. Taking a request clears its outstanding selection and the request's frozen bindings take over. When multiple evaluations happen in one transaction, only the final committed difference is recorded. A repeated pass with the same vector adds zero rows. Earlier databases acquire records on evaluation. Their pre-upgrade selection history remains unknown.

```sql
CREATE TABLE IF NOT EXISTS prerequisite_selections (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    item_id BIGINT UNSIGNED NOT NULL REFERENCES items(id),
    prerequisite VARCHAR(100) NOT NULL,
    producer_id BIGINT UNSIGNED REFERENCES items(id),
    output_id BIGINT UNSIGNED REFERENCES outputs(id),
    bound_at BIGINT NOT NULL,
    INDEX (item_id,prerequisite,id)
) ENGINE=InnoDB;
```

The optional output FK distinguishes two revisions of the same producer. It costs one nullable BIGINT per selection plus its foreign-key index. The first prototype snapshot had 322 selection rows and 1,155 total rows; the earlier snapshot had 833 rows. The difference in wire size was 33,876 bytes. The prototype minute had zero new selection rows. The late cutoff contained 585 selection records. [DDL](../../../adapters/mariadb/Schema.sql#L220) · [Scheduler tests](../../../tests/SchedulerTests.cpp)

SPEC lines 139–144 define downstream membership, lines 184–191 define the generic stream and scoped history, lines 263–271 currently say take-on persists its selection “only in frozen_bindings”, and lines 293–301 define same-target selection and the committed pick. The prototype records pre-pick choices separately from that immutable take-on contract. Lines 471–479 describe the older view-shaped projection and per-stream numbering. The newer amendment and the owner's run/version resume decision govern the prototype. The proposed schema awaits owner review. [SPEC](../../../SPEC.md)

## Browser and integration checks

The comparison used one local database containing a published build, a claimed build, a publication and paused dispatch. Both daemons read the same underlying records across the upgrade. Chrome loaded each revision's own HTML, CSS, font and JavaScript. The fixture synchronized the daemon start time and observation time. For reproducible font rasterization, both captures waited for Geist and a complete layout and paint. The 15 RGB comparisons each had **zero differing pixels**. Each pair shows main on the left and the prototype on the right. [Pixel counts](row-stream-visual.csv)

| Page | 1440 px | 900 px | 760 px |
| --- | --- | --- | --- |
| Overview | [Pair](../screenshots/complete-stream/overview-1440.png) | [Pair](../screenshots/complete-stream/overview-900.png) | [Pair](../screenshots/complete-stream/overview-760.png) |
| Repository | [Pair](../screenshots/complete-stream/repository-1440.png) | [Pair](../screenshots/complete-stream/repository-900.png) | [Pair](../screenshots/complete-stream/repository-760.png) |
| Release | [Pair](../screenshots/complete-stream/release-1440.png) | [Pair](../screenshots/complete-stream/release-900.png) | [Pair](../screenshots/complete-stream/release-760.png) |
| Build | [Pair](../screenshots/complete-stream/build-1440.png) | [Pair](../screenshots/complete-stream/build-900.png) | [Pair](../screenshots/complete-stream/build-760.png) |
| Publication | [Pair](../screenshots/complete-stream/publication-1440.png) | [Pair](../screenshots/complete-stream/publication-900.png) | [Pair](../screenshots/complete-stream/publication-760.png) |

During a separate live wave, Chrome sampled each viewport every second for 60 seconds. Across 194 patches from version 680 to 874, the headline, attention, relations, graph, details and lanes headings each moved 0 px. The matrix row for `snodec/5.0.0` moved 0 px relative to its scroll area. Its Debian forky amd64 target retained the identical DOM focus and stayed under the pointer. The 900 and 760 px runs kept a 15 px matrix scroll offset throughout. [All 183 observations](row-stream-layout.csv)

Targeted tests covered same-value suppression, both authorized subscribers, reconnect from a retained token, eviction, daemon restart, a quiet minute with two heartbeat comments, authentication expiry and revocation, completion timings, publication and restore history, action availability, scoped producer changes, in-place migration and Browser playback. The default-wave comparison used an independent subscriber, a MariaDB consistent snapshot, and identical daemon versions bracketing the SQL read. At version **1,141**, all **3,463 rows across 30 tables** matched, with zero row, column or key differences. These included 872 item-state records, 585 selection records, 267 rollback memberships, 174 dependency edges, 158 attempts and 128 frozen bindings. An earlier run at version 1,120 independently matched 3,392 rows across the same 30 tables. The late comparison checks all tables, including the empty ones. [Counts by table](row-stream-late-cutoff.json) It does not reconstruct past values that MariaDB overwrote before subscription. Poll deadlines and transient GitHub observations retain their latest values after restart. The current dashboards need no historical deadline sequence. The pre-pick producer choice was the missing playback fact addressed by this prototype. [Subscriber and SQL comparison](../../../tests/stream_rows.py)

The comparison establishes equality at a cutoff. It cannot prove that every past value is reconstructible after restart. Repository declarations and target environments have current rows; a release also keeps its pinned declaration. The default scenario did not replace catalog definitions during playback. Reconstructing arbitrary former catalog labels or pre-admission declarations would require historical records for those definitions. No such table or general change log was added. The simulator also left some tables empty at this cutoff. Focused integration tests exercised retry/acknowledgement records, completion timings, and restores separately.

## Line accounting

| Production source | Merged main | Prototype | Change |
| --- | ---: | ---: | ---: |
| C++ implementation and headers | 6,493 | 6,375 | −118 |
| Browser JavaScript | 1,751 | 1,853 | +102 |
| CSS | 177 | 177 | 0 |
| HTML | 50 | 50 | 0 |
| Binding generator | 92 | 90 | −2 |
| DDL | 218 | 228 | +10 |
| **Total** | **8,781** | **8,773** | **−8** |

The production diff added 699 lines and removed 707. Tests added 412 and removed 234. Generated bindings are 627 lines, counted separately by the existing gate. The production ceiling remains 8,781.

The queued state-bound acknowledgement and root-cause presentation are separate work. The line-numbered amendment inventory reproduces the existing SPEC passages for the owner. [Acknowledgement amendment inputs](acknowledgement-spec-passages.md)

## State acknowledgements and A4 review

Schema 24 ties an acknowledgement to the primary key of an item state change. Failed and blocked builds use the same operation. Retrying targets the current failed attempt. Schema 23's attempt actions remain readable. The upgrade also carries an acknowledgement of the current failed attempt onto its current state record. A copied GitHubSim database preserved state 378, attempt 1, operator `simulator`, and Unix timestamp 1796850393. The older migration fixture verified the case with an unknown operator and time. [Schema](../../../adapters/mariadb/Schema.sql) · [Upgrade checks](../../../tests/scheduler_http.py)

The scheduler records cycle member IDs and conflicting output IDs when it discovers them. A change to a prerequisite selection or revision gives the item a new state record even if its state label stays the same. The scoped endpoint includes the blocker history needed to follow a chain at the cursor. Tests cover a four-member cycle, its downstream consumer, a closure with two different outputs of the same package, and two consumers of one dependency missing OpenWrt registration. A separate declaration names `not-yet-registered` when the consumer is the only package row. This is the concrete case for keeping `prerequisite_selections.prerequisite` as a VARCHAR. [Scheduler cases](../../../tests/SchedulerTests.cpp) · [Chrome playback checks](../../../tests/dashboard/timeline.mjs)

In the failure scenario, the operator acknowledged `snodec/4.2.2/debian-trixie-amd64` after the simulator reported a failed build and `aisuite/2.0.0/debian-trixie-amd64` while it lacked an in-range producer. Retrying the first build ended its acknowledgement. The second stayed acknowledged until the fixture exposed the existing SNode.C 5.0.0 tag to reconciliation. Its selected producer became `snodec/5.0.0/debian-trixie-amd64` and its acknowledgement lapsed. The fixture controlled tag visibility through the local simulator API. The subscriber received both acknowledgement inserts and matched MariaDB across all 31 tables and 2,561 rows at version 453, excluding the signed execution document. A separate default wave matched 3,672 rows at version 1,162.

With the default scenario, seed 1 and 20 slots, the final wire capture contained 64,138 patch bytes in 177 frames over 60.147 seconds, or **63,981 B/min**. The initial All snapshot was 214,045 bytes for 1,262 rows. The earlier capture on this branch was 63,210 B/min and 189,488 snapshot bytes for 1,155 rows. The 1 MiB history buffer covers about 16.4 minutes at the latest measured rate.

| Change since the first stable wave at `f14ae6d` | Net production lines |
|---|---:|
| Schema, generated-row registration and upgrade | +6 |
| Scheduler facts and transitive blocker history | +71 |
| State-bound acknowledgement, action eligibility and playback markers | +47 |
| Root grouping in the browser | +26 |
| Shared header and favicon | +7 |
| **Total** | **+157** |

The implementation removes the attempt-bound acknowledgement write path, the browser's inference of current acknowledgement from attempt history and repeated migration version callbacks. Production totals are 6,460 C++ lines, 1,911 JavaScript, 177 CSS, 57 HTML, 91 generator and 234 DDL. The sum is **8,930**. The existing ceiling is **8,781**. The proposed ceiling is **8,930**, pending owner decision. Tests grew by 167 net lines. Generated bindings account for a separate 644 lines.

Chrome measured an 18 × 18 px header mark, a 6 px gap to the text and a 44 px header. The blue C remains discernible at 1×. The favicon uses the supplied data URL. The dashboard response had no Content-Security-Policy header, and the light and dark native tabs rendered the icon. The authorization entry returned a 302 redirect and a failed callback returned plain text with status 401. [1× header](../screenshots/logo/header-1x.png) · [2× header](../screenshots/logo/header-2x.png) · [Light tab](../screenshots/logo/tab-light.png) · [Dark tab](../screenshots/logo/tab-dark.png)

The six headings and the selected SNode.C 5.0.0 matrix row each moved **0 px** at 1440, 900 and 760 px. Chrome recorded 61 samples per width through 183 patches. The Debian forky amd64 target retained focus and stayed under the pointer. [All 183 samples](a4-live-layout.csv)

[Overview](../screenshots/logo/page-overview.png) · [Repository](../screenshots/logo/page-repository.png) · [Release](../screenshots/logo/page-release.png) · [Build](../screenshots/logo/page-build.png) · [Publication](../screenshots/logo/page-publication.png) · [Dispatch history](../screenshots/logo/page-dispatch.png)
