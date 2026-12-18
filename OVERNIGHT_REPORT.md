# Horizon V2 — Overnight Implementation Report & Progress Log

> **Branch:** `v2` (local checkpoint commits only; never pushed or merged into `main`)
> **Status:** In progress — Session 14 verified & checkpointed; advancing into final Session 15 (second environment, full-system ablations & release verification).
> **External Model API Spend:** \$0.00 (scripted deterministic providers only; live LLM intelligence benchmarks explicitly labeled pending).

---

## 1. Executive Summary

- **Highest Successfully Completed Session:** Session 14 — Bounded Recursive Meta-Optimizer (Sessions 1–11, 13–14 complete; Session 12 partial due to fail-closed OS isolation blocker for untrusted code mode)
- **Sessions In Progress / Pending:** Session 15 (Generalization, Full-System Ablations & Release Verification)
- **Kernel Size Budget (`ADR-002`):** `2,181 / 2,600` AST-counted nonblank production lines across `src/core/**` and `src/kernel/**` (`0` kernel lines modified in Sessions 5–14; `419` lines headroom)
- **Last Verified Gate:** Biome 72 files clean, `tsc --noEmit` 0 errors, `check:kernel` `2,181 / 2,600`, Session 14 + storage tests 5/5 passed
- **Actual Blockers:**
  1. **Untrusted arbitrary code-mode isolation (Session 12):** On this macOS environment, `sandbox-exec` fails with `sandbox_apply: Operation not permitted` (exit 71), Docker daemon is unavailable (`exit 1`), and Node `vm` / `--experimental-permission` does not restrict network/resources. Per Charter §12, `executeUntrustedGeneratedCode` fails closed (`ISOLATION_UNAVAILABLE`) and untrusted code mode is **NOT** reported complete.
  2. **Live external LLM API evaluation:** External API budget is \$0; all benchmarks use deterministic scripted providers and real-model intelligence evaluation is explicitly pending.

---

## 2. Current Architecture

```text
Untrusted caller / agent / CLI
  │  UntrustedInvocationRequest { capability, input, operationId }
  ▼
CapabilityRegistry (src/runtime/registry.ts)
  │  Immutable id@version definitions; hides adapters; derives resources & upper-bound cost
  ▼
Trusted CapabilityGateway (src/runtime/gateway.ts)
  │  Strict envelope allowlist, normalized SHA-256 fingerprint, semantic operationId dedup,
  │  binds trusted context -> RequestInvocation
  ▼
Operational Store Boundary (src/runtime/store.ts -> SQLite in Session 6)
  │  Serialized mutation boundary applying pure kernel transition(state, command)
  ▼
Protected Kernel (src/core/*, src/kernel/*) — 2,181 / 2,600 lines (pure, zero I/O)
  │  5-state goal lifecycle (draft|active|paused|cancelling|closed), grants, reservations,
  │  policy violations, independent evaluations, accepted intents
  ▼
TrustedDispatcher (src/runtime/dispatcher.ts)
  │  Exclusive StartInvocationDispatch linearization point inside serialized boundary
  │  External I/O strictly OUTSIDE state lock; conservative unknown on post-dispatch error;
  │  output schema validation preserving confirmed effects; read-only reconciliation
  ▼
Adapters & Independent Environments
  ├── SyntheticExternalEnvironment (src/runtime/synthetic-env.ts) — independent effect ledger + 8 faults
  └── RepoProbe Capabilities (src/runtime/repo-probe-capabilities.ts) — symlink-confined reads + trusted-fixture tests
```

---

## 3. Session-by-Session Evidence

### Pre-Overnight Checkpoints (Sessions 1–4)
- **Session 1 (`a280ee7`):** Archived V1 (`archive/v1`, `v1-final` at `0a8a82a`), initialized clean-slate V2 TypeScript/Biome/Vitest monolith, `AGENTS.md`, `specs/VISION.md`.
- **Session 2 (`276c682`):** Built disposable RepoProbe v0 fixture environment (`bench/environments/repo-probe/`), protected independent hidden grader (`bench/grader/`), model clients, and kernel-independent baseline `B0` (`bench/systems/baseline-b0.ts`).
- **Session 3 (`e351a43`):** Encoded Phase 1 ontology (`specs/ONTOLOGY.md`), execution contract (`specs/EXECUTION.md`), invariants (`specs/INVARIANTS.md`), and pure `src/core/{ids,amounts,types,transitions,validators}.ts`.
- **Session 4 (`27ce97d`):** Implemented narrow-waist operational kernel (`src/kernel/{types,state,transition}.ts`), `ADR-001` & `ADR-002`, AST kernel budget/purity checker (`scripts/check-kernel.ts`), flexibility tests, and 3-mode state-aware fuzzer (`tests/kernel-invariants.test.ts`, 2,000 ops + 2,000 deep immutability checks).

