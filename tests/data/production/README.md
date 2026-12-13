# Production contract fixtures

This directory preserves the package graph captured on **2026-11-15**
for discovery tests. The eight input files are byte-for-byte copies from
the default-branch HEADs below. Packages supplied `ci/registry.json` and `ci/targets.json`.
Each source repository supplied its schema-1 `ci/packages.json`. The
[origin map](origins.json) identifies the captured commits.

The historical [S17_ProductionContract test](https://github.com/SNodeC/core-ci/blob/3dda0d6a1524878c19aaf00c812a1743758a8db6/tests/S17_ProductionContract.cpp)
simulated both release discovery at those commits and bootstrap without
tags. That revision adapted the declarations to schema 2 in memory.
The current suite no longer runs S17. For live browser tests see the
[dashboard fixture](../../dashboard/fixture.py). For a database replay
see [retained history](../../dashboard/README.md#reconstruct-a-retained-history).

| Repository | Branch | HEAD |
| --- | --- | --- |
| SNodeC/Packages | main | baa8f8962bb5597d333bb2fc6e702d2b1a98618b |
| SNodeC/snode.c | master | 652e9599e8809f403d717dd7c167ace7df0b7220 |
| SNodeC/mqttsuite | master | 1ae362c2d0a6a1c3753e47c7dae831bdfeac620a |
| SNodeC/snode.c-idp | main | 42f8ef282d6c91ea79cc55ff2c39f2703184ba92 |
| SNodeC/core-ci | main | e2d2da4ab9bd927d16de5bb14170b4b0ea9a3772 |
| SNodeC/AISuite | master | eaeae228e3b8ddd780edf462d2cd6f7aa9e2b5b3 |
| SNodeC/CodexUI | master | 93eff0eaa1e910e6ad9102643d69d49b54f30b21 |

Expected package×target units: snodec 40, mqttsuite 40, snodec-idp 26,
core-ci 25, aisuite 26, codexui 16; total 173 across 40 catalog targets.

Keep these files and counts together. Refreshing one declaration from
today’s default branch would mix different points in time. For a new
capture, record the source commits, compare the bytes at each path and
verify the complete target set and per-package counts separately. Use the
[current declaration](../../../ci/packages.json) for core-ci packaging decisions.
