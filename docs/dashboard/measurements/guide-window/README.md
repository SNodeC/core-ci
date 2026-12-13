# PR #126 · Final window qualification

The owner accepted [721a2a4](https://github.com/SNodeC/core-ci/commit/721a2a45d41dfc18f6d7bc4964c3dce94c27686b) with grade 1 (Sehr gut) in all seven dashboard categories and a separate grade 1 for the User Guide’s educational quality. The [illustrated review](../guide-labs/README.md) records those labs and the earlier measurements. This follow-up covers the explicit window request and the [approved amendment](../guide-labs/proposed-spec.py).

## What the operator sees

**Help** requests a separate 1100 × 800 window. The browser may choose a tab. An open guide keeps its reading position while you change dashboard pages. Choose Help again to jump to the relevant chapter. Guide Back returns to your earlier place.

![Keyboard controls and window behavior in the guide](controls-768.png)

## What the browser did

- The [retained browser run](browser-measurements.json) covered six contextual entries at 390, 768 and 1440 CSS px, plus explicit close, reopen and reuse scenarios. For all 23 fresh guide targets, Chrome reported a user-initiated request with the specified dimensions and assigned the guide a different browser window ID from its opener. The dimensions describe the request. The browser controls the final placement.
- The [driver](../../../../tests/dashboard/browser.mjs) checked the opener and top-level page. The [navigation exercise](../../../../tests/dashboard/guide.mjs) checked the same target and document time origin on repeated activation. A single Back restored the original example and 72 px reading offset after two Help clicks. The reader remained usable when the dashboard closed. Live updates, reconnection, Try navigation and Wave playback preserved reading state.
- All 25 chapters, 21 figures, eight interactive chapters and 114 local links were exercised. The guide made zero scheduler requests and opened zero SSE subscriptions. Static document and asset loads are distinct from operational requests. [Design reference results](reference.json) cover 18 entries.
- [Matrix geometry](matrices.json) covers 1,810 square observations in 74 tables at 390, 768, 900, 901 and 1440 px. The maximum measured deviation was 0.140625 CSS px. Current entity navigation transferred zero data bytes. Reopening cached Wave 1 transferred zero bytes.
- [Retained reconstruction](dump-verification.json) compared the snapshot and all four pieces with a private database fixture. The [transport report](transport-measurements.json) measured a 368,633-byte gzip snapshot at rest and a 524,338-byte largest gzip piece. With the largest Wave modeled as running, the gzip snapshot was 844,194 bytes.

## Complete local runs

[Reproduction commands](../../../../tests/dashboard/README.md) cover the Release and Debug builds with SNode.C enabled, private GitHubSim fixtures, Chrome and the retained checks. The Debug build used ASan and UBSan with leak detection and halt-on-error for undefined behavior. Each live run covered 18 page and viewport combinations over a minute. All preserved pointer identity and keyboard focus with 0 px movement and zero live network failures.

| Configuration | Full suite | Live browser |
|---|---|---|
| Release, first run | [43/43](release-1.txt) | [Results](release-1.json) |
| Release, second run | [43/43](release-2.txt) | [Results](release-2.json) |
| ASan and UBSan | [43/43](sanitizer.txt) | [Results](sanitizer.json) |

The [source gate](gate.txt) counted 10,324 of 10,398 lines, including all guide content. Generated bindings account for 786 additional reported lines. Relative to the accepted head, production changed by +2/−2 and executable tests by +12/−1. No C++, schema, scheduling, execution, authorization or dependency contract changed. [Checksums](qualified.sha256) cover SPEC, the owner’s script and every dashboard asset.

These results describe local Chrome with emulated devices. They do not establish physical-device or other browser behavior. The [earlier connection incident](../corrective-review/README.md) and [untraced retained-run timeout](../guide-labs/README.md#what-failed-during-qualification) remain qualified. No raw database, logs containing requests or credentials are included.