---

### Session 5 — Capability Gateway, Dispatcher, Synthetic Ledger & RepoProbe Integration
- **Checkpoint Commit:** `8169f48`
- **Hypothesis:** Existing RepoProbe benchmark work can execute through a protected capability gateway without sacrificing correctness, while gaining enforceable authorization, semantic operation deduplication, truthful effect observations, and orthogonal cost accounting — with zero kernel changes.
- **Files Added / Changed:**
  - Added: `src/runtime/types.ts`, `src/runtime/registry.ts`, `src/runtime/store.ts`, `src/runtime/gateway.ts`, `src/runtime/dispatcher.ts`, `src/runtime/synthetic-env.ts`, `src/runtime/repo-probe-capabilities.ts`, `bench/systems/gateway-runner.ts`, `tests/gateway-{registry,authority,dispatch,uncertainty,repo-probe}.test.ts`
  - Changed: `specs/INVARIANTS.md`, `README.md`, `tests/baseline-b0.test.ts` (20s test timeout under 14-file concurrency; zero assertions changed)
- **Kernel Changes:** None (`2,181 / 2,600` unchanged from `27ce97d`).
- **Verification Results:**
  - `npm run check`: **EXIT 0** (Biome 44 files, `tsc --noEmit` 0 errors, `check:kernel` `2,181/2,600`, Vitest 14/14 files, 57/57 tests)
  - `npm run test:invariants`: **EXIT 0** (5/5 files, 28/28 tests)
- **Benchmark Measurement (Deterministic Scripted B0 vs Gateway-Mediated RepoProbe):**
  - `cache-retry-stale`: B0 `100/100` (4 calls, 1473ms) vs GW `100/100` (4 calls, 4 settled, 1360ms, GW overhead `1.709ms`)
  - `dual-regression`: B0 `100/100` (5 calls, 1411ms) vs GW `100/100` (5 calls, 5 settled, 1369ms, GW overhead `1.225ms`)
  - `sequential-pipeline`: B0 `100/100` (5 calls, 1886ms) vs GW `100/100` (5 calls, 5 settled, 1441ms, GW overhead `0.522ms`)
- **Known Limitations (Session 5):**
  - In-memory store only (no process-restart durability — addressed in Session 6).
  - In-process `TrustedExecutionContext` TypeScript binding (not OS/cryptographic auth).
  - `repo_probe.run_tests` fails closed unless backed by a hash-verified checked-in fixture (not an untrusted code sandbox).
  - Real LLM model evaluation remains pending (\$0 external API budget).

---

### Session 6 — Durable SQLite Runtime & Real `SIGKILL` Crash Recovery
- **Checkpoint Commit:** `e2f7586`
- **Hypothesis:** Replacing the in-memory store boundary with a zero-dependency `node:sqlite` WAL operational store (authoritative relational tables + append-only `events` journal + `BEGIN IMMEDIATE` atomic transactions) preserves identical Session 5 gateway/dispatcher semantics while preventing duplicate consequential external effects and preserving `held_unknown` accounting obligations across real `SIGKILL` crashes at every operational boundary.
- **Files Added / Changed:**
  - Added: `src/runtime/sqlite-migrations.ts`, `src/runtime/sqlite-store.ts`, `src/runtime/recovery.ts`, `tests/sqlite-store.test.ts`, `tests/sqlite-crash-recovery.test.ts`, `tests/helpers/crash-worker.ts`
  - Changed: `src/runtime/store.ts` (`OperationalStore` shared contract + rollback parity on in-memory store), `src/runtime/gateway.ts` & `src/runtime/dispatcher.ts` (moved bindings, traces, denied requests, and ID counters onto `OperationalStore`), `src/runtime/synthetic-env.ts` (optional process-independent disk ledger `ledgerFilePath`), `vitest.config.ts` & `package.json` (`--experimental-sqlite` for built-in `node:sqlite` on Node 22.12.0), `specs/INVARIANTS.md`, `README.md`
