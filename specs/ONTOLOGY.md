# Horizon V2 Core Ontology (Session 3)

This specification defines the **minimum shared vocabulary** required to make the RepoProbe v0 investigation path trustworthy, authorized, and independently verified. Every type below maps directly to an active Phase 1 requirement; future concepts are explicitly deferred.

---

## 1. Core Distinctions

| Distinction | Why Separate Runtime Types Exist |
| --- | --- |
| **Goal vs. Deliverable vs. Evaluation** | Producing a report (`Deliverable`) is a claim, not proof of success. Only an independent `Evaluation` satisfies the `GoalContract`. |
| **Principal vs. CallerContext vs. Grant** | A model-supplied role string confers zero authority. Identity originates from trusted host `CallerContext`; permissions follow scoped, revocable `Grant`s. |
| **GoalLifecycleState vs. GoalHealth** | Execution phase (`running`, `waiting`, `paused`) is independent of health diagnosis (`unknown`, `on_track`, `at_risk`, `guard_breached`). |
| **Invocation vs. Effect** | A requested tool call, an authorized intent, and an observed or `unknown` external consequence have distinct states and recovery rules. |
| **Budget vs. Reservation vs. Settlement** | Concurrent or unresolved (`unknown`) obligations must hold reserved capacity until settled or reconciled; integer minor units prevent float drift and `NaN`. |

---

## 2. Phase 1 Entities

### 2.1 Principal, CallerContext & Grant
- **`PrincipalKind`:** `"human_owner" | "agent_worker" | "executor" | "evaluator" | "scheduler"`.
  - No universal superuser exists. Each kind has a narrow set of legal commands.
- **`CallerContext`:** `{ principalId, principalKind }` attached by trusted transport/host wrappers (CLI, worker harness, grader wrapper, scheduler). Untrusted command payloads may never override caller identity.
- **`Grant`:** Scoped, revocable permission binding a `principalId` + `goalId` to allowed capability names, resource scope prefixes, allowed `CapabilityEffectClass`es, optional expiry timestamp, and revocation flag.

### 2.2 Goal & GoalContract
- **`GoalMode` (Phase 1):** `"produce" | "achieve"`.
  - `produce`: Deliver an artifact/report independently verified against the acceptance contract (RepoProbe v0 wedge).
  - `achieve`: Reach a verified target state once.
- **`GoalContract`:** Immutable, versioned definition (`contractVersion >= 1`) holding:
  - Objective statement and `mode`
  - Allowed workspace/resource scope
  - Acceptance criterion reference (e.g., RepoProbe grader version & threshold)
  - Hard resource budgets (`ResourceAmount[]`) and optional deadline timestamp
  - Approval requirement flag (`requiresHumanApproval`)
- **`GoalRecord`:** Mutable authoritative record tracking `goalId`, pinned `contractVersion`, `lifecycleState`, `health`, `healthReason`, `version` (monotonic optimistic concurrency counter), `createdAt`, and `updatedAt`.

### 2.3 Invocation & EffectIntent
- **`CapabilityEffectClass`:** `"read_only" | "idempotent_write" | "non_idempotent_write"`.
- **`InvocationRecord`:** One capability attempt for a goal, carrying:
  - `invocationId` and logical `operationId` (semantic operation identity for idempotency)
  - `goalId`, `principalId`, `grantId`, `capabilityName`, `capabilityVersion`, `effectClass`
  - `state` (`InvocationState`)
  - Optional `reservationId`, `receiptHash`, `errorCode`, `createdAt`, `updatedAt`

### 2.4 Evidence, Deliverable & Evaluation
- **`EvidenceRecord`:** Immutable recorded observation or tool receipt (`evidenceId`, `goalId`, `invocationId`, `sourceKind`, `contentHash`, `observedAt`, `learnedAt`). Observations are provenance-tagged source facts, not automatic truth.
- **`DeliverableRecord`:** Artifact or report submitted by an executing worker (`deliverableId`, `goalId`, `submittedBy`, `artifactHash`, `evidenceIds`, `submittedAt`). Submitting a deliverable **never** directly transitions a goal to `succeeded`.
- **`MeasurementFreshness`:** `"fresh" | "stale" | "unmeasured"`.
- **`EvaluationVerdict`:** `"accepted" | "rejected" | "inconclusive" | "unmeasured"`.
- **`EvaluationRecord`:** Recorded solely by an `evaluator` or `human_owner` principal (`evaluationId`, `goalId`, `contractVersion`, `evaluatorPrincipalId`, `verdict`, `freshness`, `guardBreached`, `evidenceIds`, `score`, `maxScore`, `summary`, `observedAt`, `recordedAt`).

### 2.5 Resource Amounts, Budgets & Reservations
- **`ResourceUnit`:** `"micro_usd" | "tokens" | "tool_calls"`.
  - `micro_usd` uses integer millionths of a US dollar (`1_000_000 = $1.00`), preserving exact sub-cent precision (e.g., `$0.006769 = 6_769 micro_usd`) with zero floating-point drift.
- **`ResourceAmount`:** `{ unit: ResourceUnit, value: number }` where `value` is strictly a non-negative safe integer (`0 <= value <= Number.MAX_SAFE_INTEGER`). `NaN`, `Infinity`, decimals, negatives, and unknown units are rejected at all boundaries.
- **`ReservationRecord`:** Holds an authorized upper-bound `reserved` amount (`active | settled | released | held_unknown`) against a goal's budget before I/O begins. Reservations for `unknown` effects remain `held_unknown` until reconciled.

---

## 3. Explicitly Deferred Concepts (Not in Session 3)

To prevent speculative complexity, the following concepts are intentionally omitted from `src/core/` until their implementing sessions:

- `maintain` / `optimize` numeric KPI window contracts → Session 8
- `Task`, `Commitment`, `Lease`, `FencingToken`, `OrganizationPolicy`, `Strategy` → Session 10
- Scoped `KnowledgeRecord` / `ConceptDefinition` retrieval → Session 11
- Versioned synthesized software capabilities → Session 12
- `Revision`, `Experiment`, `PromotionGate` → Sessions 13–14
