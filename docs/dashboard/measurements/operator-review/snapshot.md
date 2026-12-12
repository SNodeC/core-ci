# Snapshot accounting

The retained schema 25 dump was upgraded in an isolated database. Each row below includes that table’s keys and rows as a standalone payload. Whole snapshots also include the identity and summary directories. Gzip uses level 6 across each payload, so column totals do not add up to the whole compressed snapshot.

| Table | Rest rows | Raw B | Gzip B | Largest running rows | Raw B | Gzip B |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| artifact_splits | 0 | 0 | 0 | 3,660 | 2,468,332 | 265,681 |
| attempt_actions | 49 | 2,841 | 269 | 49 | 2,841 | 269 |
| attempt_parents | 172 | 3,016 | 672 | 174 | 3,050 | 677 |
| attempt_timings | 3,220 | 103,861 | 13,026 | 3,220 | 103,861 | 13,026 |
| attempts | 884 | 525,968 | 101,725 | 927 | 548,997 | 104,911 |
| availability_changes | 222 | 25,940 | 2,098 | 222 | 25,940 | 2,098 |
| control | 1 | 128 | 124 | 1 | 128 | 124 |
| dispatch_changes | 1 | 132 | 113 | 1 | 132 | 113 |
| documents | 1,517 | 125,970 | 8,775 | 1,558 | 129,496 | 9,163 |
| edges | 3,688 | 54,524 | 10,927 | 3,688 | 54,524 | 10,927 |
| frozen_bindings | 943 | 25,996 | 3,905 | 943 | 25,996 | 3,905 |
| inventory | 0 | 0 | 0 | 3,660 | 804,023 | 197,247 |
| item_pending_parents | 0 | 0 | 0 | 0 | 0 | 0 |
| item_state_change_parents | 883 | 13,850 | 4,232 | 1,232 | 19,783 | 5,692 |
| item_state_changes | 884 | 153,627 | 9,111 | 1,233 | 211,086 | 12,867 |
| items | 884 | 259,107 | 49,015 | 884 | 259,107 | 49,015 |
| outputs | 1,438 | 139,564 | 14,991 | 1,438 | 139,564 | 14,991 |
| packages | 6 | 312 | 152 | 6 | 312 | 152 |
| pass_events | 0 | 0 | 0 | 0 | 0 | 0 |
| passes | 1 | 95 | 100 | 1 | 95 | 100 |
| prerequisite_selection_parents | 0 | 0 | 0 | 0 | 0 | 0 |
| prerequisite_selections | 185 | 22,830 | 1,776 | 185 | 22,830 | 1,776 |
| publication_items | 1 | 192 | 141 | 193 | 19,637 | 1,296 |
| publication_retirements | 0 | 0 | 0 | 0 | 0 | 0 |
| publications | 1 | 309 | 235 | 42 | 10,600 | 2,030 |
| releases | 31 | 51,381 | 3,323 | 31 | 51,381 | 3,323 |
| repositories | 6 | 10,200 | 1,610 | 6 | 10,200 | 1,610 |
| requests | 1,516 | 311,452 | 78,689 | 1,516 | 311,452 | 78,689 |
| restores | 0 | 0 | 0 | 0 | 0 | 0 |
| retention_marks | 0 | 0 | 0 | 0 | 0 | 0 |
| revision_seeds | 1,045 | 68,141 | 4,043 | 1,045 | 68,141 | 4,043 |
| rollback_members | 4,311 | 65,739 | 10,133 | 4,311 | 65,739 | 10,133 |
| rollback_points | 4 | 597 | 291 | 44 | 6,317 | 1,682 |
| state_acknowledgements | 49 | 2,832 | 257 | 49 | 2,832 | 257 |
| targets | 40 | 35,539 | 4,927 | 40 | 35,539 | 4,927 |
| wave_event_registrations | 0 | 0 | 0 | 0 | 0 | 0 |
| wave_event_targets | 0 | 0 | 0 | 0 | 0 | 0 |
| wave_events | 0 | 0 | 0 | 1 | 240 | 167 |
| writer_state_changes | 1 | 186 | 146 | 1 | 186 | 146 |

| Complete payload | Raw B | Gzip B |
| --- | ---: | ---: |
| At rest | 2,322,515 | 362,182 |
| Largest treated as running | 5,723,042 | 839,940 |
| piece-1.json | 3,665,665 | 524,338 |
| piece-2.json | 105,993 | 15,111 |
| piece-3.json | 36,657 | 6,266 |
| piece-4.json | 44,021 | 7,080 |