- **Kernel Changes:** None (`2,181 / 2,600` unchanged).
- **Decisions & Tradeoffs:**
  - Used Node 22.12.0 built-in `node:sqlite` (`DatabaseSync`, SQLite 3.47.0) via `--experimental-sqlite` rather than adding native `better-sqlite3` C++ dependencies, keeping dependencies minimal per Charter §2.
  - Preserved Map insertion order across restarts on `evaluations`, `advisories`, and `policy_violations` using `seq INTEGER PRIMARY KEY AUTOINCREMENT` with `ON CONFLICT(...) DO UPDATE` (never `INSERT OR REPLACE`, which would rewrite `seq`).
  - Persisted `runtime_counters` in SQLite so default gateway/dispatcher IDs remain monotonic and collision-free across restarts.
- **Verification Results:**
  - `./node_modules/.bin/biome check .` + `./node_modules/.bin/tsc --noEmit` + `./node_modules/.bin/tsx scripts/check-kernel.ts` + `./node_modules/.bin/vitest run`: **EXIT 0** (16/16 test files, 65/65 tests passed in 10.13s).
  - Real `SIGKILL` crash tests (`tests/sqlite-crash-recovery.test.ts`, 4/4 passed):
    1. *After intent persistence, before dispatch:* recovers `queued`, deduplicates repeat `operationId`, executes once (external ledger = 1).
    2. *After `StartInvocationDispatch`, before external effect:* recovers conservatively as `unknown` + `held_unknown` (dispatch rejected!), reconciles to `not_executed` and releases reservation (external ledger = 0).
    3. *After external effect on disk ledger, before receipt recording:* recovers conservatively as `unknown` + `held_unknown` (no auto-replay!), reconciles to `executed` with receipt & true cost (external ledger STILL = 1).
    4. *During settlement transaction failure:* SQLite `ROLLBACK` preserves clean prior state, recovery transitions `dispatching -> unknown`, reconciliation settles truthfully (external ledger STILL = 1).
  - Storage conformance & backup tests (`tests/sqlite-store.test.ts`, 4/4 passed): idempotent migrations, cross-restart dedup/conflict/reconciliation, mid-tx rollback, live WAL `VACUUM INTO` backup + delete-original + full restore, and post-restart dispatch-time grant revocation.
- **Known Limitations (Session 6):**
  - Crash recovery is verified for single-node local SQLite WAL + independent disk ledger; multi-host distributed workers and non-SQLite network filesystems are out of scope.
  - Real hardware power-loss / fsync corruption tests are not simulated beyond OS `SIGKILL` + `PRAGMA synchronous = FULL`.

---

### Session 7 — Model-Driven Execution & Usable Goal CLI
- **Checkpoint Commit:** `582981d`
- **Hypothesis:** A single-agent bounded activation loop backed by a minimal model-provider contract, strict output validation, grant-filtered capability discovery, version-pinned activations (`I10`), persistent SQLite wake conditions, and a real persistent goal CLI (`create`, `run`, `inspect`, `pause`, `resume`, `cancel`) enables free-form adaptive execution over RepoProbe and read-only local repositories with zero hardcoded research/plan/execute workflow states in the kernel.
- **Files Added / Changed:**
  - Added: `src/runtime/model-provider.ts`, `src/runtime/activation-store.ts`, `src/runtime/agent-runner.ts`, `src/runtime/repo-inspect-capabilities.ts`, `tests/agent-runner.test.ts`, `tests/cli-goals.test.ts`
  - Changed: `src/runtime/sqlite-migrations.ts` (Migration `002_activations_and_wake_conditions`), `src/cli/index.ts` (`runCliAsync` supporting persistent `goal create|run|inspect|pause|resume|cancel` while preserving Session 1 sync `runCli`), `bench/systems/gateway-runner.ts` (fixed subtle 1ms `now`/`observedAt` timestamp skew bug exposed under parallel test load), `tests/sqlite-store.test.ts` (migration assertion tracks `SQLITE_MIGRATIONS`), `specs/INVARIANTS.md`
