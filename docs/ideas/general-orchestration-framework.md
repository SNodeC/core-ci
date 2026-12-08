# Ideas: a general orchestration framework derived from core-ci

Status: brainstorming notes, 8 December 2026. Parked until core-ci is stable; concrete planning
(including legal aspects) starts afterwards and covers everything below.

Decisions taken by the owner are marked **Decision**. Everything else is discussion material to be
validated during planning.

## 1. Vision

core-ci already is, in its core, a mature process-automation engine. Generalized, it becomes a
framework for orchestrating any multi-step process: software builds, manufacturing steps,
IoT fleets, laboratory or media pipelines.

- **Decision:** a repository corresponds to a process / manufacturing step; its versions are the
  evolution of that step (improved, more efficient). Pushing a version tag on the root triggers a
  process. Each step reports its outcome; downstream steps act as soon as all their prerequisites
  are available.
- **Decision:** the target audience is small and medium companies: a mature replacement for big,
  expensive systems, extremely resource-optimized (one binary on an OpenWrt router, a Raspberry Pi
  or slightly bigger hardware), honoring the EU Cyber Resilience Act.

## 2. Execution model: pull from state

The only push event is the order release (today: the version tag, with Reconcile as pull
fallback). After that everything follows from committed facts:

1. **Order release:** a tag `vX.Y.Z` admits a release; one order per target.
2. **Availability check:** on every scheduler pass, each order asks "are all prerequisites
   available?" (today: is the newest in-range producer version published?). Kanban-like pull.
3. **Start release:** a ready order gets capacity and is dispatched ("build exactly this one");
   the station fetches its frozen work instruction (claim).
4. **Feedback:** the outcome changes state; downstream orders see it in step 2.

Consequences: a lost message never loses an order, it only costs time; restart is always possible
because everything derives from the database; "failed blocks downstream" needs no special logic.

## 3. Framework and applications

- **Decision:** the general machinery is a framework consumed by applications that extend it
  (inversion of control, like SNode.C itself).
- **Decision:** core-ci becomes the first application and must provide exactly today's
  functionality; this also serves as the framework's acceptance test.

### What the framework owns

- admission of orders, scheduler passes, availability check
- one total order over ready work (priority expression, deterministic tie-breakers)
- capacity allocation, attempts, feedback, retries according to the declared outcome table
- serialization of the side effect (the single-writer principle as a general concept)
- persistence and restart

### What core-ci contributes as an application

| Extension point | core-ci |
|---|---|
| Execution adapter | GitHub workflow dispatch, claims, HMAC reports |
| Warehouse adapter | feed membership, publication plans, retention, rollback points, restore |
| Availability rule | newest in-range version whose frozen closure is available |
| Identity / genealogy | identity hash, revision rules, immutability of published revisions |
| Declarations | `ci/packages.json`, catalog, registry |

core-ci = framework + execution adapter + warehouse adapter + declarations. If core-ci can be
decomposed this way without domain logic leaking into the framework, the framework is general.

### Design constraints (from the discussion)

- Extensions commit in the framework's own transaction and bring their own tables as schema
  extensions (today framework and warehouse state commit in one MariaDB transaction).
- Hooks that decide (availability, identity, retention) are pure functions of committed facts;
  I/O happens only in execution adapters, after commit.
- Extract the framework from core-ci step by step instead of forking it: one code base, core-ci
  remains the first real user.
- Prove "exactly as today" by differential testing (old and new implementation on the same
  GitHubSim waves, every decision compared) and by shadow mode on vchrist.

### Platform services every application needs

