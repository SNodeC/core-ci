# SPEC passages for the queued acknowledgement amendment

Branch SPEC SHA-256 `a1639ba986569f27c19095609ea5d702eacb40965882338aabd27d1ae4533cbf`. Line numbers refer to the file with that checksum. The proposed change attaches an acknowledgement to the displayed item-state record. Retry and past attempt acknowledgements retain their existing identities.

## Action validation, attention, supersession and history

[SPEC lines 81–93](../../../SPEC.md#L81-L93)

```text
 81  Owner amendment (5 December 2026): The daemon declares applicable owner actions,
 82  starting with Acknowledge, in dashboard snapshots, patches and on-demand details.
 83  An empty list clears earlier controls. Validate session and exact attempt at
 84  execution and restrict coalesced patches to currently authorized streams.
 85  Owner amendment: the dashboard offers Retry and Acknowledge beside a failed build.
 86  Acknowledging an exact request and attempt persists in MariaDB and removes it
 87  from Needs attention. Retry and dependency blocking retain their meanings. A
 88  newer published version of the same package on the same target automatically
 89  clears the older failure from attention. The server projects attention once for failed,
 90  blocked and publication-failed items. The Failed links and Needs attention
 91  use that field. A newer built version alone leaves attention open. History retains the failure, its
 92  acknowledgement and its frozen inputs under Built with. Link each open failure directly to its build page. Show the stream connection
 93  status and last update time in the header.
```

## Failed attempts in playback and legacy acknowledgement provenance

[SPEC lines 145–154](../../../SPEC.md#L145-L154)

```text
145  facts with step forward/back, run mode, speed and time-axis zoom; active scopes
146  open live and follow the existing patches. Every attempt, including failed ones
147  and retries, stays visible. The overview and repository pages select their
148  window: active and last 7 days (default), all, or since a point in time to the
149  second. Window, visible range, cursor and view state are part of the URL.
150  GET /api/dashboard/timeline/{scope} serves the history from the committed
151  in-memory state. Record every fact: releases.admitted_at and admitted_by,
152  items.enrolled_at, and attempt_actions (retry, acknowledge) with time and
153  operator. Acknowledgements that existed before attempt_actions keep an unknown
154  time and operator, displayed as "unavailable".
```

## Page positions, actions, state counts, and recorded transitions

[SPEC lines 164–183](../../../SPEC.md#L164-L183)

```text
164  Owner amendment (8 December 2026, page template): Every page uses one template whose
165  positions answer the same question for the page's entity: (1) headline: entity,
166  state and the actions on that entity; (2) measures: counts per state, on a build page
167  its timings; clicking a state filters the grid; (3) what is wrong; (4) relations:
168  what it depends on and what depends on it, with the dependency graph; (5) time
169  control and grid; (6) the entity's own recorded facts; (7) runner lanes. A position
170  appears only on pages where it has content of its own. Every fact has one home page;
171  elsewhere it appears at most as a short reference with a link. Actions sit next to
172  the headline of the entity they act on: Pause and Reconcile on the overview, Admit
173  tag on the repository page, Retry and Acknowledge on the build page and in the
174  overview's attention list, Restore on the publication page. The state filter
175  replaces the lists filtered by state. Repository rows summarise all their versions
176  in the window as one bar in pipeline order (published, to publish, building,
177  queued, waiting, blocked, failed) and expand to release rows with one cell per
178  target; progress is shown as counts, the breakdown on hover. The time control shows
179  Live while following the current state and the playback factor (x1 to x10000,
180  remembered per page for the browser session) during playback; playback that
181  reaches the present returns to Live. Every change of an item's state or
182  disposition is recorded in item_state_changes in the commit that makes it; the
183  Timeline reads the state at any time from these records.
```

## Item states and blocking conditions

[SPEC lines 274–277](../../../SPEC.md#L274-L277)

```text
274   - Item states: enrolled → processing → built → published, or failed. Conditions of
275     enrolled items, with reason: waiting, blocked (range unsatisfiable, target missing,
276     prerequisite failed, closure conflict, cycle, dependency lacks openwrt_register),
277     unsupported.
```

## Producer selection and closure conflicts

[SPEC lines 293–298](../../../SPEC.md#L293-L298)

```text
293   - Selection per depends_on, same target: if a newer eligible version in range is in
294     progress → waiting. Otherwise bind the highest available output in range (highest
295     revision) whose complete frozen closure is available. For ipk/apk only outputs whose
296     frozen declaration declares openwrt_register are bindable. Closure: one output
297     identity per package; a mismatch due to a pending refresh → waiting, otherwise
298     blocked.
```

## Existing frozen-attempt retry conditions

[SPEC lines 318–325](../../../SPEC.md#L318-L325)

```text
318   - Retry = next attempt of the same revision with byte-identical frozen inputs; allowed
319     only while the identity is unchanged, its complete frozen closure is available, and
320     every frozen split path and served sha256 equals the current MariaDB inventory. A
321     mismatch requires a fresh selection; changed bound bytes mean a new identity and so a
322     new revision.
323     Otherwise the item gets a new selection (and a new revision if the identity changes).
324   - A revision that was ever published is never rebuilt; it may only be republished
325     from its original artifact.
```

## State presentation and failed completion

[SPEC lines 483–491](../../../SPEC.md#L483-L491)

```text
483  Use Waiting → Queued → Building → To publish → Published, followed by Failed. Waiting
484  means a dependency is unpublished. Queued builds can start when a slot is free.
485  Building covers a reserved build until its accepted final report. In the same
486  MariaDB transaction, commit the result, validated artifacts or failure, terminal
487  attempt, item state and slot release. An identical report is idempotent. Ignore
488  later run completion and cancellation for a settled build. Without a report,
489  observed completion without a final report settles the build Failed and releases
490  its slot in the same commit, with reason “run ended without final report”. A late
491  report receives 409 and leaves that attempt unchanged.
```

## Open failures, links, counts and failed-state colour

[SPEC lines 496–507](../../../SPEC.md#L496-L507)

```text
496  The desktop-first dashboard uses compact tables, 13px text, tabular numbers and thin rules.
497  Every page has its own URL. The core-ci logo links home. The overview status line links
498  to the lifecycle lists and dispatch history. Show Needs attention only for open failures,
499  with direct build links. List every repository alphabetically, one row per latest release,
500  with linked repository and release, published/total progress and linked counts by state.
501  Alongside it show occupied/total slots, running builds, current and next publication.
502  The repository page links its releases. The release page groups targets by distribution
503  with a build link for each architecture. Filtered lists support state and release.
504  The Publication page shows the current frozen plan and the next eligible builds.
505  The overview and lists use short labels and counts. Keep narrow windows usable.
506  Use Building #257de0, To publish #e89a00, Failed #d9363e with text, Published
507  #2f8f5b, Queued #8996a0 and a hollow Waiting ring #b3bec4.
```

## Blocker, failure reason and build actions

[SPEC lines 509–517](../../../SPEC.md#L509-L517)

```text
509  The build page explains the current state, next event and known timing. Waiting
510  identifies the first unpublished dependency selected by the scheduler. Queued shows
511  scheduler position and the earliest future slot estimated from elapsed time and
512  last successful durations. Show “next slot any moment” if every known finish is
513  overdue and all running builds have history. Building shows runner wait before claim,
514  then elapsed time and the last successful duration when known. Distinguish the
515  running publication's plan from the next publication. Include failure or blocking
516  reason, dependencies, build record and server-declared Retry and Acknowledge actions.
517  The attempt table shows number, dispatch, claim and finish times, outcome and GitHub run.
```

## Presentation of cycle blockers

[SPEC lines 583–587](../../../SPEC.md#L583-L587)

```text
583     declaration or target change, and restart load), run Tarjan's O(V+E)
584     strongly connected component algorithm over the stored edges. Store and
585     report every member of a component with more than one node, and each node
586     with a self-edge, as blocked with reason "cycle". The local rule blocks their
587     dependents. Recompute on a later change and release nodes whose cycle broke.
```

## Propagation of blocked and failed prerequisites

[SPEC lines 635–642](../../../SPEC.md#L635-L642)

```text
635     (Y4/Y5) → take on (the queue alone selects under Y2/Y4, reserves the slot and
636     commits reservation, frozen request, attempt and pending dispatch); any
637     dependency active or waiting → waiting; any dependency blocked or failed →
638     blocked with reason; any dependency idle → skip. Unsupported nodes are skipped
639     until a relevant declaration or target change.
640   - No traversers, continuations, claims, upward walks or publication handler.
641     Waiting is derived each pass and not stored; published, active, blocked,
642     failed and unsupported are stored in items.
```

## Existing database upgrade guarantee

[SPEC lines 672–675](../../../SPEC.md#L672-L675)

```text
672  Owner amendment: Debian upgrades restart an active coreci.service after package
673  configuration, respecting system service policy. Fresh installs and upgrades
674  of stopped instances leave service activation to the operator. Existing Y
675  databases gain per-attempt acknowledgements in place and preserve their epoch.
```
