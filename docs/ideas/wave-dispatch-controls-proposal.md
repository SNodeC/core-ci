# Pause, Continue and Cancel for one core-ci Wave

**Proposal for owner review · 19 December 2026 · investigated at `ed7da97`.**

Put **Pause**, **Continue** and **Cancel** on the Wave page. Pause holds future dispatch for that Wave. Continue releases the hold on the same Wave. Cancel permanently withdraws the Wave’s authority to start work. GitHub jobs already handed off keep running, and core-ci records their actual results.

The invariant is that each new dispatch needs an eligible cause. A paused or canceled Wave cannot supply that cause. Another active Wave can independently supply it for shared work. The existing global dispatch, dependency, capacity and writer rules still apply.

## What the operator sees

| Wave before action | Available actions | Effect |
|---|---|---|
| Active | Pause, Cancel | Pause keeps outstanding work available. Cancel abandons outstanding work owned solely by this Wave. |
| Paused | Continue, Cancel | Continue wakes the existing scheduler. An eligible target runs once with the usual input and retry rules. |
| Canceled | None | Terminal immediately for dispatch and attention. Show any outstanding GitHub jobs finishing and let their results arrive. |
| Settled | None | The recorded outcome and history are final. |

Show controls on the live Wave page and status in the Overview and Wave lists. **Paused · 5 held · 2 jobs finishing** tells the operator what Continue can still do. **Canceled · 2 jobs finishing** explains why runner lanes can still be occupied. Show who acted and when. A paused Wave can settle naturally if other work satisfies everything it was holding. Historical playback shows the status at the selected instant and offers no actions.

Cancel has the same *attention* consequence as acknowledgement for work owned solely by the canceled Wave. A failed build stays failed, an existing acknowledgement keeps its author, and a failure that still matters to another active Wave stays visible there. An explicit rebuild or retry can start a new Wave under the existing rules. It cannot reopen the canceled Wave.

## Where the change belongs