- schema extension within the same transaction
- immutable journals and audit log (basis for bookkeeping and genealogy)
- versioned declarations
- roles and permissions (who may decide what, four-eyes principle)
- periods and closings (a closed period's facts are final)

## 4. Counted availability

- **Decision:** availability is a quantity, not a boolean.
- **Decision:** quantities are fixed-point decimals (each with a declared unit; stored as integers
  in the smallest unit or as `DECIMAL`), never binary floating point, so thresholds and sums stay
  exact and reproducible.
- Starting an order books its consumption; falling below a threshold creates a new order at the
  producer (Kanban), again just a rule over state.

## 5. Declarative outcomes

- **Decision:** outcomes and states are declarative and configurable per process; more than
  success/failure (e.g. reorder).

Example outcome table:

| Outcome | Effect on the order | Effect downstream |
|---|---|---|
| `ok` | done, output available | availability increases |
| `failed` | terminal | blocked (prerequisite failed) |
| `transient` | new attempt with backoff | waits |
| `hold` | output exists, awaits release (quality check) | waits |
| `rework` | new attempt with a rework instruction | waits |
| `scrap` | output discarded, inputs consumed | reorder at the producer |

core-ci already has most of these implicitly: `artifact-unavailable` (transient), To publish
(hold), retry / new revision (rework), retirement (scrap), restore (recall).

## 6. Priorities

- **Decision:** priorities are introduced in an overall consistent way.
- **Decision:** ready work is kept in a priority queue; the user provides the priority expression.

Discussion points:

- One **global** expression (otherwise keys of different processes are not comparable); each
  process declares only parameters used in it (its priority, due dates).
- The framework always appends admission time and id as final tie-breakers, so the order is total
  and deterministic.
- The expression is pure (facts of the order only, no clock), validated when loaded, and its
  result is committed, so every allocation can be traced later.
- Keys change only on events (admission, publication, new measured duration); affected entries
  are re-inserted. Linear aging (`base + k·(now − admitted)`) orders like `base − k·admitted`, a
  static key, so it prevents starvation without re-keying.
- The single writer becomes part of the same order: a publication takes the highest priority of
  the orders in its plan.
- Critical path: estimated from measured durations (median of the same target from earlier
  releases, `previous_seconds`).
- Cost: sorting ~650 ready orders per pass is ~6,000 comparisons, ~5 million per wave; negligible.
- Setup times and time windows fit the same model later (declared station costs, due dates).

## 7. Second application: IoT orchestration

- **Decision:** the second application comes from the owner's IoT work: orchestration of IoT
  systems.

| Framework concept | IoT orchestration |
|---|---|
| Station / process | device, gateway, device function (measure, switch, update) |
| Version | firmware, configuration or rule version |
| Target | device class / hardware variant (like today's OpenWrt targets) |
| Order | "bring device X to configuration Y", "run measurement campaign Z" |
| Execution adapter | MQTT via MQTTSuite: command to the device, report via topic |
| Warehouse | fleet state: which version is active on which device |
| Publication / single writer | rollout step, switching a device group |
| Rollback points, restore | fleet rollback to a known good state |
| Genealogy | which device ran which firmware built from which components |
| Counted availability | battery, bandwidth, free device capacity |
| Time windows, due dates | maintenance windows, measurement intervals |
| Outcomes | `ok`, `offline` (transient), `partially applied`, `manual intervention` (hold) |

Pull from state fits devices that are often offline: a device that reappears reports, the next
pass sees it, it gets what it is missing.

Chained applications: tag → core-ci builds → feed → IoT orchestration rolls out → devices report.
The orchestrator itself (one binary on SNode.C) can run on an OpenWrt gateway, installed from the
feed that core-ci builds.

## 8. Positioning: CIM, MES, ERP

- ISA-95 level 3 (MES, hours to minutes: how is it executed, what actually happened); ISA-88
  recipes; the core of CIM in Scheer's Y-CIM model (product data and work plans, production
  control, operational data collection, quality and genealogy on one shared database).
- Not covered by the framework itself: the planning branch (demand and capacity planning over a
  horizon, scheduling, purchasing), costing, ERP.
- **Decision:** the planning branch can be done with AI integration; costing is just machinery
  around the committed facts (duration × station rate + consumption × price); ERP modules are
  applications by experts on top of the general architecture.
- Architecture for AI: AI proposes, the framework decides and records. A proposal (priority
  expression, order quantity) becomes a committed fact only when accepted; the simulator is the
  test bench for proposals. Exact scheduling is an optimization problem (operations research).
- ERP = ISA-95 level 4 (days to months: what is needed when, what does it cost). Integrate rather
  than build finance, tax and payroll (e.g. the Odoo API); orders come in like tags today, actual
  data goes back like publication reports. Double-entry bookkeeping maps to the same principle:
  immutable journal entries, derived balances. Triggers/constraints for invariants and
  immutability; decisions stay explicit in application transactions.
- Historical note: CIM often failed as a monolithic central system; this design (pull from
  committed facts, deterministic restart, one binary distributable to the edge, applications that
  extend) avoids those weaknesses.

## 9. Cyber Resilience Act

Reporting obligations apply since 11 September 2026, the full regime from 11 December 2027;
manufacturers generally provide at least five years of support.

How the platform helps its users:

| CRA obligation | Platform capability |
|---|---|
| Report actively exploited vulnerabilities and severe incidents quickly (early warning within 24 h) | genealogy: "which devices are affected" is a query |
| Due diligence for components, including open source | identities and inventories per output, essentially an SBOM |
| Security updates over the support period | core-ci builds, the feed distributes, IoT orchestration rolls out; retention and rollback keep old states |
| Evidence for authorities | immutable journals and audit log |

The platform's own role: non-monetized FOSS is outside the CRA; open-source stewards have a
lighter regime (reporting from December 2027); commercial applications make their vendor the
manufacturer of those applications. The ecosystem should lead by example: `SECURITY.md` with a
reporting channel, an SBOM per release, a documented vulnerability process.

## 10. Business model

- **Decision:** the core framework is free (MIT license); individual applications are not free;
  anyone may build their own applications; the owner offers support to companies doing so.
- This is the open-core model (comparable to Odoo community + commercial apps); the free/commercial
  boundary is exactly the framework/application boundary.
- Keep paid support tied to applications and integration rather than to the framework itself, so
  the framework stays non-monetized in the CRA sense (to be confirmed legally).

## 11. Open questions to clarify before anything commercial

1. IP ownership of SNode.C and core-ci and permission for a side activity or spin-off: clarify
   with the FH OÖ technology transfer office.
2. CRA role of the framework and of the commercial applications: clarify with someone experienced
   in the CRA.
3. License: MIT vs Apache 2.0 (explicit patent grant, common in industrial settings).
4. A second real user: pilot with an industry partner via an FH research project (FFG funding).
5. If the pilot works: spin-off support (tech2b in Upper Austria).

## 12. Evidence so far: core-ci wave simulator

The simulator (https://claude.ai/artifact/YAy4vMSreZjiF1ptUpWLcq) replays all 647 builds of the six
enrolled repositories with the SPEC §7 rules and the measured durations of 8 December 2026:

- 20 runners publish everything after about 14 h at about 94 % utilization (247 h of build work).
- Everything downstream waits for snodec 4.2.2, which is admitted last and starts only after about
  7 h: core-ci does not know the critical path.
- Little gain beyond about 40 runners (riscv64 builds under QEMU dominate the critical path).
- Next step candidate: compare fill policies (admission order, newest first, critical path first)
  in the simulator before fixing the priority model.

## 13. Suggested order of work (after core-ci is stable)

1. Model document: framework facts, relations, invariants; extension points with contracts;
   mapping of every SPEC §7 rule to framework or extension.
2. Measure priority policies in the simulator.
3. Extract the framework from core-ci; differential tests on GitHubSim; shadow mode on vchrist.
4. Build the IoT orchestration as the second application.
5. Clarify the open questions of section 11 in parallel.
