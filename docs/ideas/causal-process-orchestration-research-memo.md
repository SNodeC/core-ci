---
title: "Causal Process Orchestration and Global Optimization"
subtitle: "Research memorandum and implementation charter"
date: "13 December 2026 | Revision 0.1"
lang: en-US
---

\newpage

# Executive decision

Establish a research and engineering project for a generic, event-driven process orchestration, resource optimization and provenance framework. Use core-ci as the existing architectural reference and, ultimately, as the first fully functional domain-specific application of the new backend.

The central idea is to model an organization's discrete physical and digital operations as interconnected, identified transformations. Each operation has preconditions, exact inputs, resources, alternative execution methods, timing constraints, outputs, postconditions and evidence. The system continuously optimizes the future, orchestrates the present through external executors, and preserves a causal history of what actually happened.

The framework should support processes ranging from software builds and publication to manufacturing, multimodal transportation, supplier orders, inspections, human approvals and regulatory evidence collection. It should not implement the semantics of these domains in its generic core.

**Mandatory engineering acceptance criterion:** core-ci must become an application using the new generic engine as its authoritative orchestration backend. GitHub, package versions, distribution targets, signing and publication policies remain in the CI domain layer. The generic engine must not acquire CI-specific dependencies merely to achieve compatibility. A second, physical-product example must demonstrate generality beyond software CI/CD.

**Mandatory scientific acceptance criterion:** articulate formal semantics, prove or test explicit properties, compare against established models and algorithms, and evaluate a reproducible implementation. Do not claim that workflow orchestration, scheduling, genealogy or provenance is individually novel. The research hypothesis concerns their integration through a common execution and causal model.

This memo records the concept, research direction and proposed implementation plan. It does not claim that the generalized engine has been implemented, validated, legally certified or shown to be commercially unique. The final framework name, library interfaces, license, author list and research venue remain decisions for the project owner.

# 1. Motivation and scope

Companies operate through overlapping product, customer, supplier, production and maintenance processes. A single physical product may depend on many batches, suppliers, workers, tools, machines, software versions and transport legs. Multiple products share resources and earlier executions. A delay, defect or new requirement in one part of the network may affect many downstream orders.

Existing software categories address different aspects of this problem: workflow orchestration, advanced planning and scheduling (APS), manufacturing execution systems (MES), ERP, product lifecycle management (PLM), process mining, product genealogy and regulatory compliance systems. The proposal is an integrative execution framework, not a plan to replace every ERP, MES or specialized controller.

The intended scope is discrete operations with explicitly modelled state changes. Continuous physical dynamics, machine safety interlocks and hard real-time control remain with PLCs or specialized control systems. The engine requests and monitors such operations through appropriate interfaces. It must not bypass a machine's own safety authority.

An important target application is continuous, product-specific evidence collection for compliance. The EU Cyber Resilience Act (CRA), Regulation (EU) 2024/2847 [R10], creates cybersecurity-related obligations for products within its scope. The Ecodesign for Sustainable Products Regulation (ESPR), Regulation (EU) 2024/1781, provides a framework for Digital Product Passports, with product-specific requirements established through applicable acts [R11]. Battery, product-safety and supply-chain due-diligence obligations motivate additional domain modules. Their precise applicability and retention rules must be verified independently for each product and actor. The engine supports evidence and policy enforcement; it cannot guarantee compliance merely by collecting history.

# 2. Architectural hypothesis

The proposed system separates three domains:

| Domain | Meaning | Authority |
|---|---|---|
| Planning | What could and should happen | Optimization and business policies |
| Execution | What is actually permitted, dispatched, running and observed | Transactional orchestration kernel |
| History | What was recorded, with what causal evidence | Durable event and provenance store |

A plan is revisable. An execution is governed by actual state and authorization. A recorded fact is not silently rewritten to match a later plan. Corrections and compensations are recorded explicitly.

The central feedback loop is:

$$
\begin{aligned}
X^*(t)&\in\arg\max_{X\in\Omega(S(t))}\Phi(X,S(t)),\\
S_{n+1}&=\delta(S_n,e_n),\\
\mathcal H_{n+1}&=\mathcal H_n\mathbin{\|}e_n.
\end{aligned}
$$

Here $S(t)$ is the authoritative current state, $\Omega$ is the feasible set of future plans, $\Phi$ is the global objective, $e_n$ is an accepted event, and $\|$ denotes append. A solver may return an explicitly labelled feasible or approximate solution instead of a proven optimum. If no feasible solution exists, the engine must not dispatch invalid work.

The optimizer plans. The orchestrator validates, reserves, dispatches and records. Executors perform operations. History preserves the accepted observations and their provenance. The network transport is not the scheduler and the solver is not the state authority.

# 3. Formal domain model

## 3.1 Fundamental sets and identities

| Symbol | Definition |
|---|---|
| $\mathcal F$ | Product or entity families |
| $\mathcal E$ | Stable entity identities |
| $\mathcal U$ | Versioned entity states |
| $\mathcal P$ | Versioned process definitions |
| $\mathcal J,\mathcal A$ | Jobs and execution attempts |
| $\mathcal W,\mathcal R$ | Workers/executors and resources |
| $\mathcal K,\mathcal L$ | Capabilities and locations |
| $\mathcal V,\mathcal Q$ | Waves and orders/demands |
| $\mathcal C,\mathcal T$ | Constraints and time domain |

A family defines permissible configurations, not a concrete execution:

$$
\mathcal X_f=\{x\in\mathcal X\mid g_f(x)\leq 0,\ h_f(x)=0\}.
$$

The domain $\mathcal X$ may contain numeric, Boolean, categorical and structured properties. An individual entity is $e=(id,f,x)$ with $x\in\mathcal X_f$. A Passat family, for example, defines permissible engine, paint and equipment combinations; each vehicle has a distinct identity and concrete configuration.