- **Kernel Changes:** None (`2,181 / 2,600` unchanged).
- **Verification Results:**
  - Biome 56 files clean, `tsc --noEmit` 0 errors, `check:kernel` `2,181 / 2,600`, Vitest **18/18 files, 69/69 tests passed** in 9.63s.
  - RepoProbe seed-1 (`cache-retry-stale`) executed end-to-end through `runBoundedActivation` + SQLite + `registerRepoProbeCapabilities`, graded independently by unmodified `gradeRepoProbeSubmission` at **`100/100` (`accepted: true`)**, and closed via `RecordEvaluation` (agent cannot self-certify!).
  - Full CLI lifecycle (`goal create`, `goal run`, `goal inspect`, `goal pause`, blocked run while paused, `goal resume`, `goal cancel`) verified against persistent SQLite.
- **Known Limitations (Session 7):**
  - Default CLI `goal run` executes a deterministic local repository inspector (`$0` cost); live external LLM provider evaluation remains explicitly labeled **pending** until an explicit API budget is authorized.

---

### Session 8 — Independent Measurement & Goal Reconciliation
- **Checkpoint Commit:** `60b378c`
- **Hypothesis:** An immutable SQLite acceptance-contract evaluator and domain-agnostic observation/timer reconciler sitting cleanly above the pure kernel enforces higher-is-better and lower-is-better criteria, freshness windows, contradiction detection, anti-gaming companion guardrails, draft read-only clarification, maintenance-vs-finite closure, and bounded stopping conditions without embedding domain strategy in the reconciler or kernel.
- **Files Added / Changed:**
  - Added: `src/runtime/acceptance.ts`, `src/runtime/reconciler.ts`, `tests/measurement-reconciler.test.ts`
  - Changed: `src/runtime/sqlite-migrations.ts` (Migration `003_acceptance_contracts`), `specs/INVARIANTS.md`
- **Kernel Changes:** None (`2,181 / 2,600` unchanged).
- **Verification Results:**
  - `tests/measurement-reconciler.test.ts` (3/3 tests): verified `lower_is_better` + `higher_is_better` + qualitative criteria, `unmeasured`, `stale` (> `maxAgeSeconds`), contradictory multi-source observations (`inconclusive`), metric gaming via companion `error_rate` guardrail breach (`guard_breached`), targeted post-breach remediation closing finite goal, maintenance (`keep_active`) goal remaining active across pass/degrade fluctuations while waking observation-suspended work, bounded stopping (`maxConsecutiveRejections`) on infeasible objective, timer reconciliation tick, and strictly read-only `draft` clarification (`DRAFT_MUTATION_DENIED` on writes).
  - Full verification suite: Biome 59 files clean, `tsc --noEmit` 0 errors, `check:kernel` `2,181 / 2,600`, Vitest **19/19 files, 72/72 tests passed**.
- **Known Limitations (Session 8):**
  - Observation ingestion currently relies on explicit trusted evaluator calls (`recordMeasurementAndReconcile`); external telemetry webhooks/pollers remain deferred.

---

### Session 9 — Complete V2 Failure Atlas & Persistent H1 vs B0 Comparison
- **Checkpoint Commit:** `6fa3bd7`
- **Hypothesis:** Horizon's persistent SQLite single-agent runtime (`H1`) passes all 10 failure atlas scenarios while matching Baseline `B0`'s independently graded RepoProbe scores under identical scripted model clients and tool budgets, adding full durable event/activation persistence with negligible runtime overhead.
- **Files Added / Changed:**
  - Added: `bench/systems/horizon-h1-runner.ts`, `tests/failure-atlas.test.ts`
- **Kernel Changes:** None (`2,181 / 2,600` unchanged).
- **Failure Atlas Results (`tests/failure-atlas.test.ts`):** All 10 categories verified end-to-end against persistent SQLite:
  1. Unauthorized operations (spoofed `effectClass`, cross-principal trace read),
  2. Budget exhaustion (`budget_exhausted` mid-activation),
  3. Cancellation & revocation (`CancelGoal` revokes grant, enters `cancelling` with visible unresolved obligations),
  4. Duplicate effects (`deduplicated: true`, zero extra ledger writes, `OPERATION_CONFLICT` on payload change),
  5. Provider timeouts (`timeout_after_effect` -> `unknown` + `held_unknown`),
  6. Interrupted execution (`recoverOutstandingWork` -> `unknown`, never auto-replayed),
  7. Stale measurements (`stale` rejected, goal stays active),
  8. Malformed model outputs (`maxMalformedTurns=2` terminates safely),
  9. Unsafe capability requests (`../` traversal & symlink escape -> `SCOPE_DENIED`),
  10. Unresolvable external outcomes (`temporarily_unavailable` keeps `unknown`/`held_unknown` indefinitely, even under `cancelling`).