| Existing responsibility | Finding and proposed change |
|---|---|
| Root and attempt attribution | A Wave starts at an event. Attempts record an event or causal parents. First publication can inherit the roots of several builds. Reuse these relationships for eligibility. Checking a repository, version, or only an attempt’s direct event would miss a diamond. [Wave specification](../../SPEC.md#L234) · [Wave attribution](../../core/Waves.cpp#L53) |
| Scheduling and reservation | A scheduler turn evaluates targets, assembles ready and built work, and reserves attempts. Retries, publication and restore have additional reservation paths. Apply the same permission to each. Held work must leave available runner and writer capacity for other Waves. [Scheduler turn](../../core/Scheduler.cpp#L922) · [Writer retry](../../core/Scheduler.cpp#L875) |
| GitHub handoff | The application separately commits an attempt from pending to sent, then issues the workflow request. Check permission again in that serialized commit. A scheduler-only check leaves a window where an operator can pause successfully and a previously reserved job can still be sent. [Handoff](../../app/App.cpp#L394) |
| Operator state | The global Pause already records actual transitions and the authenticated dashboard reflects committed state. Use the same action, transaction and event-stream pattern for a Wave. Keep global Pause and the provider and consumer rebuild controls independent. [Global action](../../core/Scheduler.cpp#L1452) · [Dashboard actions](../../app/dashboard/app.js#L221) |
| History | The server presently uses the derived `running` flag to decide whether it can serve a permanently cacheable Wave history. Cancel can end dispatch before the final callback or settlement pass. Keep the piece live until those facts are final. [Wave activity](../../core/Waves.cpp#L113) · [History and cache boundary](../../app/Dashboard.cpp#L298) |

## The handoff rule

| State when the owner’s action commits | Pause | Cancel |
|---|---|---|
| Queued, built and awaiting publication, or reserved and definitely unsent | Hold the work. Release any local slot or writer claim that would block other Waves. Continue must preserve an existing retry’s frozen inputs. | Withdraw this Wave’s pending cause. If it was the only eligible owner, send nothing. Preserve the evidence of what was built or reserved. |
| The send decision committed, including a request whose network outcome is unknown | Observe the existing attempt and accept its callbacks. Hold any new successor or retry owned solely by this Wave. | Observe and settle the same attempt. Its completion cannot authorize another dispatch for the canceled Wave. |
| GitHub has queued, started or completed the job | Record the real outcome, including a late publication report. | Record the same outcome. Already published packages stay available under ordinary dependency and retention rules. |

The ordering point is the committed send decision. A run can first appear on GitHub *after* Pause or Cancel if its handoff won that race. The operator action must never call GitHub’s cancel endpoint. An ambiguous send must retain its identity across restart. A missing run ID alone is insufficient proof that nothing was sent. Definitively unsent held work must neither expire as a runner timeout nor repeatedly wake the scheduler. Existing, independent timeout and recovery behavior remains applicable to handed-off jobs. [Dispatch failure handling](../../core/Scheduler.cpp#L1412) · [Observation and recovery](../../app/App.cpp#L444)

## Shared work, publications and restores

For a target shared by Waves A and B, use the following rule before each dispatch. Entering the table assumes all ordinary build prerequisites pass.

| A | B | Dispatches from this work |
|---|---|---:|
| Active | Active, paused or canceled | 1 |
| Paused | Paused or canceled | 0 until an owning Wave continues |
| Canceled | Canceled | 0 permanently for those owners |

Swapping A and B gives the same answer. Continuing A after B has already built the same selected inputs produces zero duplicates. Canceled A stays inactive when B later triggers a dependent. Preserve the actual ancestry of work already handed off. Do not use today’s control state to rewrite yesterday’s attribution. Older attempts with no recorded Wave and independent maintenance work keep their existing behavior.

**Publication needs per-entry eligibility.** If the next batch contains an artifact owned solely by paused A and one owned by active B, publish B’s eligible artifact. A single eligible entry must not carry A’s held artifact into the batch. Assemble new batches from eligible entries before freezing them. If a mixed plan is already frozen but definitely unsent, withdraw that reservation and plan the eligible work through the existing writer path, preserving the original document. After handoff, the entire frozen plan can finish. Record every real output and apply the Wave rule to subsequent work. Automatic writer retries require permission too. [Batch construction](../../core/Scheduler.cpp#L786) · [Per-output attribution](../../core/Waves.cpp#L25)

**Restore already has a global interlock.** A restore intent pauses global dispatch and the owner explicitly resumes it. A Wave-level Continue can allow that particular restore to proceed under the existing restore rules. Canceling a definitely unsent restore must withdraw its waiting intent so it cannot block global Resume indefinitely. It must leave the global pause setting alone. A restore already handed off completes and reports its real feed state. [Restore contract](../../SPEC.md#L644) · [Restore admission](../../core/Scheduler.cpp#L1501)

## Recommended implementation scope

1. **One durable source of operator intent.** Add a Wave-keyed transition history with Wave ID, order, desired state, operator and time. No rows means ordinary behavior, including for existing Waves. Repeated submissions produce no transition. A stale Continue against a canceled Wave returns its terminal state. An append-only record fits historical playback and attribution better than overwriting a flag on the event.
2. **One permission rule.** Reuse the existing causal-root calculation for candidates, retries and final handoff. Preserve late callbacks and distinguish operational eligibility from the history of the same attempt. Keep the records needed to order a control action against handoff across restart, including events in the same second. Prove that ordering before choosing whether the action row needs a durable handoff boundary in addition to its order. Avoid rebuilding the entire historical Wave directory for every candidate.
3. **One authenticated action and one UI owner.** Submit an explicit desired state for the Wave. Apply it in the existing state transaction. Use committed patches for buttons, attention and runner counts across tabs and reconnects. A paused or draining Wave still requires live history. Only a final piece qualifies for immutable caching.
4. **Keep the queue and package machinery.** Reuse the scheduler, frozen requests, publication documents and GitHub observer. Review the current attempt, publication and restore dispositions for definitely unsent withdrawal. They distinguish pending/sent, failed and superseded outcomes today. If they cannot faithfully represent withdrawal and release capacity, propose the smallest disposition change explicitly. Do not manufacture a GitHub failure to free a slot. [Persistent dispositions](../../adapters/mariadb/Schema.sql#L76)

A Wave-wide mutation of every target would give overlapping Waves competing control of the same target. A button that only pauses the global queue would halt unrelated repositories. The recommended design puts the control on the Wave root and decides at the two boundaries where a new dispatch can actually occur.

## Verification before implementation can be called complete

| Focused session | Required observation |
|---|---|
| GitHubSim dispatch race | Place Pause and Cancel on both sides of the committed handoff. Before handoff, count zero new workflow requests for that sole owner. After handoff, accept the real result. Count zero GitHub cancellation requests caused by the action. |
| Diamond and independent consumer | Exercise all nine ordered pairs of active, paused and canceled owners. Shared work dispatches once when allowed. An unrelated ready build gets the free slot. Continue after another owner completed identical work adds zero attempts. |
| Mixed publication and restore | Cover fresh, definitely unsent frozen, and already handed-off batches. Verify exact artifact membership, writer availability, retry behavior, resulting feed and continued availability of unaffected outputs. Exercise restore before and after handoff and global Resume afterward. |
| Restart and ambiguous delivery | Restart while paused, after cancel, and after a dispatch response is lost. Verify the committed control, attempt identity, slot accounting and late callback. Disabling or enabling global dispatch never clears a Wave control. |
| Browser, attention and history | Use two tabs, reconnect and playback. Show the terminal canceled label immediately, real late outcomes, and no new attention solely from the canceled Wave. Verify that final cached history is byte-identical after an unrelated later Wave. |
| Existing check-tag rule | A `check/vX.Y.Z` run still starts zero automatic downstream builds after Pause and Continue, even with both repository propagation controls enabled. |

Use the existing [scheduler tests](../../tests/SchedulerTests.cpp), [GitHubSim history sessions](../../tests/waves_history.py), [transport tests](../../tests/waves_transport.py) and [browser fixture](../../tests/waves_browser.py). Record the baseline and proposed median and p95 for a full scheduler pass through commit with no Wave controls and with overlapping held work. Count actual dispatches, GitHub cancels, held reservations and writer progress separately. The [transition benchmark](../../tests/transition_bench.cpp) already measures commit and pass costs.

The inspected revision measures **10,624 of 10,731** Gate 1 source lines, leaving **107** under that ceiling. This measures the baseline only. A credible change size depends on how definitely unsent reservations are released and how history preserves a terminal Wave with late results. This proposal grants no source budget and changes no specification, schema, dashboard or service.
