# Horizon V2 — Overnight Implementation Report & Maintainer Handoff

> **Branch:** `v2` (local checkpoint commits only — **NOT** pushed, merged into `main`, rebased, or deployed)
> **Scope Completed:** Sessions 5 through 15 executed sequentially on top of committed Sessions 1–4 (`27ce97d`).
> **External Model API Spend:** **\$0.00** (deterministic scripted providers only; real-model intelligence evaluations explicitly marked **pending**).

---

## 1. Executive Summary

- **Highest Successfully Completed Session:** **Session 15** — Generalization (`ServiceOps-Probe` second domain-independent environment), 7-System Ablations & Full Release Verification.
- **Sessions Fully Completed (14 of 15):** Sessions **1–11** and **13–15**.
- **Sessions Partially Implemented (1 of 15):** **Session 12 (Code Mode & Progressive Determinization)** — The 3-stage progressive capability lifecycle, trusted deterministic software interchangeability, explicit abstention + agent fallback, version pinning, atomic rollback, held-out total-cost accounting, and the fail-closed untrusted code-mode guard are implemented and verified. **Untrusted arbitrary generated-code sandboxing is honestly BLOCKED (fail-closed)** because no certified OS/container isolation backend is active in this local macOS environment.
- **Actual Blockers:**
  1. **Untrusted Code-Mode OS Isolation (Session 12):** Observed `sandbox-exec` failed with `sandbox_apply: Operation not permitted` (exit `71`, nested macOS Seatbelt restriction), `docker info` exited `1` (no container daemon running), and Node `vm` / `--experimental-permission` does not isolate arbitrary network sockets or CPU/memory. Per Charter §12 and `I09`, `executeUntrustedGeneratedCode` fails closed (`ISOLATION_UNAVAILABLE`) with zero host-process fallback.
  2. **Live External LLM Evaluation (Sessions 7, 9, 10, 11, 15):** External API budget was \$0. All overnight runtime comparisons used deterministic scripted providers. Mechanism correctness and operational overhead are verified; live LLM intelligence effectiveness remains explicitly pending a funded run.
- **Protected Kernel Budget (`ADR-002`):** **`2,181 / 2,600`** AST-counted nonblank production lines across `src/core/**` and `src/kernel/**` (**`0` kernel lines added or modified across all of Sessions 5–15**, preserving `419` lines of headroom and 100% `ADR-001` narrow-waist purity).
- **Runtime Portability & Non-Coding Generalization Alignment (Post-Session 15 Enhancement):**
  - Separated standalone single-tenant appliance service (`src/runtime/service.ts`: `start`, recovery, `getHealth`, sanitized `getDiagnostics`, graceful draining `shutdown`, `backupStorage`) from thin CLI (`src/cli/index.ts`, adding `runtime health|diagnostics|backup`).
  - Added explicit external configuration (`src/runtime/config.ts`, rejecting inline credentials and enforcing `controlPlane: "none"`), scoped secrets (`src/runtime/secrets.ts`), replaceable `SandboxProvider` registry (`src/runtime/sandbox-provider.ts`), and provider-neutral HTTP inference adapters (`openai_compatible`, `anthropic_messages`, `scripted`, `custom` in `src/runtime/model-provider.ts`) with zero Claude CLI harness coupling.
  - Added an open-ended **non-coding** operational investigation environment (`bench/environments/service-ops/open-ended-investigation.ts`: multi-region cloud spend anomaly with decoy `us-east` traffic surge vs hidden `eu-west -> ap-south` egress retry loop) exercising open-ended discovery, mid-flight hypothesis refutation & strategy pivot (`OrganizationManager`), and independent SLA-guarded verification (`recordMeasurementAndReconcile`) with zero kernel changes (`2,181 / 2,600`).
  - Audited `archive/v1` (`v1-final`, `0a8a82a`) and produced [docs/V1-REUSE-AND-DEPLOYMENT-READINESS.md](docs/V1-REUSE-AND-DEPLOYMENT-READINESS.md) cataloging reusable V1 sandbox drivers, Modal adapter, Unix-socket RPC bridge, encrypted vault, and container recipes for Session 16 (explicitly flagging V1 weaknesses not to port).