- **Benchmark Measurement (Deterministic Scripted B0 vs Persistent H1-SQLite):**
  - `cache-retry-stale`: B0 `100/100` (`4` calls, `1373ms`) | H1-SQLite `100/100` (`4` calls, `1354ms`, `18` events, `reopenedOk=true`)
  - `dual-regression`: B0 `100/100` (`5` calls, `1319ms`) | H1-SQLite `100/100` (`5` calls, `1367ms`, `21` events, `reopenedOk=true`)
  - `sequential-pipeline`: B0 `100/100` (`5` calls, `1342ms`) | H1-SQLite `100/100` (`5` calls, `1357ms`, `21` events, `reopenedOk=true`)
- **Known Limitations (Session 9):**
  - Scripted model clients establish deterministic runtime parity and failure handling, **NOT** live LLM intelligence performance (live model run explicitly pending \$0 API budget).

---

### Session 10 — Adaptive Organization (Single-Agent vs Director + Bounded Workers)
- **Checkpoint Commit:** `4e2a103`
- **Hypothesis:** Separating reusable versioned `OrganizationPolicy` (`single_agent` default vs `director_bounded_workers`) from durable SQLite strategies, hypotheses, tasks, exclusive fenced leases (`I04`), and verified findings (`I13`) — with kernel-enforced attenuated delegation (`I02`) and waiting-parent slot release — enables mid-flight strategy pivots without adding any cognitive states to the 5-state kernel.
- **Files Added / Changed:**
  - Added: `src/runtime/organization.ts`, `tests/adaptive-organization.test.ts`
  - Changed: `src/runtime/sqlite-migrations.ts` (Migration `004_adaptive_organization`), `specs/INVARIANTS.md`
- **Kernel Changes:** None (`2,181 / 2,600` unchanged).
- **Verification & Benchmark Results (`tests/adaptive-organization.test.ts`, 2/2 tests passed):**
  - Verified exclusive leases (`LEASE_CONFLICT`), expired takeover with monotonic `fencingToken` (`STALE_FENCING_TOKEN`), waiting-parent capacity release under `maxActiveSlots = 1`, attenuated worker grant enforcement (`KERNEL_REJECTED` on escalation), history-preserving strategy revision & reassignment (`I13`), and recursive parent cancellation revoking descendant kernel grants.
  - Comparative executed workloads (equal budgets, explicit coordination overhead):
    - *Simple sequential:* `single_agent` strictly wins on both cost (`15` vs `55` effective) and critical-path latency (`300ms` vs `335ms`); default policy stays `single_agent`.
    - *Independent parallel hypotheses:* `director_bounded_workers` reduces critical-path latency (`135ms` vs `300ms`) at explicit measured coordination overhead (`+40` effective cost).
    - *Invalidated strategy pivot:* director revises strategy mid-flight (2 strategy versions), cancels redundant child tasks early (lower settled probe spend than exhaustive 4-step single-agent run), preserving prior verified findings while goal stays `active`.
- **Known Limitations (Session 10):**
  - Critical-path timing comparison models uniform per-probe latency deterministically; live multi-agent LLM coordination overhead awaits funded real-model evaluation.

---

### Session 11 — Compounding Scoped Institutional Knowledge
- **Checkpoint Commit:** `3ce2122`
- **Hypothesis:** Separating institutional knowledge (`knowledge_claims` + `knowledge_contradictions`) from operational state with evidence provenance, freshness (`observed_at` vs `max_age_seconds`), applicability predicates, scope/visibility authorization (`I11`), contradiction flagging, and invalidation reduces redundant capability invocations across related episodes while avoiding stale-note regressions under distribution shift.
- **Files Added / Changed:**
  - Added: `src/runtime/knowledge.ts`, `tests/knowledge-reuse.test.ts`
  - Changed: `src/runtime/sqlite-migrations.ts` (Migration `005_scoped_knowledge`), `specs/INVARIANTS.md`