A versioned state of an entity may include location, containment, quantity, ownership or custody, condition, availability, revision, reservations and attributes. Stable identity and state version are different concepts. A transport operation moves the same engine; a refurbishment changes its state; an assembly incorporates it into another product without erasing its identity.

Physical serialized items, fungible material, reusable tools, digital artifacts, permissions and evidence are different resource classes with different conservation or sharing policies. Do not impose physical exclusivity on freely copyable digital data, or digital copy semantics on physical components.

## 3.2 Process definitions, jobs and attempts

A process definition is a typed transition relation rather than a necessarily deterministic function:

$$
\mathcal R_P\subseteq(I\times R\times S)\times(O\times S'\times B).
$$

Inputs $I$, resources $R$, initial state $S$, outputs $O$, resulting state $S'$ and evidence $B$ are part of its contract. Preconditions and postconditions are predicates:

$$
\operatorname{Pre}_P(I,R,S,t),\quad
\operatorname{Post}_P(O,S',B,t)\in\{0,1\}.
$$

The engine must also represent unknown or unverified facts; absence of evidence must not be interpreted as a satisfied predicate.

A job is a concrete obligation to perform an operation on identified subjects, with a definition version, requirements, admissible modes, priority, deadline and execution context. A job may decompose into a graph of child jobs. An attempt is one concrete execution of a job. Each attempt freezes the applicable definition, exact input versions, resource bindings, actor/qualification references, expected output contract and causal parents. A retry or rework creates a new attempt or a new job according to its semantics, never an overwritten outcome.

A worker is an executor, not a job. In the GitHub analogy a job is dispatched work, while a runner is an execution resource. External executors may return acceptance, claim, progress, result, failure, cancellation or reconciliation events. A completed transport is the result of a process, not a special non-process operation.

## 3.3 Dependencies, conditions and alternatives

Use typed edges or equivalent relations, not one unqualified adjacency relation. Distinguish prerequisites, input use, generation, derivation, containment, resource reservation, causal initiation and policy obligations. A planned precedence edge is not proof of actual material usage. Postconditions can establish state, release outputs or dynamically create new obligations.

A bipartite graph of entity states and executions can represent a process consuming many inputs and producing many outputs. A directed hypergraph is an equivalent useful abstraction. Definitions may include AND joins, OR choices, conditional branches, timers, loops, exceptions, subgraphs and dynamically instantiated jobs. Instantiated causal event edges must respect causal order; repeated operations obtain distinct identities, so a cyclic definition need not create a cycle in event ancestry.

A system must distinguish a dependency that is not yet satisfied from one that cannot currently be satisfied. No eligible job may mean waiting, blocking, infeasibility or completion. Detect and explain deadlocks, unsatisfiable prerequisites, missing data and exhausted resources rather than interpreting silence as success.

## 3.4 Waves, shared work and product genealogy

A wave is a causal projection of actual work triggered by an initiating event (or an explicitly declared set of roots), not a fixed sequence or exclusive container. With causal event graph $G_H$ and root $r_v$:

$$
V_v=\{a\in\mathcal A\mid r_v\leadsto a\}.
$$

Multiple waves may refer to a single execution. The union counts that execution only once:

$$
|V_1\cup V_2|=|V_1|+|V_2|-|V_1\cap V_2|.
$$

Distinguish causal membership, planned order obligations and material genealogy. A component manufactured before an order is opened may be a genuine input ancestor of the product without being a newly triggered member of that order's wave. A shared batch may serve several orders but its inventory cannot be allocated twice. These are separate relationships.

Settlement means no outstanding obligation remains attributable to that wave under its settlement policy. It is not equivalent to success, absence of running jobs, absence of historical failures or product release. A transfer of responsibility to a later retry wave must be recorded explicitly. If a separate settlement timestamp was not observed, retain the last recorded activity bound without inventing a time.

# 4. Capability-based workers and resource modelling

Every worker has a configurable capability profile $c_{wk}$, e.g. a mechanic may have proficiency 10 for mechanical assembly and 3 for financial administration. Skills are typed, task-specific and supported by appropriate evidence. A value of 0 or a missing value is not a formal qualification. Unknown proficiency is distinct from proven absence of capability.

For job $j$, let $r_{jk}$ be the minimum required proficiency and $Q(w,j,t)$ the mandatory qualification and authorization predicate. Eligibility requires

$$
c_{wk}\geq r_{jk}\quad(k\in\mathcal K_j),\qquad Q(w,j,t)=1.
$$

Location, shift, availability and safety are additional constraints. A mechanic in Japan cannot carry out a physically local operation in Austria without a feasible relocation, whereas authorized remote diagnostics may be feasible.

A worker can be a person, robot, software executor, computing resource or external organization. Distinguish the executing actor from resources it uses, such as a tool or machine. Human capacity is normally one for exclusive physical tasks; concurrent supervisory tasks may use a different demand model. A server may have many slots. Transport capacity may have multiple dimensions, such as weight and volume.

With instantaneous assignment $x_{jw}(t)$ and available worker capacity $C_w(t)$:

$$
\sum_j u_{jw}(t)x_{jw}(t)\leq C_w(t).
$$

Generalize to every resource $r$. Calendars contain shifts, breaks, leave, maintenance, travel, reservations and time-zone-aware availability. Jobs may require several roles or resources simultaneously; allocation must be atomic, not independent greedy acquisition. Add separation-of-duties constraints for approvals and inspections.

Estimated duration $\widehat d_{jm}$ and quality risk may depend on the execution mode, team, equipment, material and historical context. A skill score does not have a universal inverse relationship to execution time. Use calibrated estimates, quantify uncertainty, validate bias and preserve the relevant qualification/version at execution. Do not use subjective general-purpose person rankings as the basis for harmful employment decisions.

# 5. Space, inventory and logistics

## 5.1 Availability and conservation

Produced is not equivalent to available. An engine finished at factory A cannot be consumed at assembly station B until it has physically arrived, cleared any inspection and been allocated. Define

$$
\begin{aligned}
\operatorname{Available}(e,j,t)={}&
\operatorname{IdentityMatch}\land\operatorname{LocationMatch}\\
&\land\operatorname{QuantitySufficient}\land\operatorname{QualityOK}\\
&\land\operatorname{AllocationOK}\land\operatorname{TimeOK}.
\end{aligned}
$$

For fungible material of type $k$ at location $\ell$, use a conservation balance over an interval with explicitly ordered start and arrival events:

$$
I_{k\ell}(t+1)=I_{k\ell}(t)-C_{k\ell}(t)+P_{k\ell}(t+1).
$$

The consumption at start cannot exceed available stock, after considering earlier reservations and arrivals. Include physical dispatch, receipt, production, scrap and adjustment as explicit ledger events. Use compatible quantity units and conversion factors. A serialized entity occupies one exclusive location or containment state at a time; it cannot be incorporated into two vehicles. Track lot splitting, merging and actual quantities to avoid an incorrect all-or-nothing impact analysis.

## 5.2 Transportation as a process

A transport operation maps an entity's state at origin $u$ to a state at destination $v$ without creating another physical entity. Its execution may require packing, loading, carrier booking, truck movement, a ship, rail or aircraft leg, unloading, customs clearance, warehouse storage and a worker carrying the component a few metres. These are ordinary process definitions and can be nested and composed.

A transport edge has origin, destination, departures $D_a$, duration $\tau_a(d)$, transfer/handling requirements, capacity, cost and restrictions. For an entity ready at $t$, an earliest-arrival function is

$$
A_a(t)=\min_{d\in D_a\, :\, d\geq t+h_a,
\ \operatorname{Feasible}(a,d)}[d+\tau_a(d)].
$$

Set $A_a(t)=+\infty$ when no feasible departure exists. Minimizing arrival rather than simply taking the first departure also accommodates non-FIFO schedules. The local earliest-arrival calculation assumes capacity is available; scarce capacity must be reserved by the global plan.

For route $a_1,\ldots,a_n$, recursively propagate readiness and arrival times, including loading, unloading, transfer and booking constraints. The fastest leg is not necessarily the fastest end-to-end route. Departure calendars, time zones, missed connections, cutoffs and alternative transport paths matter. Continuous transport may be represented by feasible departure intervals rather than a fixed timetable.

## 5.3 Time-expanded network formulation

Represent a transport network with nodes $(\ell,t)$, movement edges between locations and waiting edges at the same location. For an entity $e$, use binary edge selection $y_{ea}$ (or a quantity flow for divisible material). For each vertex $v$:

$$
\sum_{a\in\delta^+(v)}y_{ea}-\sum_{a\in\delta^-(v)}y_{ea}=b_{ev},
$$

where $b_{ev}=1$ at the origin, $-1$ at the selected destination, and 0 otherwise. A feasible path also respects transfer feasibility, booking and timing. For each transport departure and capacity dimension $k$:

$$
\sum_e q_{ek}y_{ea}\leq C_{ak}.
$$

Equivalent event-based or time-dependent routing formulations may be more efficient than expanding every time step. A worker relocation is also a transport process with its own calendar and restrictions. Goods and workers can share transport capacity only where permissible.

# 6. Global scheduling and optimization

## 6.1 Modes and decision variables

For job $j$, let $\mathcal M_j$ contain admissible execution modes: worker or team, equipment, location, production method, supplier and input choices. A mode may instantiate a complete alternative subprocess graph. In a finite planning horizon $H$, define binary variables

$$
x_{jmt}=1\quad\Longleftrightarrow\quad
\text{job }j\text{ starts at }t\text{ in mode }m.
$$

Let $z_j$ indicate job selection. For allowed start times $T_{jm}$:

$$
\sum_{m\in\mathcal M_j}\sum_{t\in T_{jm}}x_{jmt}=z_j.
$$

Mandatory jobs have $z_j=1$ when their corresponding obligation is active. Optional modes and demand acceptance must be connected to the selected process graph. Prevent disconnected jobs or fictitious product completions. A mode must satisfy capability, qualification, location, allowed times and other mode-specific conditions. In this elementary nonpreemptive formulation,

$$
s_j=\sum_{m,t}t x_{jmt},\qquad
f_j=\sum_{m,t}(t+d_{jm})x_{jmt}.
$$

Use richer interval models for preemption, variable duration, staged resource usage or composite modes. Do not conflate an attempt's completion with output availability or release.

## 6.2 Constraint families

For an unconditional required predecessor $i\rightarrow j$:

$$
z_j\leq z_i,\qquad s_j\geq f_i+\tau_{ij}-M(1-z_j).
$$

$M$ is a valid bound derived from the horizon. For alternative prerequisites, activate the corresponding edge constraint only when that binding is selected. Explicit transfer jobs and output availability may replace a fixed lag $\tau_{ij}$. A completion at the wrong location or with failed postconditions cannot satisfy a prerequisite.

For each resource $r$ and time $t$:

$$
\sum_{j,m}\sum_{\substack{s\in T_{jm}\\s\leq t<s+d_{jm}}}
 u_{jmr}x_{jms}\leq C_r(t)-C_r^{\mathrm{committed}}(t).
$$

The right-hand side excludes capacity already reserved outside the decision set. For stages with different demands, use a time-varying demand profile. Add inventory conservation, serialized-item allocation, transportation capacity and flow, shift calendars, equipment setup, physical location, storage, safety, quality, legal restrictions and mandatory approvals. Future prerequisites and alternatives require conditional constraints, not just fixed topological order.

## 6.3 Priorities, deadlines and objectives

Assign priorities to demands, orders and explicit interventions, not only to jobs. A low-cost screw may be critical because its absence blocks many expensive vehicles. The downstream impact of a job can be estimated by

$$
p_j^{\mathrm{impact}}=\sum_{q\in\mathcal D(j)}p_q,
$$

where $\mathcal D(j)$ contains distinct dependent orders. Urgency may depend on the remaining critical path estimate $L_{jq}$ and deadline $D_q$:

$$
\operatorname{Slack}_j(t)=\min_{q\in\mathcal D(j)}(D_q-t-\widehat L_{jq}(t)).
$$

These are useful heuristic signals, not optimality proofs. Add waiting age, fairness and contractual constraints as appropriate. Critical regulatory or safety obligations may be mandatory, not merely high weights.

Let $Y_q$ denote a verified product completion within the horizon and $Y_q^{\mathrm{on}}$ a completion meeting its due date. Link these variables to required terminal jobs, available outputs, quality and evidence. Avoid treating the completion of every intermediate job as completed product throughput.

A configurable objective may be

$$
\begin{aligned}
\max\ \Phi={}&\sum_q p_qY_q+\sum_q b_qY_q^{\mathrm{on}}\\
&-\lambda_T\sum_q T_q-\lambda_B B_H-\lambda_W W_H\\
&-\lambda_C C_H-\lambda_E E_H-\lambda_S S_H,
\end{aligned}
$$

where $T_q$ is tardiness, $B_H$ backlog due within the horizon, $W_H$ accumulated work in progress, $C_H$ cost, $E_H$ energy and $S_H$ schedule disruption. The objective requires normalized or economically compatible weights. A backlog or terminal-value policy must prevent the optimizer from avoiding difficult orders solely to evade lateness penalties. For heterogeneous products, throughput may be measured in value-weighted completed orders, not just item counts.

Hard safety, quality, legal and resource constraints must not be exchangeable for monetary rewards. Lexicographic objectives or Pareto analysis can express trade-offs without arbitrary scalar weights. A lexicographic policy might prioritize essential safety work, then critical on-time deliveries, total production value, cost and schedule stability.

**Why global optimization matters:** an aircraft slot can serve only one engine. Engine A can arrive by day 3 via ship and still meet its deadline; Engine B is due on day 1 and needs the aircraft. Assigning the fastest route to A first yields one on-time order, whereas allocating the scarce aircraft to B yields two. Optimize across all active waves and scarce shared resources, not independently per job or product.

## 6.4 Dynamics, uncertainty and complexity

The mathematical problem contains resource-constrained project scheduling, flexible job-shop scheduling, multi-skilled assignment and capacitated transportation as special cases. Even restricted cases are computationally hard [R2-R5]. Do not promise exact global optimization for arbitrary factory-scale instances in real time.

Use a rolling horizon. Read an authoritative state snapshot with a version, construct alternatives, solve within a time budget, validate the result against the current state, and commit near-term reservations. Running or irrevocable work is fixed. Replan on significant changes and penalize unnecessary schedule churn. Debounce solver requests without delaying safety-relevant state processing.

Durations, transport times, failures and material supply may be uncertain. Begin with deterministic estimates and explicit buffers, then investigate scenario-based stochastic or robust optimization. For a scenario $\omega$:

$$
\max_{\pi}\ \mathbb E_\omega[\Phi(\pi,\omega)]
-\lambda\operatorname{Risk}(\pi),\qquad
\Pr(F_q\leq D_q)\geq 1-\epsilon_q.
$$

A policy $\pi$ must be nonanticipative: decisions use only information then available. Chance constraints are suitable only for probabilistic service targets; mandatory safety and legal requirements are not relaxed this way. Report solver time, bounds, optimality gap, feasibility, assumption versions and reasons for rejected or deferred work. Start with a simple deterministic feasible dispatch policy and compare it with exact small-instance solving and time-bounded CP-SAT/MILP or decomposition. OR-Tools has C++ scheduling support [R8]; solver selection remains an engineering evaluation, not a core dependency commitment.

# 7. Execution, persistence and provenance semantics

## 7.1 Lifecycle and external adapters

Separate the job obligation, attempt lifecycle, outcome, output availability and operator review. A possible lifecycle is waiting for prerequisites, eligible, reserved, dispatch pending, dispatched, claimed, executing, awaiting validation, terminal. Outcome may be successful, failed, cancelled or uncertain. Release of an output can require a separate process or approval. Acknowledgement changes intervention relevance; it does not rewrite failure. Retrying an uncertain physical operation can be hazardous: reconcile it first.

A transport-independent contract should support commands (dispatch, query, cancel where supported), durable correlation IDs, versioned payload schema, capabilities of each executor and events (accepted, claimed, progress, result, reconciliation). A GitHub workflow dispatch and authenticated callback, MQTT message pair, supplier HTTP request and reply, human task submission or PLC gateway can all implement the contract. External callbacks are claims from a source, not automatically verified physical truth. Verify origin, correlation, permissions, payload, expected state and evidence before accepting a state change.

## 7.2 Transactional state and distributed effects

A proposed robust baseline is one authoritative state writer per scheduling scope, a relational durable store, indexed projections, append-only domain events or a transactionally equivalent history, and a transactional outbox/inbox. Persist command intent before dispatch; use idempotency keys and fenced attempts; atomically apply accepted completion, resource and inventory changes. A duplicate report must not create another object, consume material twice or release a second output.

Exactly-once physical execution cannot be guaranteed by a database transaction or a delivery protocol alone. If a response is lost, the operation may already have occurred. Use executor-specific deduplication, query/reconciliation, leases/fencing where supported, operator review and explicit compensations. Reject stale or unauthorized mutations; retain conflicting observations as appropriate evidence without accepting them as state. Distinguish transaction commit order, source event time and observation time. Do not fabricate event order within an unresolved timestamp tie.

A restart must restore committed state, unfinished reservations, pending commands and timers. State projections and history must be checked for equivalence where replay is promised. Acknowledgements and supersessions remain scoped to the exact state record and policy. Do not use global static state or blocking solver work on a network event loop. Sharding and multi-tenant deployment come later, with explicit ownership and cross-scope reservation semantics; shared capacity cannot be counted independently in two shards.

## 7.3 Historical reconstruction and evidence

Use a typed history graph with entity-state nodes, execution/event nodes and versioned evidence. The graph encodes actual usage, production, responsibility and causal relationships. For target entity version $u$, its provenance is the backward-reachable ancestry of relevant typed edges. For a defective component, forward reachability yields a conservative candidate set; exact affected products require material quantity, containment, replacement, time and other relationship semantics.

Retain source identifiers, actual bindings, policy and process versions, timestamps, actor/role, qualification references, results, approvals, evidence digests and external references. A signed report or hash can support integrity and source authenticity; it does not prove that the claimed physical event occurred. Make corrections append-only where appropriate and maintain evidence integrity, backup, access control, retention, legal holds and export. Preserve historical uncertainty and missing metadata rather than inventing it.

W3C PROV already defines entity, activity and agent provenance [R6]; OCEL 2.0 and object-centric Petri nets already model events related to multiple objects [R7, R9]. The new framework should investigate interoperable exports and formal relationships to these models instead of inventing an incompatible standard unnecessarily. Preserve engine-specific binding, scheduling and evidence information where interchange formats cannot express it losslessly.

# 8. Proposed reference architecture

The following modules are logical responsibilities, not a mandate to create a service, class hierarchy or separate database for each one.

| Layer | Responsibility |
|---|---|
| Domain applications | core-ci, industrial production, logistics, quality and regulatory modules |
| Domain definitions | Typed product schemas, process recipes, policy predicates, adapters and projections |
| Planning API | Immutable planning snapshot, alternatives, constraints, objective, plan and explanation |
| Optimization | Pluggable deterministic/heuristic/exact solvers; no authority to mutate execution state |
| Orchestration kernel | Job creation, preconditions, atomic reservations, dispatch, transitions, output release and settlement |
| Provenance and persistence | Transactional facts, versioned bindings, indexes, durable history, evidence references |
| Executor adapters | GitHub, simulated runner, HTTP, MQTT, human tasks, ERP/MES, OPC UA gateways |
| Runtime and interfaces | SNode.C networking, authentication integration, SSE, REST, timers and database adapters |
| User interface | Operational summaries, exceptions, matrices, causal exploration and planned/actual schedules |

Prefer a reusable C++20 library with a small host application and explicit injected dependencies. Begin in a dedicated repository with one durable implementation and a deterministic simulation/test store. SNode.C is the networking/runtime foundation, not a home for industrial or CI policy. MQTTSuite can serve as one adapter or integration channel; AISuite can later support advisory analysis or external AI jobs, not authority to change state. Computationally expensive solving must be isolated from the event loop, for example through a bounded worker or separate solver process exchanging immutable snapshots and validated plans.

The persistence schema is to be designed from invariants and query requirements, not by mechanically renaming core-ci tables. Candidate relations include entity/type/state, process-definition/version, jobs/attempts, typed input and output bindings, resource/profile/qualification, reservations and calendars, event and causal-edge records, wave roots/obligations, plan/version and evidence. Use the smallest normalized representation that satisfies the formal model, index measurements and migration requirements. Avoid duplicate mutable truth, unnecessary managers or a generic abstraction for every column.

# 9. core-ci as the first reference application

## 9.1 The direction of dependency

The outcome is not a copy of core-ci renamed into a generic engine. The architecture must have a strict one-way dependency: the core-ci application uses a generic process backend; the generic backend does not import core-ci, GitHub or package publication semantics.

| Existing CI concept | Generic counterpart / CI mapping |
|---|---|
| Repository and admitted tag | Domain entity family and versioned release demand |
| Distribution, release, architecture | Target attributes and compatibility constraints |
| Build item | Job / output obligation |
| Workflow try and run | Execution attempt and external execution identity |
| Runner capacity | Executor resource, capabilities, slots and calendar |
| Frozen dependencies | Exact versioned input bindings and availability requirements |
| GitHub dispatch, claim and report | Adapter commands and accepted execution events |
| Artifact and publication plan | Produced digital entity and subsequent release operation |
| Package signing and feed writing | CI-specific writer processes and resource policy |
| Publication restore | Domain-specific compensating/release process; not general time reversal |
| Refresh and retry | Domain rules instantiating new dependent jobs or attempts |
| Wave membership and history | Generic causal graph with CI-compatible projection |
| Needs attention and acknowledgement | Generic review/attention state plus domain relevance policy |
| Dashboard | CI application projection, API and operator UI |

Use the accepted main revision `260e7bcc04b2f8d340be33ce105afd2df0c9c32c` as a known starting reference from the discussion, not as an assertion that it is the latest revision. Before implementation, pin the actual accepted checkout and record any subsequent changes. Read the specification, schema, scheduler, model, wave/history logic, transport, GitHub adapter and tests. The core-ci repository is [R14].

## 9.2 Migration without losing the existing working system

Phase A: inventory existing behavior and identify candidate domain-independent invariants. Write a characterization suite and trace corpus covering the current engine, including dependency selection, frozen inputs, publication, retries, restores, acknowledgements, overlapping waves, historical membership and reconnect behavior. Record accepted API and database contracts, baseline CPU/memory, transport and source size. Preserve the existing core-ci implementation while the research backend is immature.

Phase B: implement a minimal generic vertical slice with a simulated executor, versioned inputs and outputs, finite resources, transactional transitions, causal edges, duplicate/restart recovery, deterministic scheduling and a compact operator projection. Do not start with the entire optimization research agenda.

Phase C: build a CI domain adapter and use GitHubSim or isolated equivalent to run identical workload scenarios against old and new implementations. Compare normalized observed facts, output identities, permissible transitions, membership, scheduling policy and available actions. Exact order is required where promised; semantically equivalent valid schedules may differ where permitted. Do not dispatch the same real operation from both engines.

Phase D: port the core-ci application onto the new backend. Preserve its public role, GitHub interaction, package-specific rules, API/UI contracts and operational requirements. Map or import historical data into a versioned representation with verifiable identity, acknowledgement and causal history preservation. Retain rollback/export and test migration on private copies. If a field was historically unknown, it remains unknown.

Phase E: qualify the replacement in a private environment, benchmark against the pinned baseline, perform owner review and plan a separately approved controlled cutover. No production migration, release or change of signing authority is implied by this memo. Once the new backend is accepted, retire duplicated old core-ci orchestration logic rather than maintain two active schedulers indefinitely.

The existing core-ci line ceiling and transport budgets are evidence of engineering discipline. Preserve its agreed application scope until owner approval to change it. Measure the combined generic engine, adapters and core-ci application, not just the shrinking wrapper, so extraction cannot disguise complexity. Set a separate justified budget for new generic capabilities. Apply the Rubber Foil principle through consolidation, readability and measured necessity, not minification or artificial line accounting.

# 10. Second reference application: a connected industrial product

A synthetic automobile family is useful for formal stress tests. Use an illustrative configurable passenger vehicle with color, engine, transmission and electronics options, not real proprietary manufacturer data. Each order has a distinct vehicle identity and wave. Engine and electronics batches may be shared across orders. Production starts at multiple factories. Transport modes have departures and capacities. Assembly reserves qualified workers and equipment. Inspection may require rework; final release requires safety and quality evidence. A later defect triggers forward impact analysis and a corrective wave.

For a practical prototype, a connected sensor or small embedded device is more manageable than a complete automotive plant. A firmware build uses the same CI executor; PCB/component batches come from supplier events; inspection and assembly use a simulator or authorized test bench; movement uses location-labelled events; functional and cybersecurity tests produce evidence; a human approval releases the device. Demonstrate both backwards product genealogy and forwards vulnerability/material impact. Generate a scoped evidence export and a candidate DPP representation without claiming legal certification.

A controlled numerical benchmark should also demonstrate the aircraft-slot counterexample, multi-worker reservation, resource calendars, alternative suppliers, missed departures, quantity splitting, shared operations, uncertain callback outcome and dynamic replanning. Use only simulated or authorized operations in early research.

# 11. Human, safety, security and regulatory requirements

The worker profile is a sensitive area, not simply a vector of arbitrary scores. Prefer transparent role qualifications and human-maintained capability data, with an explicit reason for assignment, human oversight and correction/appeal mechanisms. Fair and sustainable workloads, rest periods, accommodations and legal employment constraints are part of feasibility, not costs that can simply be optimized away. Prohibit blanket individual productivity rankings and automated punitive decisions in the research prototype.

If the system uses AI for allocating tasks based on personal characteristics or evaluating workers, the EU AI Act's employment provisions may become relevant, including Annex III(4)(b), subject to the applicable classification and exceptions [R12]. GDPR principles of lawful processing, purpose limitation, minimization, accuracy, retention and safeguards for automated decisions apply where relevant [R13]. Obtain legal and labor review before real employee data or deployment. Mathematical optimization is not automatically equivalent to regulated AI; assess the actual intended system and use.

Product traceability should be retained under product- and evidence-specific rules. Employee identity, confidential supplier data and personal information must not be indiscriminately kept forever. Design separation of restricted identity/evidence data, authorization, retention and controlled deletion or pseudonymization, with integrity-preserving corrections and legal holds. For multi-company supply chains, exchange only authorized evidence and verifiable references; never assume that all companies will expose their internal production graph.

Require authentication, role/scope authorization, tenant isolation where relevant, secure adapter credentials, replay protection, least privilege, incident and recovery procedures, and human confirmation of consequential actions. All safety-critical decisions remain subject to the domain's qualified authority. Compliance modules shall be versioned and legally reviewed; historical release decisions retain the policy version actually applied.

# 12. Scientific program

## 12.1 Working title and abstract direction

Provisional paper title: **Causal Waves: Unifying Discrete Process Orchestration, Resource-Constrained Optimization and Product Provenance**.

The proposed paper introduces a typed, object-centric execution model that distinguishes planned alternatives, actual resource-bound executions and immutable causal evidence. It models location and scheduled transport, multi-skilled resources, shared outputs, priorities and dynamic rework under one set of orchestration semantics. A pluggable optimizer plans feasible operations; an authoritative kernel executes and records actual events. An existing CI/CD system is used as a migration and reproducibility benchmark, complemented by a discrete manufacturing and logistics reference scenario. This is a proposed abstract, not a claim of completed experiments or demonstrated novelty.

## 12.2 Related work and novelty investigation

The initial literature scan identifies substantial prior work. BPMN and workflow engines model process execution [R1, R15]. Resource-constrained single/multi-mode and multi-project scheduling, human resource flexibility and integrated production/transport scheduling are established optimization fields [R2-R5]. Object-centric Petri nets and event logs represent intertwined lifecycles, and W3C PROV addresses provenance [R6, R7, R9]. Time-dependent routing and durable workflow execution must also be compared. A full systematic search must examine object-centric execution (not only mining), production genealogy/MES, digital twins, event-driven resource scheduling and provenance-aware optimization. Investigate commercial platforms such as Camunda, Temporal, Tulip, Siemens Opcenter/Teamcenter, Critical Manufacturing, Celonis, osapiens and product cybersecurity tools using documented features and real demonstrations where possible. Do not infer a market gap from a feature list.

Candidate research contribution: a unified executable semantics in which versioned entity bindings, shared causal waves, alternative spatial-temporal process plans, resource allocation, external execution and regulatory evidence are connected without duplicating authority. The novelty might lie in the formal integration, implementation architecture, trace-preserving migration, explainable optimization or particular efficiency properties. Establish which claims are novel before submission.

## 12.3 Research questions and hypotheses

| Research question | Testable hypothesis / evaluation |
|---|---|
| RQ1: Model expressiveness | The same typed primitives express a specified class of workflow, CI and physical logistics scenarios without domain logic in the kernel. Demonstrate constructive mappings and state assumptions; do not claim universal completeness. |
| RQ2: Execution correctness | Under defined adapter and transaction assumptions, accepted events preserve material, reservation, identity and causal invariants across retries, duplicates and restart. Prove restricted properties and exercise fault injection. |
| RQ3: Optimization benefit | Integrated scheduling/assignment/transport improves weighted completions or on-time delivery over independently optimized stages under matched workloads and constraints. Quantify gains and compute cost; report null/negative results. |
| RQ4: Provenance | Shared waves and exact versioned bindings support correct backward and forward traceability, including rework and cross-order sharing, without double counting. Compare against known ground truth. |
| RQ5: Generalization and overhead | A core-ci application on the generic backend preserves defined observable behavior and meets predeclared performance and complexity budgets. A physical reference application demonstrates portability. |

## 12.4 Formal properties to establish

Define the state transition relation and allowed event histories precisely. Prove by induction for a bounded, explicitly specified model that valid transitions preserve invariants: unique identity, no over-allocation, no premature output use, valid causal order, one accepted terminal transition per attempt, no duplicated consumption under repeated delivery and exact wave set membership. Establish deterministic replay only when sufficient event and rule-version information is retained. State assumptions about clocks, event ordering, executor behavior, storage and failure model.

For liveness, state conditional properties rather than guarantees of eventual physical completion: a feasible ready job is eventually considered under a fair policy with available capacity and cooperative executors; blocked or infeasible obligations remain visible. Demonstrate that a rejected/stale solver plan cannot mutate authoritative state. Analyze the complexity of the restricted scheduling problem, for example via embedding known RCPSP or job-shop scheduling problems. Prove any claimed equivalence or transformation, rather than relying on diagrams alone.

## 12.5 Evaluation design

Use three benchmark classes: standard scheduling instances (PSPLIB single/multi-mode [R16]), the pinned core-ci scenarios and synthetic industrial/logistics instances with known ground truth. Start small enough for enumeration or exact solving and increase size, shared-resource contention, alternative-route count, duration variance and wave overlap. Use fixed seeds, solver budgets, identical hardware and repeated independent runs. Archive inputs, configurations, code revisions and raw results. Avoid using the same synthetic traces both to estimate and independently validate a learned duration model.

Compare earliest-ready/FIFO, criticality/priority rule, separate local scheduling plus routing and an integrated solver under comparable assumptions. Consider ablation of alternative paths, location constraints, shared-wave awareness and replanning. Measure weighted output, throughput, on-time delivery, tardiness/backlog, makespan, cost, inventory and work in progress, schedule churn, solver latency and optimality gap. Report feasibility and constraint violations independently from objective score.

Runtime metrics include accepted events per second, state-update latency, memory, database/stream volume, crash recovery, callback duplicates/reordering, rejected plans, replay correctness, ancestry/impact query latency and history growth. For user-facing evaluation, test whether operators can identify the next required intervention and reconstruct a product's evidence efficiently. Preserve compact summaries and progressive disclosure rather than exposing exhaustive data lists.

Prepare proof obligations, benchmark definitions and analysis protocol before measuring claimed improvements. A scientific paper may report a restricted model and measured subset first, while the implementation roadmap continues toward the complete platform. Consider operations research, software/process systems or industrial informatics venues depending on the strongest validated contribution. No publication or venue acceptance is guaranteed.

# 13. Implementation roadmap and gates

| Phase | Deliverable and exit criterion |
|---|---|
| 0. Research charter | Pin core-ci baseline; glossary, formal problem, related-work matrix, research questions, invariants, risk register; owner approves boundaries. |
| 1. Formal kernel | Typed identities, definitions, jobs, attempts, inputs/outputs, state transition rules, causal events and waves; executable model and invariant tests. |
| 2. Durable vertical slice | Transactional store, reservations, recovery, idempotency, simulated executor and deterministic scheduler; isolated restart/fault tests. |
| 3. core-ci application | Domain policies, GitHub adapter, publication and UI projections on generic backend; differential trace and migration checks. Initially retain baseline dispatch policy. |
| 4. Spatial and resource extension | Worker profiles, qualifications, quantities, containment, locations, schedules, travel and alternative multimodal transport; executable industrial simulation. |
| 5. Global optimization | Pluggable planner, time-bounded exact/heuristic solving, shared resources and rolling horizon; predeclared comparisons and robustness tests. |
| 6. Evidence and industrial application | Product genealogy, impact analysis, policy gates, evidence export, controlled connected-device prototype. |
| 7. Scientific and engineering qualification | Reproducible experiments, formal results, paper draft, final architecture review; independently approved core-ci cutover plan and later industrial validation. |

Stages can overlap in research, but implementation gates must prevent unvalidated generalization and production disruption. In particular, a minimal useful core-ci migration should not wait for every advanced optimization feature; once compatibility is demonstrated, more advanced planners can be evaluated through the same interface. Avoid a big-bang rewrite, an endless planning-only project or premature industrial feature expansion. The first implementation milestone is a running vertical slice, then a real core-ci application using it.

# 14. Decisions, risks and immediate next actions

Adopt the following proposed decisions now: independent generic backend; strict domain dependency direction; core-ci as first reference application and regression oracle; second physical-product application; separated planning, execution and provenance; formal invariants before implementation; incremental qualification before production cutover. No specific brand, final schema, solver or deployment topology is approved merely by this memo.

Key risks are overgeneralization, computational complexity, duplication of current core-ci semantics, incomplete observations of physical reality, unstable plans, inaccurate capability estimates, privacy/employment risks, evidence integrity and competition with mature platforms. Counter these through small verified slices, explicit invariants, pluggable solvers, human oversight, trace-based regression, realistic experiments and independent domain/legal review. The broad product hypothesis remains unvalidated until customer research and implementation evidence support it.

Immediate actions:

1. Save this memo as the versioned project charter. Preserve the complete preceding mathematical discussion as a separate design source if needed; the memo consolidates its principles rather than reproducing every illustration.
2. Decide the provisional project/repository name and licensing. Inventory the actual current core-ci checkout; pin the accepted revision and collect the existing specification and verification evidence.
3. Create a research literature matrix and formal specification with typed edge semantics, state-transition rules and exact invariants. Record open questions about settlement, resource release, uncertain results and dynamic alternatives.
4. Design and implement the smallest testable end-to-end vertical slice. Keep the existing core-ci operational application untouched during this work.
5. Create a CI adapter and prove a complete isolated CI scenario on the new backend. Expand to full core-ci parity and a safe migration plan.
6. Develop the industrial/logistics reference model and solver experiments in parallel with the scientific manuscript. Evaluate the claims before describing them as results.

**Final project principle:** The generic framework must know nothing about a particular car manufacturer, GitHub repository, transport provider or regulation. It knows typed entities, versioned process definitions, jobs, resources, constraints, execution events and causal evidence. Domain applications supply the rest. core-ci is the first concrete application, not the generic framework itself.

# Selected references and source register

Preliminary sources consulted on 13 December 2026. A systematic literature review and current legal applicability analysis are still required. The DOI and official standard links are intended as durable starting points.

- **R1.** OMG. *Business Process Model and Notation (BPMN), version 2.0.2.* 2014. [Specification](https://www.omg.org/spec/BPMN/2.0.2).
- **R2.** Hartmann, S.; Briskorn, D. *An updated survey of variants and extensions of the resource-constrained project scheduling problem.* European Journal of Operational Research 297(1), 1–14, 2022. [DOI](https://doi.org/10.1016/j.ejor.2021.05.004).
- **R3.** Gómez Sánchez, M.; Lalla-Ruiz, E.; Fernández Gil, A.; Castro, C.; Voß, S. *Resource-constrained multi-project scheduling problem: A survey.* European Journal of Operational Research 309(3), 958–976, 2023. [Publisher](https://www.sciencedirect.com/science/article/pii/S0377221722007639).
- **R4.** Hosseini, A.; Otto, A.; Pesch, E. *Scheduling in manufacturing with transportation: Classification and solution techniques.* European Journal of Operational Research 315(3), 821–843, 2024. [DOI](https://doi.org/10.1016/j.ejor.2023.10.013).
- **R5.** Berghman, L.; Kergosien, Y.; Billaut, J.-C. *A review on integrated scheduling and outbound vehicle routing problems.* European Journal of Operational Research 311(1), 1–23, 2023. [DOI](https://doi.org/10.1016/j.ejor.2022.12.036).
- **R6.** W3C. *PROV-DM: The PROV Data Model.* W3C Recommendation, 2013. [Standard](https://www.w3.org/TR/prov-dm/).
- **R7.** OCEL working group. *Object-Centric Event Log 2.0.* [Standard and formats](https://www.ocel-standard.org/).
- **R8.** Google OR-Tools. *The Job Shop Problem.* [C++ and other examples](https://developers.google.com/optimization/scheduling/job_shop).
- **R9.** van der Aalst, W. M. P.; Berti, A. *Discovering Object-centric Petri Nets.* Fundamenta Informaticae 175, 2020. [DOI](https://doi.org/10.3233/FI-2020-1946).
- **R10.** European Union. *Regulation (EU) 2024/2847 (Cyber Resilience Act).* [EUR-Lex](https://eur-lex.europa.eu/eli/reg/2024/2847/oj).
- **R11.** European Union. *Regulation (EU) 2024/1781 (Ecodesign for Sustainable Products Regulation).* [EUR-Lex](https://eur-lex.europa.eu/eli/reg/2024/1781/oj/eng), especially Articles 9–12 and applicable delegated acts.
- **R12.** European Union. *Regulation (EU) 2024/1689 (Artificial Intelligence Act).* [EUR-Lex](https://eur-lex.europa.eu/eli/reg/2024/1689), especially Article 6 and Annex III. [Commission Annex III resource](https://ai-act-service-desk.ec.europa.eu/en/ai-act/annex-3).
- **R13.** European Union. *Regulation (EU) 2016/679 (General Data Protection Regulation).* [EUR-Lex](https://eur-lex.europa.eu/eli/reg/2016/679/oj/eng).
- **R14.** SNodeC. *core-ci* [repository](https://github.com/SNodeC/core-ci); [known reference commit](https://github.com/SNodeC/core-ci/commit/260e7bcc04b2f8d340be33ce105afd2df0c9c32c). SNode.C [framework](https://github.com/SNodeC/snode.c).
- **R15.** Camunda. *Zeebe distributed orchestration engine.* [Product architecture](https://camunda.com/platform/orchestration-engine/). Vendor documentation, not an independent benchmark.
- **R16.** Kolisch, R.; Sprecher, A. *PSPLIB — A project scheduling library.* European Journal of Operational Research 96, 205–216, 1996. [Benchmark library](https://www.om-db.wi.tum.de/psplib/library.php).
