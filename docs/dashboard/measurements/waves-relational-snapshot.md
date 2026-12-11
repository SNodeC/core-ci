# Relational wave payloads

Source `0171cae`. Schema 25→26 on the retained production dump in a private socket-only MariaDB instance. Epoch and both recorded build retries are preserved. Snapshot, pieces and legacy identities reconstruct every available column across all 39 tables; execution-document wire bodies are excluded as SPEC requires.

| Table | Rest rows | Rest raw B | Rest gzip B | Largest-running rows | Running raw B | Running gzip B |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| artifact_splits | 0 | 0 | 0 | 3660 | 2468332 | 265681 |
| attempt_actions | 49 | 2841 | 269 | 49 | 2841 | 269 |
| attempt_parents | 172 | 3016 | 672 | 174 | 3050 | 677 |
| attempt_timings | 3220 | 103861 | 13026 | 3220 | 103861 | 13026 |
| attempts | 884 | 525968 | 101725 | 927 | 548997 | 104911 |
| availability_changes | 222 | 25940 | 2098 | 222 | 25940 | 2098 |
| control | 1 | 128 | 124 | 1 | 128 | 124 |
| dispatch_changes | 1 | 132 | 113 | 1 | 132 | 113 |
| documents | 1517 | 125970 | 8775 | 1558 | 129496 | 9163 |
| edges | 3688 | 54524 | 10927 | 3688 | 54524 | 10927 |
| frozen_bindings | 943 | 25996 | 3905 | 943 | 25996 | 3905 |
| inventory | 0 | 0 | 0 | 3660 | 804023 | 197247 |
| item_pending_parents | 0 | 0 | 0 | 0 | 0 | 0 |
| item_state_change_parents | 883 | 13850 | 4232 | 1232 | 19783 | 5692 |
| item_state_changes | 884 | 153627 | 9111 | 1233 | 211086 | 12867 |
| items | 884 | 259107 | 49015 | 884 | 259107 | 49015 |
| outputs | 1438 | 139564 | 14991 | 1438 | 139564 | 14991 |
| packages | 6 | 312 | 152 | 6 | 312 | 152 |
| pass_events | 0 | 0 | 0 | 0 | 0 | 0 |
| passes | 1 | 95 | 100 | 1 | 95 | 100 |
| prerequisite_selection_parents | 0 | 0 | 0 | 0 | 0 | 0 |
| prerequisite_selections | 185 | 22830 | 1776 | 185 | 22830 | 1776 |
| publication_items | 1 | 192 | 141 | 193 | 19637 | 1296 |
| publication_retirements | 0 | 0 | 0 | 0 | 0 | 0 |
| publications | 1 | 309 | 235 | 42 | 10600 | 2030 |
| releases | 31 | 51381 | 3323 | 31 | 51381 | 3323 |
| repositories | 6 | 10200 | 1610 | 6 | 10200 | 1610 |
| requests | 1516 | 311452 | 78689 | 1516 | 311452 | 78689 |
| restores | 0 | 0 | 0 | 0 | 0 | 0 |
| retention_marks | 0 | 0 | 0 | 0 | 0 | 0 |
| revision_seeds | 1045 | 68141 | 4043 | 1045 | 68141 | 4043 |
| rollback_members | 4311 | 65739 | 10133 | 4311 | 65739 | 10133 |
| rollback_points | 4 | 597 | 291 | 44 | 6317 | 1682 |
| state_acknowledgements | 49 | 2832 | 257 | 49 | 2832 | 257 |
| targets | 40 | 35539 | 4927 | 40 | 35539 | 4927 |
| wave_event_registrations | 0 | 0 | 0 | 0 | 0 | 0 |
| wave_event_targets | 0 | 0 | 0 | 0 | 0 | 0 |
| wave_events | 0 | 0 | 0 | 1 | 240 | 167 |
| writer_state_changes | 1 | 186 | 146 | 1 | 186 | 146 |

| Complete row payload and identity directories | Raw B | Gzip B |
| --- | ---: | ---: | ---: |
| At rest | 2264015 | 358466 |
| Largest wave treated as running | 5664542 | 836237 |

| Settled piece | Raw B | Gzip B |
| --- | ---: | ---: |
| piece-1.json | 3665665 | 524338 |
| piece-2.json | 105993 | 15111 |
| piece-3.json | 36657 | 6266 |
| piece-4.json | 44021 | 7080 |

Four settled pieces; median 75,007 raw / 11,095.5 gzip B. Gzip uses level 6. Per-table envelopes are independently compressed and not additive. Empty tables transmit no row payload.

The snapshot predicate is unchanged: current mutable/head rows plus running-wave rows. Settled artifact and inventory rows stay in their pieces; pre-wave facts remain reachable through identities. The [build-page slice measurements](waves-history-build-slices.json) remain applicable because those row formats and bodies did not change. Native-reference tables are included in row completeness and ownership checks.

The actual complete SSE snapshot measures 2,289,171 raw / 362,430 gzip B; the largest-running model in the session envelope measures 5,686,738 / 839,793 B. Browser first-load, reload, navigation and cache accounting are in the [transport review](waves-relational-review.md).

[Review gate](waves-relational-review.md) · [Coverage and piece measurements](waves-relational-row-coverage.json) · [Actual transport](waves-relational-transport.json)