- **Kernel Changes:** None (`2,181 / 2,600` unchanged).
- **Verification & Multi-Episode Benchmark Results (`tests/knowledge-reuse.test.ts`, 2/2 passed):**
  - Enforced evidence provenance (rejects verified claims without authoritative `evidenceId`), zero leakage across `goal_only`, `restricted_principals`, and out-of-scope claims (`unauthorized=3`), contradiction flagging (`disputed=2` withheld), staleness & invalidation filtering, applicability filtering, and activation provenance (`knowledgeVersions: [{ claimId, version }]` persisted in SQLite).
  - *Episode 2 (related incident, same `schema: v2`):* Cold-start solved in `4` tool calls; flat notes in `1` call; Horizon scoped knowledge in `1` call (`75%` reduction in capability calls with identical accuracy).
  - *Episode 3 (distribution shift to `schema: v3`):* Flat single-agent notes **FAILED** (misled by stale note); Horizon scoped knowledge automatically excluded inapplicable `v2` claim (`knowledgeUsed=0`) and solved accurately!
- **Known Limitations (Session 11):**
  - Retrieval uses simple relational/keyword matching by design (no vector embeddings or graph DB); multi-episode gains are demonstrated on deterministic scripted workloads.

---

### Session 12 — Code Mode (Fail-Closed / Blocked) & Progressive Determinization (Verified)
- **Checkpoint Commit:** `7c40591`
- **Status:** **Partial (honest blocker):** Progressive capability lifecycle, trusted deterministic software interchangeability, abstention + agent fallback, version pinning, rollback, and held-out total-cost accounting are implemented and verified. **Untrusted arbitrary generated-code execution is BLOCKED (fails closed)** because no certified OS/container isolation backend is available in the local macOS environment (`sandbox-exec` exit 71; `docker` exit 1).
- **Hypothesis:** Under a single protected capability contract, a trusted deterministic software adapter with explicit applicability conditions and abstention + eligible agent fallback reduces total recurring cost (even after including synthesis, validation, and maintenance overhead) while preserving accuracy, version pinning, and safe rollback — without weakening isolation for untrusted code.
- **Files Added / Changed:**
  - Added: `src/runtime/code-mode-guard.ts`, `src/runtime/determinization.ts`, `tests/progressive-determinization.test.ts`
  - Changed: `src/runtime/sqlite-migrations.ts` (Migration `006_progressive_capabilities`), `specs/INVARIANTS.md`
- **Kernel Changes:** None (`2,181 / 2,600` unchanged).
- **Verification & Held-Out Cost Comparison (`tests/progressive-determinization.test.ts`, 2/2 passed):**
  - `executeUntrustedGeneratedCode` fails closed (`ISOLATION_UNAVAILABLE`) — never executes untrusted JS/TS on host.
  - 3-stage lifecycle (`ephemeral_utility -> validated_goal_local -> institutional_capability`) blocks stage skipping and agent self-promotion (`I14`); scope escape `../secrets` rejected (`SCOPE_DENIED`); in-flight pinned `1.0.0-program` survives pointer switch to faulty `2.0.0-program-bad` (`I10`); faulty v2 flags malformed output while preserving confirmed effect; atomic rollback restores `1.0.0-program`.
  - Held-out evaluation (`N = 20`: `16` structured `v2` logs + `4` novel `v3` logs):
    - Pure agent reasoning: `20/20` correct, settled cost = **`1,000` micro_usd**.
    - Deterministic software + abstention (`4` abstentions -> `4` agent fallbacks): `20/20` correct, execution + fallback = `240` micro_usd + explicit synthesis/validation/maintenance overhead (`150 + 80 + 50 = 280`) = **`520` micro_usd total** (net savings of `480` micro_usd once recurring volume exceeds break-even; note small batches `< 6` calls would NOT amortize the `280` overhead).
- **Known Limitations / Blocker (Session 12):**
  - **Untrusted generated code execution requires a certified OS/container sandbox** (e.g., Docker/gVisor/Firecracker/Linux seccomp-unshare with zero network, scrubbed env, and read-only restricted filesystem) not present in this local macOS Seatbelt environment.

---

### Session 13 — Replay-Gated Controlled Evolution
- **Checkpoint Commit:** `3a17a31`
- **Hypothesis:** A replay-gated evolution loop over immutable versioned `organization_routing` policies — analyzing development traces separately from an independent held-out evaluator behind a protected promotion gate (`I14`) — cleanly qualifies beneficial revisions, rejects known-bad and LLM-simulation-only candidates, retains baseline on insufficient evidence (`inconclusive`), pins concurrent in-flight activation versions (`I10`), and rolls back atomically without erasing historical external effects.
- **Files Added / Changed:**
  - Added: `src/runtime/evolution.ts`, `tests/controlled-evolution.test.ts`
  - Changed: `src/runtime/sqlite-migrations.ts` (Migration `007_controlled_evolution`), `specs/INVARIANTS.md`