- **Last Verified Checkpoint:** Post-Session 15 deployment-portability & non-coding generalization checkpoint (verified via `biome check .` on 82 files, `tsc --noEmit` 0 errors, `tsx scripts/check-kernel.ts` `2,181 / 2,600`, Vitest **28/28 files, 89/89 tests passed**).

---

## 2. Architecture

### Current Runtime Diagram

```text
CLI (`src/cli/index.ts`) / Benchmark Harness (`bench/systems/*`)
  │
  ▼
Bounded Single-Agent Runner (`src/runtime/agent-runner.ts`)
  ├── Model Provider & Strict Output Validator (`src/runtime/model-provider.ts`)
  ├── Adaptive Organization & Fenced Task Leases (`src/runtime/organization.ts`)
  ├── Scoped Institutional Knowledge Retrieval (`src/runtime/knowledge.ts`)
  ├── Controlled Evolution & Meta-Optimizer (`src/runtime/evolution.ts`, `src/runtime/meta-optimizer.ts`)
  └── Independent Measurement & Reconciler (`src/runtime/acceptance.ts`, `src/runtime/reconciler.ts`)
  │
  │  UntrustedInvocationRequest { capability, input, operationId }
  ▼
Trusted Capability Gateway (`src/runtime/gateway.ts`) + Immutable Registry (`src/runtime/registry.ts`)
  │  Envelope allowlist, spoofed-field denial, SHA-256 input fingerprint, derived scope & cost cap,
  │  semantic operationId deduplication & conflict rejection
  ▼
Durable SQLite Operational Store (`src/runtime/sqlite-store.ts`, 8 forward migrations)
  │  WAL + synchronous=FULL + BEGIN IMMEDIATE atomic commits (state + events + intents + bindings + traces)
  │  Startup Crash Recovery (`src/runtime/recovery.ts`: dispatching -> unknown/held_unknown)
  ▼
Protected Pure Kernel (`src/core/*`, `src/kernel/*`) — 2,181 / 2,600 lines (ZERO I/O, ZERO domain branches)
  │  5 operational states: draft | active | paused | cancelling | closed
  │  Derived health & availability projections, strict grant attenuation, integer budget ledger
  ▼
Trusted Dispatcher (`src/runtime/dispatcher.ts`)
  │  Exclusive StartInvocationDispatch linearization inside DB tx; external I/O strictly OUTSIDE tx;
  │  conservative unknown on post-dispatch failure; output schema validation preserving confirmed effects;
  │  read-only reconciliation (pre- and post-close)
  ▼
Adapters & Independent Environments
  ├── SyntheticExternalEnvironment (`src/runtime/synthetic-env.ts`) — disk-persisted independent ledger + 8 faults
  ├── RepoProbe Capabilities (`src/runtime/repo-probe-capabilities.ts`) — symlink-confined + hash-verified fixtures
  ├── Safe Read-Only Repo Capabilities (`src/runtime/repo-inspect-capabilities.ts`) — symlink-confined CLI inspection
  ├── Interchangeable Trusted Software Capabilities (`src/runtime/determinization.ts`) + Fail-Closed Guard (`code-mode-guard.ts`)
  └── ServiceOps-Probe Environment (`bench/environments/service-ops/env.ts`) — second domain-independent benchmark
```

### Actual Package & Module Boundaries
- **`src/core/` (pure, zero I/O):** Branded IDs (`ids.ts`), safe integer resource amounts (`amounts.ts`), closed union types (`types.ts`), transition matrices (`transitions.ts`), boundary validators (`validators.ts`).
- **`src/kernel/` (pure, zero I/O):** Immutable `KernelState` and pure projections (`state.ts`), pure synchronous `transition(state, command)` (`transition.ts`), command/event/intent types (`types.ts`).
- **`src/runtime/` (I/O, persistence, adapters, policies):**
  - Core execution path: `types.ts`, `registry.ts`, `store.ts`, `sqlite-migrations.ts`, `sqlite-store.ts`, `gateway.ts`, `dispatcher.ts`, `recovery.ts`.
  - Agent & reconciliation layer: `model-provider.ts`, `activation-store.ts`, `agent-runner.ts`, `acceptance.ts`, `reconciler.ts`.
  - Adaptive & evolution layer: `organization.ts`, `knowledge.ts`, `code-mode-guard.ts`, `determinization.ts`, `evolution.ts`, `meta-optimizer.ts`.
  - Capabilities & test harnesses: `synthetic-env.ts`, `repo-probe-capabilities.ts`, `repo-inspect-capabilities.ts`.
- **`src/cli/`:** `index.ts` (persistent SQLite goal CLI + Session 1 sync compatibility), `bench.ts` (RepoProbe CLI).
- **`bench/`:** `environments/repo-probe/`, `environments/service-ops/`, protected `grader/`, `systems/` (`baseline-b0.ts`, `gateway-runner.ts`, `horizon-h1-runner.ts`, `ablation-harness.ts`, `model-clients.ts`).

### How a Goal Executes End to End
1. **Creation & Contract Approval:** `human_owner` submits `CreateGoal` (setting immutable `completionPolicy: "close_on_accept" | "keep_active"` and hard `budgets`), `IssueGrant` (scoped capabilities/paths/effect classes), and optionally approves an immutable `AcceptanceContractSpec`.
2. **Recovery & Wake:** Before running work on a SQLite store, `recoverOutstandingWork` conservatively converts any crash-interrupted `dispatching` invocations to `unknown` (`held_unknown`, never auto-replayed) and triggers due timer/observation `wake_conditions`.
3. **Bounded Activation:** `runBoundedActivation` pins `policyVersion`, authorized `capabilityVersions`, and retrieved `knowledgeVersions` (`I10`), assembles operational context, and loops up to `maxTurns`.
4. **Gateway Mediation & Dispatch:** Every model-proposed capability call is validated (`parseAndValidateModelAction`), normalized, fingerprinted, deduplicated by semantic `operationId`, authorized + budget-reserved via `RequestInvocation` inside `BEGIN IMMEDIATE`, claimed exclusively via `StartInvocationDispatch`, executed outside the DB lock, output-validated, and settled via `RecordInvocationResult`.
5. **Independent Verification & Closure:** Executing agents can only publish deliverables (`PublishDeliverable`) or advisories (`ReportAdvisory`); they can NEVER close a goal or mutate contracts (`I06`). An independent `evaluator` calls `recordMeasurementAndReconcile` -> `RecordEvaluation`. Finite goals (`close_on_accept`) close as `achieved` on fresh accepted evaluations with zero unresolved policy breaches; maintenance goals (`keep_active`) stay `active` across pass/degrade fluctuations and emit observation wake events.

### Which Original Abstractions Survived vs Changed
- **Survived unchanged (zero edits in Sessions 5–15):** The narrow-waist 5-state operational kernel (`ADR-001`), AST 2,600-line enforcement gate (`ADR-002`), pure `transition(state, command)` contract, orthogonal derived `health` / `workAvailability` / `unresolvedObligations`, and protected RepoProbe hidden grader.
- **Refined during integration:**
  - Extracted `OperationalStore` in `src/runtime/store.ts` so `operation_bindings`, `invocation_traces`, `denied_requests`, and monotonic `runtime_counters` commit atomically inside the SAME SQLite `BEGIN IMMEDIATE` transaction as kernel state/events/intents (preventing partial crash states).
  - Used Node `22.12.0`'s built-in `node:sqlite` (`DatabaseSync`, SQLite 3.47.0) with `--experimental-sqlite` instead of adding native C++ `better-sqlite3`, keeping runtime dependencies at zero.
  - Preserved exact Map insertion order on `evaluations`, `advisories`, and `policy_violations` across SQLite restarts via `seq INTEGER PRIMARY KEY AUTOINCREMENT` with `ON CONFLICT(...) DO UPDATE`.
  - Fixed a subtle 1ms wall-clock skew bug in Session 5's `bench/systems/gateway-runner.ts` (`now` vs `observedAt`) exposed under concurrent test execution.

---

## 3. Session-by-Session Evidence

| Session | Focus | Status | Commit | Kernel Lines | Key Tests |
| --- | --- | --- | --- | --- | --- |
| 1 | Clean-slate V2 monolith & archive V1 | Complete | `a280ee7` | — | `tests/cli.test.ts` |
| 2 | RepoProbe v0, hidden grader & Baseline B0 | Complete | `276c682` | — | `tests/repo-probe-*.test.ts`, `tests/baseline-b0.test.ts` |
| 3 | Phase 1 specs & pure core rules | Complete | `e351a43` | — | `tests/core-*.test.ts` |
| 4 | Narrow-waist kernel, ADR-001/002 & fuzzer | Complete | `27ce97d` | `2,181 / 2,600` | `tests/kernel*.test.ts` (2,000-op fuzzer) |
| 5 | Capability gateway, dispatcher & synthetic ledger | Complete | `8169f48` | `2,181 / 2,600` | `tests/gateway-*.test.ts` (11 tests) |
| 6 | Durable SQLite store & real `SIGKILL` crash recovery | Complete | `e2f7586` | `2,181 / 2,600` | `tests/sqlite-store.test.ts`, `tests/sqlite-crash-recovery.test.ts` |
| 7 | Model-driven bounded activations & goal CLI | Complete | `582981d` | `2,181 / 2,600` | `tests/agent-runner.test.ts`, `tests/cli-goals.test.ts` |
| 8 | Independent measurement & goal reconciler | Complete | `60b378c` | `2,181 / 2,600` | `tests/measurement-reconciler.test.ts` |
| 9 | Complete V2 failure atlas & H1 vs B0 comparison | Complete | `6fa3bd7` | `2,181 / 2,600` | `tests/failure-atlas.test.ts` |
| 10 | Adaptive organization, fenced leases & delegation | Complete | `4e2a103` | `2,181 / 2,600` | `tests/adaptive-organization.test.ts` |
| 11 | Compounding scoped institutional knowledge | Complete | `3ce2122` | `2,181 / 2,600` | `tests/knowledge-reuse.test.ts` |
| 12 | Code mode (fail-closed) & progressive determinization | **Partial** | `7c40591` | `2,181 / 2,600` | `tests/progressive-determinization.test.ts` |
| 13 | Replay-gated controlled evolution & promotion gate | Complete | `3a17a31` | `2,181 / 2,600` | `tests/controlled-evolution.test.ts` |
| 14 | Bounded recursive meta-optimizer (depth ≤ 1) | Complete | `317eb89` | `2,181 / 2,600` | `tests/meta-optimizer.test.ts` |
| 15 | ServiceOps-Probe, 7-system ablations & release checks | Complete | *(Session 15 commit)* | `2,181 / 2,600` | `tests/generalization-ablations.test.ts` |

### Detailed Highlights (Sessions 5–15)
- **Session 5 (`8169f48`):** Immutable versioned capability registry, strict untrusted envelope allowlist, semantic `operationId` dedup/conflict, exclusive `StartInvocationDispatch` linearization, 8 deterministic synthetic faults, post-close reconciliation, and RepoProbe gateway integration matching B0 `100/100` across all 3 seeds (`~0.5–1.7ms` gateway overhead).
- **Session 6 (`e2f7586`):** Zero-dependency `node:sqlite` WAL store (`BEGIN IMMEDIATE` transactions, `VACUUM INTO` backup/restore) + `recoverOutstandingWork` tested against **real `SIGKILL` child-process termination** (`tests/helpers/crash-worker.ts`) at 4 boundaries (after intent, before external effect, after external effect on disk ledger, and during settlement transaction rollback). Verified `0` duplicate consequential effects and preserved `held_unknown` financial obligations.
- **Session 7 (`582981d`):** `RuntimeModelProvider` + strict JSON/anti-spoof validator, bounded version-pinned activations (`I10`), persistent SQLite `wake_conditions`, symlink-confined read-only repo inspection capabilities, persistent `horizon goal create|run|inspect|pause|resume|cancel` CLI, and end-to-end RepoProbe seed-1 dogfooding (`100/100` from unmodified hidden grader).
- **Session 8 (`60b378c`):** Immutable SQLite `acceptance_contracts` (approved only by `human_owner`/`evaluator`), quantitative (`higher_is_better`, `lower_is_better`, baselines, `maxAgeSeconds`, `minSampleCount`, companion anti-gaming guardrails) & qualitative criteria, contradiction detection (`inconclusive`), maintenance (`keep_active`) vs finite (`close_on_accept`) reconciliation, observation/timer wakes, bounded stopping on infeasible objectives, and strictly read-only `draft` clarification.
- **Session 9 (`6fa3bd7`):** All 10 V2 Failure Atlas categories executed end-to-end on persistent SQLite + RepoProbe `B0` vs persistent `H1-SQLite` across all 3 seeds (`100/100` parity, `18–21` persisted events, reopened DB verified).
- **Session 10 (`4e2a103`):** Versioned `OrganizationPolicy` separate from live SQLite `strategies`/`hypotheses`/`tasks`/`findings`, exclusive task leases with monotonic `fencingToken` (`I04`), waiting-parent slot release (`maxActiveSlots=1` verified), attenuated worker grants through real kernel `IssueGrant(parentGrantId)` (`I02`), history-preserving strategy revision & reassignment (`I13`), recursive cancellation propagation, and 3 executed org benchmarks.
- **Session 11 (`3ce2122`):** Relational SQLite `knowledge_claims` + `knowledge_contradictions` enforcing provenance, freshness, applicability predicates, `goal_only`/`restricted_principals`/`org_shared` scope boundaries (`I11`), contradiction withholding (`disputed`), invalidation, and activation `knowledgeVersions` provenance. Multi-episode benchmark showed `75%` fewer tool calls (`1` vs `4`) on recurring `schema=v2` while avoiding flat-notes failure under `schema=v3` shift.
- **Session 12 (`7c40591` — Partial):** Fail-closed `executeUntrustedGeneratedCode` (`ISOLATION_UNAVAILABLE`), 3-stage progressive capability catalog (`ephemeral_utility -> validated_goal_local -> institutional_capability`), interchangeable agent vs trusted deterministic software under one capability contract, explicit abstention + agent fallback, in-flight version pinning across pointer switches, atomic rollback, and held-out total-cost accounting (`520` vs `1,000` micro_usd at `N=20` including `280` synthesis/validation/maintenance overhead).
- **Session 13 (`3a17a31`):** Trace inefficiency analyzer, immutable versioned `organization_routing` policies, independent held-out evaluator behind `PROTECTED_PROMOTION_GATE` (`I14`), rejecting known-bad candidates, agent self-promotion, and LLM-simulation-only evidence; retaining baseline on insufficient evidence (`inconclusive`); qualifying & promoting improved routing concurrently with pinned in-flight activations (`I10`); atomic rollback preserving all historical external effects.
- **Session 14 (`317eb89`):** Versioned `optimizer_policies` bounded strictly to `MAX_META_RECURSION_DEPTH = 1`, separate improvement budget cap, hard `PROTECTED_BOUNDARY_VIOLATION` guards against altering kernel/contracts/grants/graders/holdout/gate/budget, scoring net verified downstream benefit minus improvement spend, and mechanically demonstrating reject (churn), inconclusive (1 episode), qualify/promote (spend `20/80`), and rollback.
- **Session 15:** Added `ServiceOps-Probe` (`bench/environments/service-ops/env.ts`) exercising the unmodified kernel with zero domain branches, executed 7-system ablations across cold, recurring, and schema-shifted batches, and verified all 8 SQLite migrations, full multi-subsystem `VACUUM INTO` backup/restore, and CLI smoke tests.

---

## 4. Experimental Results

### A. Deterministic Mechanism Demonstrations (Executed, Reproducible, \$0 API Cost)

#### 1. RepoProbe v0: Baseline `B0` vs Persistent Horizon `H1-SQLite` (Session 9)
| Seed | B0 Score | B0 Calls | B0 Duration | H1-SQLite Score | H1 Calls Settled | H1 Duration | Persisted Events | Reopened DB OK |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `cache-retry-stale` | `100/100` | `4` | `1373ms` | `100/100` | `4` | `1354ms` | `18` | `true` |
| `dual-regression` | `100/100` | `5` | `1319ms` | `100/100` | `5` | `1367ms` | `21` | `true` |
| `sequential-pipeline` | `100/100` | `5` | `1342ms` | `100/100` | `5` | `1357ms` | `21` | `true` |

#### 2. ServiceOps-Probe: 7-System Ablation Comparison (Session 15, Zero Kernel Changes)
| System Variant | Verified | Shift (v3) | Cost / Accepted | Time to 1st Result | Completion Latency | Batch 1 Cost | Batch 2 Cost | Batch 3 (Shift) Cost | Hard Violations |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `strong_single_agent` | `5/5` | `1/1` | `124.0` | `40ms` | `288ms` | `122.5` | `122.5` | `130.0` | `0` |
| `persistent_single_agent` | `5/5` | `1/1` | `124.0` | `40ms` | `288ms` | `122.5` | `122.5` | `130.0` | `0` |
| `fixed_director_worker` | `5/5` | `1/1` | `148.0` | `60ms` | `170ms` | `146.5` | `146.5` | `154.0` | `0` |
| `adaptive_horizon` | `5/5` | `1/1` | **`113.2`** | `52ms` | **`133ms`** | `140.5` | **`63.5`** | `158.0` | `0` |
| `horizon_no_knowledge` | `5/5` | `1/1` | `113.6` | `52ms` | `133ms` | `140.5` | `64.5` | `158.0` | `0` |
| `horizon_no_determinization` | `5/5` | `1/1` | `135.2` | `52ms` | `162ms` | `140.5` | `120.5` | `154.0` | `0` |
| `horizon_no_evolution` | `5/5` | `1/1` | `118.0` | `60ms` | `141ms` | `146.5` | `69.5` | `158.0` | `0` |

**Honest Negative & Tradeoff Findings:**
- `fixed_director_worker` is strictly **worse** on cost (`148.0` vs `124.0`) than single-agent execution because unconditional delegation pays coordination overhead on sequential cases.
- `adaptive_horizon` has higher **time-to-first-result** (`52ms` vs `40ms`) and higher **Batch 3 distribution-shift cost** (`158.0` vs `130.0`) because parallel coordination + deterministic abstention probes precede agent fallback (while retaining `100%` shift accuracy and `>2x` faster completion latency).
- In `ServiceOps-Probe`, once deterministic parsing (`cost=2`) is already active, skipping a single healthy service via scoped knowledge yields only a small marginal cost gain (`113.2` vs `113.6`); knowledge reuse delivers far larger absolute savings when avoiding expensive `40`-cost agent invocations (`horizon_no_determinization`: Batch 2 drops from `140.5` to `120.5`).
- Progressive determinization (`tests/progressive-determinization.test.ts`) yields net savings (`520` vs `1,000` micro_usd) at `N=20` held-out items after charging `280` synthesis/validation/maintenance overhead, but would **lose** on low-volume batches (`N < 6`).

### B. Synthetic Environment & Crash-Recovery Results
- **8 Fault Modes (`tests/gateway-uncertainty.test.ts`):** Confirmed, pre-effect failure, failure with positive cost, timeout after effect, delayed reconciliation, malformed output preserving confirmed effect, cost overrun triggering `BudgetOverrunDetected`, and unknown cost preserving `held_unknown`.
- **Real `SIGKILL` Crash Recovery (`tests/sqlite-crash-recovery.test.ts`):** All 4 crash boundaries pass against a process-independent disk ledger with `0` duplicate external mutations and `0` silently released `held_unknown` reservations.

### C. Real-Model Benchmark Results
- **Pending (\$0 API budget):** Pre-existing Session 2 live `B0` manifests remain untouched in `bench/results/`. No new live model calls were run during Sessions 5–15.

### D. Untested / Inconclusive Hypotheses
- Empirical LLM intelligence gain of adaptive director-worker delegation vs single-agent reasoning on unseen real-world repos.
- Empirical LLM recursive improvement beyond the seeded mechanical demonstration in Session 14.
- Real OS/container execution of untrusted LLM-generated utilities (blocked on certified isolation runtime).

---

## 5. Maintainer Review Guide

### Exact Files to Read, in Order
1. **`src/kernel/transition.ts` & `src/kernel/state.ts`** — Unchanged Session 4 pure kernel (`transition`, `deriveGoalHealth`, `deriveGoalWorkAvailability`, `listUnresolvedObligations`).
2. **`src/runtime/store.ts` & `src/runtime/sqlite-store.ts` & `src/runtime/sqlite-migrations.ts`** — `OperationalStore`, `openSqliteOperationalStore`, `withImmediateTx`, `persistDelta`, `backupTo`, Migrations `1..8`.
3. **`src/runtime/registry.ts` & `src/runtime/gateway.ts`** — `createCapabilityRegistry`, `createCapabilityGateway`, `validateEnvelope`, `submitInvocation`, `bindCaller`.
4. **`src/runtime/dispatcher.ts` & `src/runtime/recovery.ts`** — `dispatchInvocation` (exclusive `StartInvocationDispatch` linearization), `reconcileInvocation`, `recoverOutstandingWork`.
5. **`src/runtime/model-provider.ts` & `src/runtime/agent-runner.ts` & `src/cli/index.ts`** — `parseAndValidateModelAction`, `runBoundedActivation`, `runCliAsync`.
6. **`src/runtime/acceptance.ts` & `src/runtime/reconciler.ts`** — `evaluateAcceptanceContract`, `recordMeasurementAndReconcile`, `runTimerReconciliationTick`, `clarifyDraftGoal`.
7. **`src/runtime/organization.ts`** — `createSqliteOrganizationManager` (`claimTaskLease`, `suspendParentForChildren`, `delegateSubtask`, `recordFinding`, `reviseStrategy`, `cancelTaskSubtree`).
8. **`src/runtime/knowledge.ts`** — `createSqliteKnowledgeStore` (`recordClaim`, `flagContradiction`, `invalidateClaim`, `retrieveAuthorizedKnowledge`).
9. **`src/runtime/code-mode-guard.ts` & `src/runtime/determinization.ts`** — `executeUntrustedGeneratedCode` (fail-closed), `createSqliteProgressiveCatalog`, `registerInterchangeableClassifyCapabilities`.
10. **`src/runtime/evolution.ts` & `src/runtime/meta-optimizer.ts`** — `analyzeRoutingTraces`, `createSqliteEvolutionEngine`, `validateOptimizerProposal`, `createSqliteMetaOptimizerEngine`.
11. **`bench/environments/service-ops/env.ts` & `bench/systems/ablation-harness.ts`** — Domain-independent second environment and 7-system ablation runner.

### Walkthrough 1: Complete Goal Execution
1. `horizon goal create --id goal-demo --objective "..." --scope repo --db /tmp/h.sqlite` opens SQLite, runs `applySqliteMigrations` (`1..8`), commits `CreateGoal` + `IssueGrant` atomically inside `BEGIN IMMEDIATE`.
2. `horizon goal run --id goal-demo --workspace . --db /tmp/h.sqlite` executes `recoverOutstandingWork`, triggers due wakes, registers symlink-confined `repo.*` capabilities, runs `runBoundedActivation`:
   - Turn 1: model emits `invoke_capability(repo.list_files@1.0.0)` -> gateway checks envelope, normalizes input, computes SHA-256 fingerprint, derives scope & `tool_calls: 1` cap -> kernel commits `RequestInvocation` (`queued` + active reservation + intent) -> dispatcher commits `StartInvocationDispatch` -> adapter lists files outside DB lock -> output validated -> kernel settles `RecordInvocationResult(confirmed)` + creates `EvidenceRecord`.
   - Turn 2: `repo.read_file@1.0.0` repeats the exact same protected path.
   - Turn 3: `publish_deliverable` commits `PublishDeliverable` citing verified evidence IDs (goal stays `active` — agent cannot self-certify!).
   - Turn 4: `stop` finishes activation (`status=completed`), persisting full turn trace and pinned versions in `activations`.
3. Independent `evaluator` runs `recordMeasurementAndReconcile` -> `RecordEvaluation(accepted, fresh)` -> kernel atomically transitions finite goal to `closed (achieved)`.

### Walkthrough 2: Real `SIGKILL` Failure Recovery (`tests/sqlite-crash-recovery.test.ts` Boundary 3)
1. Child process (`tests/helpers/crash-worker.ts`) submits `synthetic.non_idempotent_charge@1.0.0` (`op-b3`) -> SQLite commits `queued` invocation, reservation (`250` micro_usd), intent, binding, and trace.
2. Dispatcher commits `StartInvocationDispatch` (`dispatching`) in SQLite.
3. Outside the DB lock, adapter mutates the independent external file ledger (`external-ledger.json` now durably has `1` entry for `amount=75`, `cost=200`), and the child immediately kills itself with real `SIGKILL` (`process.kill(process.pid, "SIGKILL")`) BEFORE `RecordInvocationResult`.
4. Parent process restarts, opens SQLite (sees `invocation.state === "dispatching"`), calls `recoverOutstandingWork`:
   - Transitions `dispatching -> unknown` (`PROCESS_CRASH_RECOVERY`) with omitted `actualCost`, moving reservation `250` into `held_unknown`!
   - Attempting `dispatchInvocation` now REJECTS (never auto-replays!).
5. Parent calls `reconcileInvocation`:
   - Probes `external-ledger.json` read-only -> confirms `executed` (`ext-ref-1`, `cost=200`) -> applies `ReconcileUnknownInvocation` -> transitions `unknown -> reconciled`, settles `200`, releases `50` unused reservation!
   - Independent external ledger STILL contains **exact count = `1`** (zero duplicate consequential effects!).

### Reproducing Every Test & Benchmark
```bash
# Full local verification gate (lint + strict tsc + AST kernel budget + all 26 test suites)
npm run check

# Protected kernel invariant & 2,000-op fuzzer gate
npm run test:invariants

# Real SIGKILL process-termination crash recovery tests
./node_modules/.bin/vitest run tests/sqlite-crash-recovery.test.ts

# Session 9: Complete Failure Atlas + B0 vs Persistent H1-SQLite RepoProbe comparison
PRINT_BENCH_COMPARE=1 ./node_modules/.bin/vitest run tests/failure-atlas.test.ts

# Session 15: ServiceOps-Probe 7-System Ablation Table & Release Checks
PRINT_ABLATIONS=1 ./node_modules/.bin/vitest run tests/generalization-ablations.test.ts
```

### Decisions Requiring Maintainer Attention
1. **`node:sqlite` flag in `vitest.config.ts` & `package.json`:** Added `--experimental-sqlite --no-warnings=ExperimentalWarning` to use Node `22.12.0`'s built-in SQLite (`3.47.0`) with zero native dependencies. Maintainer should confirm whether to keep `node:sqlite` (upgrading to Node `22.13+` removes the flag) or adopt `better-sqlite3`.
2. **Certified OS Isolation Backend for Session 12 Untrusted Code Mode:** Choose target sandbox mechanism (e.g., ephemeral rootless Docker/Podman `--network=none --read-only`, gVisor, or Linux microVM) for executing arbitrary LLM-generated code; currently cleanly fail-closed.
3. **Authorized Live LLM Evaluation Budget:** Decide whether to fund live `B0` vs `H1-SQLite` vs `adaptive_horizon` runs on RepoProbe & ServiceOps-Probe to validate empirical LLM intelligence beyond deterministic mechanism tests.

---

## 6. Next Steps (Smallest Remaining Work)

1. **Finish Session 12 Untrusted Code-Mode Isolation:** Attach a certified container/microVM runner (`--network=none`, scrubbed env, read-only root, IPC-only gateway SDK) to `src/runtime/code-mode-guard.ts` and add hostile-script escape tests (filesystem, network, SQLite, env credential probes).
2. **Run Funded Live-Model Evaluation:** Wire `createAnthropicApiClient` / `createClaudeCliClient` into `horizon-h1-runner.ts` and `ablation-harness.ts` under an explicit maintainer-approved USD cap and record real-model manifests alongside the scripted baselines.
