# Current-state snapshot measurements

Final schema-26 projection on the retained production dump, upgraded in place in a socket-only private MariaDB. The epoch and both recorded retry facts are preserved. Snapshot, pieces and legacy identities reconstruct every available database row column; signed execution document bodies remain excluded by SPEC.

| Table | Rest rows | Rest raw B | Rest gzip B | Largest running rows | Running raw B | Running gzip B |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| artifact_splits | 0 | 0 | 0 | 3660 | 2468332 | 265681 |
| attempt_actions | 49 | 2841 | 269 | 49 | 2841 | 269 |
| attempt_timings | 3220 | 103861 | 13026 | 3220 | 103861 | 13026 |
| attempts | 884 | 526025 | 102273 | 886 | 527141 | 102426 |
| availability_changes | 222 | 25940 | 1912 | 222 | 25940 | 1912 |
| control | 1 | 128 | 124 | 1 | 128 | 124 |
| dispatch_changes | 1 | 132 | 113 | 1 | 132 | 113 |
| documents | 1517 | 125970 | 8775 | 1517 | 125970 | 8775 |
| edges | 3688 | 54524 | 10927 | 3688 | 54524 | 10927 |
| frozen_bindings | 943 | 25996 | 3905 | 943 | 25996 | 3905 |
| inventory | 0 | 0 | 0 | 3660 | 804023 | 197247 |
| item_state_changes | 884 | 150975 | 9118 | 1233 | 207387 | 12852 |
| items | 884 | 277671 | 48978 | 884 | 277671 | 48978 |
| outputs | 1438 | 139564 | 14991 | 1438 | 139564 | 14991 |
| packages | 6 | 312 | 152 | 6 | 312 | 152 |
| passes | 1 | 108 | 108 | 1 | 108 | 108 |
| prerequisite_selections | 185 | 22275 | 1792 | 185 | 22275 | 1792 |
| publication_items | 1 | 167 | 130 | 1 | 167 | 130 |
| publication_retirements | 0 | 0 | 0 | 0 | 0 | 0 |
| publications | 1 | 309 | 235 | 1 | 309 | 235 |
| releases | 31 | 51381 | 3323 | 31 | 51381 | 3323 |
| repositories | 6 | 10200 | 1610 | 6 | 10200 | 1610 |
| requests | 1516 | 311452 | 78689 | 1516 | 311452 | 78689 |
| restores | 0 | 0 | 0 | 0 | 0 | 0 |
| retention_marks | 0 | 0 | 0 | 0 | 0 | 0 |
| revision_seeds | 1045 | 68141 | 4043 | 1045 | 68141 | 4043 |
| rollback_members | 4311 | 65739 | 10133 | 4311 | 65739 | 10133 |
| rollback_points | 4 | 597 | 291 | 4 | 597 | 291 |
| state_acknowledgements | 49 | 2832 | 257 | 49 | 2832 | 257 |
| targets | 40 | 35539 | 4927 | 40 | 35539 | 4927 |
| wave_event_registrations | 0 | 0 | 0 | 0 | 0 | 0 |
| wave_event_targets | 0 | 0 | 0 | 0 | 0 | 0 |
| wave_events | 0 | 0 | 0 | 1 | 213 | 164 |
| writer_state_changes | 1 | 165 | 139 | 1 | 165 | 139 |

| Complete row payload and identity directories | Raw B | Gzip B |
| --- | ---: | ---: |
| At rest | 2227569 | 349923 |
| Largest wave treated as running | 5560160 | 819006 |

| Settled piece | Raw B | Gzip B |
| --- | ---: | ---: |
| piece-1.json | 3571870 | 509104 |
| piece-2.json | 89201 | 12527 |
| piece-3.json | 13177 | 2135 |
| piece-4.json | 20557 | 2877 |

4 settled pieces; median 54879 raw / 7702 gzip bytes. Per-table gzip includes the key/row envelope and is not additive. Gzip uses level 6. Empty tables transmit no row payload. Whole-SSE framing and session/action metadata are accounted for in [the review gate](waves-history-review.md).

Current state retains catalog identities, items, current tries and timings, frozen bindings, output references and current availability, latest state/selection records, current/failed writers, retained restore points, acknowledgements, dispatch head, revision floors and current pass. Running-wave history uses the same ownership index as settled pieces. No artifact_splits or inventory rows occur at rest. Identity directories preserve links and topology without loading historical row bodies; state-change identity lists are emitted only for running waves.

Build Details uses the selected try’s artifact_splits and its outputs’ inventory. Running rows come from the snapshot; settled artifacts come from the try’s wave, inventory from its output’s originating wave. A publication retry can own inventory separately. A reused frozen request and bindings stay in the first attempt’s wave; historical retry navigation follows that document identity too. Pre-wave rows use the build/try identity endpoint. Current navigation needs no history request; historical/detail requests fetch whole immutable pieces once, then use the browser cache. Every committed change remains in the stream.

Across 1,589 build tries, 1,438 have artifact and inventory rows. Full per-try row slices (including key envelopes):

| Table | Median rows | Median raw B | Median gzip B | Largest rows | Largest raw B | Largest gzip B |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| artifact_splits | 2 | 2539 | 689 | 79 | 118806 | 8146 |
| inventory | 2 | 436 | 257 | 79 | 19923 | 4349 |

Example `core-ci/2.2.1/debian-trixie-amd64`, attempt 1785: one artifact row, 1,215 raw / 437 gzip bytes; one inventory row, 272 raw / 214 gzip bytes. Both come from wave №2’s piece (89,201 raw / 12,527 gzip bytes). These slices are accounting figures, not new scoped endpoints. [Build-slice evidence](waves-history-build-slices.json).

No SPEC change. This fixes row ownership at the projection boundary and removes the window predicate. These implemented measurements supersede the stopped preflight candidate.