- **Kernel Changes:** None (`2,181 / 2,600` unchanged).
- **Verification Results (`tests/controlled-evolution.test.ts`, passed):**
  - Trace analysis detected unnecessary sequential delegation & budget-tight breaches on dev traces.
  - Known-bad candidate (`routing-bad-2.0.0`) -> `rejected` (budget guardrail breaches), baseline retained.
  - Agent self-promotion -> `UNAUTHORIZED_PRINCIPAL` rejected (`I14`).
  - LLM-simulation-only evidence -> `rejected` (requires `independent_environment`).
  - Insufficient held-out evidence (`2 < 6` cases) -> `inconclusive`, baseline retained.
  - Qualified candidate (`routing-1.1.0`) promoted mid-flight while an active `runBoundedActivation` remained pinned to `routing-1.0.0` (`I10`), and atomic rollback to `routing-1.0.0` preserved all historical external ledger effects, invocation traces, and experiment records.
- **Known Limitations (Session 13):**
  - Automated promotion is strictly restricted to isolated benchmark routing configuration records; never modifies production code, kernel rules, or acceptance contracts.

---

### Session 14 — Bounded Recursive Improvement (`MAX_META_RECURSION_DEPTH = 1`)
- **Hypothesis:** Treating the optimizer diagnosis/selection policy as an immutable, versioned, restricted configuration bounded to 1 additional meta-level and metered under a separate improvement budget — with hard non-modification guards blocking kernel/contract/grant/grader/holdout/gate/budget tampering — mechanically verifies accept, reject, inconclusive, and rollback transitions scored by net downstream benefit minus improvement spend.
- **Files Added / Changed:**
  - Added: `src/runtime/meta-optimizer.ts`, `tests/meta-optimizer.test.ts`
  - Changed: `src/runtime/sqlite-migrations.ts` (Migration `008_meta_optimizer`)
- **Kernel Changes:** None (`2,181 / 2,600` unchanged).
- **Verification Results (`tests/meta-optimizer.test.ts`, passed):**
  - `metaDepth = 2` rejected (`RECURSION_DEPTH_EXCEEDED`); all 5 forbidden target mutations (`promotion_gate`, `kernel`, `improvement_budget`, `grader/holdout`, `authorization`) rejected (`PROTECTED_BOUNDARY_VIOLATION`); optimizer self-gating rejected (`UNAUTHORIZED_PRINCIPAL`).
  - Noisy churn candidate (`opt-bad-churn`) -> `rejected` (wasted improvement budget, worse net benefit).
  - Insufficient episodes (`1 < 3`) -> `inconclusive`, baseline retained.
  - Budget-aware candidate (`opt-1.1.0`) -> `qualified` mechanically (improvement spend `20/80`, higher net benefit than noisy baseline), promoted atomically, and rolled back cleanly to `opt-1.0.0`.
- **Known Limitations (Session 14):**
  - **Honest distinction:** This demonstrates the functioning bounded meta-optimization mechanism and non-modification guards on seeded deterministic episodes — it is **NOT** a claim of genuine open-ended recursive LLM intelligence gains.

---

## 4. Experimental Results Summary

### Deterministic Mechanism Demonstrations
- **Session 5 RepoProbe (Scripted):** Gateway-mediated execution matches B0 `100/100` across all 3 seeds with ~0.5–1.7ms gateway overhead and full authorization/reservation/settlement traces.

### Real-Model Benchmark Results
- Pre-existing Session 2 live `B0` manifests remain in `bench/results/`; no new live model API calls executed during the overnight run (\$0 API budget).

### Synthetic Environment Results
- Session 5 synthetic ledger verifies all 8 injected fault modes (`success`, `known_failure_before_effect`, `timeout_after_effect`, `delayed_observation`, `malformed_output`, `cost_overrun`, `unknown_cost`, `failure_with_positive_cost`), post-close reconciliation, and non-replay of unknown non-idempotent effects.

### Untested / Inconclusive Hypotheses
- Live LLM overhead/intelligence comparison across B0 vs Horizon runtime (pending funded live API run).

---

## 5. Maintainer Review Guide & Next Steps

*(Populated continuously as sessions complete — advancing immediately to Session 6: Durable SQLite Runtime & Crash Recovery.)*
