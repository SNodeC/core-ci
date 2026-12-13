# Job status and compact rows · 13 December 2026

This is follow-up work on `waves-history` after the merge of [PR #123](https://github.com/SNodeC/core-ci/pull/123). The baseline is `c019505`. Its source tree matches merge commit `68fcd8b`. These measurements concern the branch and local fixtures only.

## Reading the dashboard

The original headline and bar segments used the recorded outcome for urgency, even when the daemon had already classified the target as superseded. The summary put the outcome, review counts and completion ratio into a 150 px column beside a much wider bar. At 1350 px the running dashboard allocated 642 px to that bar.

| Live Overview before the change | Published / supported | Failed | Blocked | Superseded | Also acknowledged | Row height in px |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| AISuite | 75/78 | 2 | 1 | 3 | 2 | 88.47 |
| CodexUI | 64/80 | 16 | 0 | 16 | 12 | 81.92 |
| core-ci | 321/325 | 4 | 0 | 4 | 0 | 44.23 |
| MQTTSuite | 80/80 | 0 | 0 | 0 | 0 | 30 |
| SNode.C | 264/320 | 56 | 0 | 56 | 35 | 81.92 |
| SNode.C IDP | 26/26 | 0 | 0 | 0 | 0 | 30 |

The read-only live observation had 830 of 909 published, zero targets requiring intervention and 20 idle runner slots. For matched screenshots and browser assertions we used the earlier private restore. It had 805 of 884 published, including 296 of 300 for core-ci. The 25 additional live targets were published. The local fixture's pending retirement plan №290 explains the work-in-progress headline in the comparison. The restore contained the same 79 superseded problems. The direct comparison of the daemon status and snapshot found 49 acknowledged failures, 29 other failures and one unacknowledged block. All 79 had a published replacement. No job was retried or acknowledged on the live service.

| Width | Baseline | Updated |
| --- | --- | --- |
| 1440 px | [Wrapped statuses and red segments](../../screenshots/compact-status/before-1440.png) | [Six 30 px summaries](../../screenshots/compact-status/after-1440.png) |
| 768 px | | [Expanded versions and repository siblings](../../screenshots/compact-status/expanded-768.png) |
| 390 px | [Wrapped mobile summaries](../../screenshots/compact-status/before-390.png) | [Two aligned touch rows per summary](../../screenshots/compact-status/after-390.png) |

### Outcome, relevance and intervention

- The existing scheduler projection owns `attention`, `superseded_by` and permitted actions. The dashboard reads acknowledgement from the recorded state change. There is no client-side version comparison or change to the wire format.
- The bar divides all supported targets into mutually exclusive segments. Green means published. Work in progress and pending stages keep their existing colors. Superseded problems use light gray and other acknowledged problems use muted gray. A superseded and acknowledged target occupies just one superseded segment. Text gives the original failed and blocked counts, with the overlap in parentheses. Unsupported configurations stay in the matrix and outside the ratio.
- The heading and attention list use the actionability projection. The count requiring attention comes first in the summary, followed by activity, outcomes and review context. [An actionable failure and two blocked consequences](../../screenshots/compact-status/paused-failure.png) retain their outcomes [after acknowledgement](../../screenshots/compact-status/acknowledged-group.png) and in [dark mode](../../screenshots/compact-status/dark-overview.png).
- The [blocked release target](../../screenshots/compact-status/blocked-replacement.png) and [acknowledged build](../../screenshots/compact-status/acknowledged-replacement.png) link to their published replacements. A manually permitted Retry is independent of whether intervention is required. The [historical try](../../screenshots/compact-status/historical-try.png) keeps its own result.
- [Wave №1 today](../../screenshots/compact-status/retained-wave-768.png) retains three distinct failed tries. Try identity 1783 appears along two causal paths. At the [first recorded handoff](../../screenshots/compact-status/first-handoff.png) only retry wave №3 exists. Stepping forward and backward across 16:39:16 and 16:39:18 CET on 11 December yields 3, 2 and 1 failed targets with respectively 0, 1 and 2 queued for retry. 170 stay published. Both retry waves later published their one target. Playback omits present-day supersession.

## Layout and input

Repository and version rows share grid tracks for names, counts, bars, results and wave links. The scrollbar gutter stays stable when expanding a list. A shared text disclosure appears when a field exceeds its column. It opens the complete text in place and keeps links keyboard-accessible. Deliberately expanded detail can grow. There are no capped or internally scrolling sections. Submission feedback stays in the viewport, with the reason also on the disabled button and in its accessible description.

| Measured row type | 1440 px | 768 px | 390 px |
| --- | ---: | ---: | ---: |
| Repository or version | 30 | 44 | 88 |
| Runner lane, relation or wave node | 30 | 44 | 44 |
| Wave target | 26 | 44 | 44 |
| Matrix version | 24.84 | 50 | 50 |
| Failure or blocked consequence | 30 | 44 | 92 |
| Release target or publication history | 30 | 44 | 145 |
| Recorded build facts | 22.84 | 44 | 44 |

Heights are CSS pixels. The 768 px failure sample is from recorded playback. Narrow tables give fields labeled touch rows. The desktop reference is the original compact 30 px row. The [measurements](rows.csv) contain 296 component samples across 6,038 row observations, with one measured height per group in each sampled state. The same row can be observed at multiple widths or playback positions. Tests also compare column positions before expansion, during expansion and after collapse, and check that overflowing fields have a disclosure.

## Verification

- Chrome 159 on Linux, headless, native mouse and keyboard events and emulated touch. All six pages at 390, 768 and 1440 px, with additional width checks from 320 to 1440 including 600/601, 760/761 and 900/901. All 31 retained version rows expanded together. Synthetic scale included 60 more repositories, 300 added waves, 305 tries and long failure reasons. No physical device or second browser engine was tested.
- [GitHubSim results](live.json) cover 25 distinct event positions, 100 forward and backward button and key visits and 43 boundary instants. Over one minute, 20 build cycles and 20 accepted simulated writer retries exercised section growth and shrinkage. All 18 views kept focus and pointer identity with 0 px movement. One intercepted local retry tested pending feedback and rejection without reaching the scheduler. No live network error occurred in this run. The [earlier connection qualification](../corrective-review/README.md) remains unchanged.
- [Private restore and transport](retained.json) compare snapshot failures to the daemon status by target identity. The SSE snapshot frame was 2,366,290 raw bytes in both captures, 368,433 gzip bytes before and 368,440 after. The settled wave was 3,665,665 raw and 524,338 gzip bytes in both. Current-entity navigation and the cached wave each transferred 0 data bytes.
- During development the new checks caught a 15 px scrollbar shift, loss of a disclosure at tablet widths and an expectation that used the headline wording for the compact overlap. The final browser checks passed. The layout changes left the scheduler, historical rows, timeline, transport and authorizations untouched.
- Local checks used the existing Release build with the checkout's dashboard assets. `SchedulerTests`, `Y_Http_Dashboard`, `Y_DashboardGuidance`, `Y_WavesHistory`, `tests/waves_browser.py`, `tests/waves_transport.py` and `tests/slim_source.py --gate-1` passed. The scope was frontend presentation. No new full-suite or sanitizer qualification is claimed.

Production against `c019505` totals +170 / −170 lines, comprising JavaScript +96 / −86 and CSS +74 / −84. Source including the generator is 9,086 lines plus 292 DDL lines, or **9,378 / 9,382**. Browser tests changed by +128 / −8 lines. Documentation and screenshots are separate.
