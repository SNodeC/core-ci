# Waves history: measurement gate, 11 December 2026

Stopped before implementation: retaining the existing current-state predicate yields
a snapshot above the owner's 1 MB gzip limit. No schema, daemon, dashboard, version,
or test code has changed. Both hash-checked SPEC amendments are committed.

## Source and method

- Canonical checkout: `/home/voc/projects/snodec/core-ci`, branch `waves-history`,
  based on `main` at `5ab450ea9a326d52be244d86381b54d1facf2da5` (2.2.1).
- SPEC commits: `60a276d` (waves), `d3575fb` (growing sections).
  Final SPEC SHA-256:
  `59835383fae16f8a6c4976144daf82716e790af0ee2beb2edf9264bb45f7b2ef`.
- One completed production dump, using OS/database account `coreci` and
  `mariadb-dump --single-transaction --skip-lock-tables --skip-add-locks`.
  Retained on `core.vchrist.at` at
  `/var/backups/core-ci-waves-history-20261211.sql`.
  Size: 130,332,352 bytes; SHA-256:
  `26e819eda9c17e4493fb04de1e7956caad9aa1a2dd4050a1ee7dea9b1d426930`.
- An initial authentication failure produced an empty file, because MariaDB ignored
  the in-memory credential file's mode. After checking that the backup was still
  empty, its credential permissions were corrected and the dump completed into the
  same file. No database rows, service settings, dispatch state or other production
  files were changed.
- Local dump copy has the same checksum. Restored with the existing socket-only
  disposable MariaDB harness, with its own data directory and socket. Rows were
  exported from that restore; both disposable instances (including one failed
  extraction) were stopped and removed. No daemon was started against production.
- The restored database has schema 25, 884 items, 1,879 attempts, two admission
  events, two recorded operator retries, no unsettled attempts and no pending event
  IDs. All 1,438 outputs remain effective.
- Measurement uses compact UTF-8 JSON with the existing key/column row protocol and
  gzip level 6. Figures exclude HTTP/SSE framing and action metadata. These are
  pre-implementation payload measurements, not measurements of new HTTP endpoints.
- First attempts receive their request's recorded cause in the model. Triggering
  bindings lead to their recorded output's artifact attempt. The two recorded retry
  actions produce separate roots, with their recorded time, operator and repeated
  attempt. Other unknown causes stay unknown; dates do not assign causes.
- Piece figures conservatively include supporting histories for touched items and
  writer documents. They are payload bounds, not a verified exact causal partition.
  Schema-26 migration and immutable-piece completeness have not been implemented
  or verified.

## Payload sizes

All sizes below are bytes. MB means 1,000,000 bytes.

| Payload | Raw | Gzip |
| --- | ---: | ---: |
| Snapshot, no running waves, existing current-state predicate | 24,935,115 | 3,536,014 |
| Snapshot, largest recorded wave treated as running | 25,098,014 | 3,548,646 |
| Diagnostic: current snapshot without artifact_splits and inventory | 2,735,364 | 450,758 |
| Diagnostic: that projection plus largest running wave | 6,170,536 | 928,228 |
| Current artifact_splits, standalone table projection | 16,926,371 | 1,775,659 |
| Current inventory, standalone table projection | 5,273,462 | 1,309,503 |

The current-state predicate is `currentAttempt` in `persistence/StateSql.cpp`, with
current history heads and no selected Timeline window. It retains all 24,349 artifact
rows through published outputs, and all 24,349 inventory rows still describe
effective outputs. Removing old wave histories alone cannot meet the limit: the
inventory table by itself exceeds it. Removing both bulk tables from the current
projection removes 22,199,751 raw bytes. The diagnostic running-wave projection
still includes that wave's bulk rows.

The owner's production baseline was 25.4 MB raw for the snapshot, including 16.9 MB
artifact_splits and 5.3 MB inventory; repository navigation was 16.9 MB and release
navigation 3.96 MB, with no compression. New page navigation, browser cache,
streaming compression and reload transfer sizes remain unverified at this gate.

| Candidate piece | Build attempts | Writer attempts | Raw | Gzip |
| --- | ---: | ---: | ---: | ---: |
| Wave 1, snodec 5.0.1 admission and recorded refresh descendants | 173 | 41 | 3,723,942 | 524,145 |
| Wave 2, core-ci 2.2.1 admission | 25 | 10 | 134,030 | 17,664 |
| Retry root from attempt 1817, recorded operator `1` | 1 | 1 | 15,594 | 2,640 |
| Retry root from attempt 1755, recorded operator `1` | 1 | 1 | 23,180 | 3,449 |

Four candidate pieces: median 78,605 raw / 10,556.5 gzip bytes; largest 3,723,942
raw / 524,145 gzip bytes. No candidate piece approaches the 5 MB gzip gate. The
largest recorded cause tree crosses all six repositories. Retry root numbers in
the prototype are provisional, not IDs written to any database.

## Build page and the decision

`app/dashboard/rows.js`, `app.js` and `timeline.js` read zero artifact_splits or
inventory rows. Build presentation uses attempts, timings, requests, bindings,
output identities, state changes, releases and targets. Bulk rows are scheduler
and publication facts, not inputs to the existing Build presentation.

For full fact access, artifacts belong with the producing try and its wave;
inventory is linked through outputs and their artifact attempts/publications.
Pre-wave facts require build/try access, as specified by the amendment. Neither
the new piece endpoint nor that complete legacy-try access is implemented yet.

Recommendation at this gate: omit artifact_splits and inventory from the
current-state browser projection, keep them for running waves, and retain access
through settled pieces and pre-wave tries. The measured candidate is 928,228 gzip
bytes with the largest wave running, leaving 71,772 bytes below the 1 MB limit
before framing and action metadata. This requires an explicit decision about the
meaning of the current-state snapshot before implementation proceeds. The alternative
is to retain those current rows and reconsider the payload model and size gate.

## Accounting and retained evidence

Production remains exactly 9,382 lines: core 3,318; persistence 479; adapters 1,375;
app/dashboard 3,954; DDL 256. Production delta 0; test delta 0. No ceiling change.
Requested change categories (schema and causes; settling and pieces; snapshot and
compression; pages; removed mechanisms) each have implementation delta 0 at this
pre-implementation gate. Release and sanitizer suites were not run on documentation
changes. No push, PR, tag, installation, merge or deployment occurred.

Private evidence is outside the repository in
`/tmp/codex/artifacts/core-ci/waves-history/` (directory mode 0700):
`production.sql`, `inspect_dump.py`, `restore-inspection.log`, `measure.py`,
`measurement.log`, `measurements.json`, source rows and serialized candidate
payloads. Keep the dump and reproducibility evidence pending this gate; remove
the generated payloads after the model decision or subsequent verification.
