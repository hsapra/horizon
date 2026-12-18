# Horizon V2 Core Ontology (Narrow-Waist Operational Model)

This specification defines the **minimum shared vocabulary** inside Horizon's narrow waist: authority, obligations, resources, evidence, and operational reality — never cognitive workflow phases. See [ADR-001](../docs/decisions/ADR-001-narrow-waist-operational-kernel.md).

---

## 1. Core Distinctions

| Distinction | Why Separate Runtime Types Exist |
| --- | --- |
| **Operational lifecycle vs. derived health vs. derived availability vs. outcome** | `GoalRecord` stores operational reality (`draft`, `active`, `paused`, `cancelling`, `closed`) and terminal `outcome`. Both `WorkAvailability` and `DerivedGoalHealth` are pure projections over persisted truth — never overwritten by an individual agent. |
| **Evaluator verdict vs. contract completion policy** | The evaluator establishes whether acceptance criteria are met; the approved `GoalContract.completionPolicy` (`close_on_accept` vs. `keep_active`) determines whether acceptance closes the goal. |
| **Effect outcome vs. cost settlement** | An operation's external effect (`confirmed`, `failed_known`, `unknown`, `reconciled`) is distinct from its incurred cost; omitted `actualCost` is never assumed to be zero (preserving `held_unknown` until explicit `actualCost`, including explicit `0`, is established), and actual external overruns settle truthfully without blocking settlement. |
| **Accepted goal outcome vs. unresolved operational obligations** | Closing a goal records its terminal `outcome` while preserving full visibility and reconcilability of any outstanding `dispatching`/`unknown` invocations, `held_unknown` reservations, and unresolved `PolicyViolationRecord`s. |
| **Principal vs. CallerContext vs. Grant** | A model-supplied role string confers zero authority. Identity originates from trusted host `CallerContext`; permissions follow scoped, revocable, attenuable `Grant`s. |

---

## 2. Phase 1 Entities

### 2.1 Principal, CallerContext & Grant
- **`PrincipalKind`:** `"human_owner" | "agent_worker" | "executor" | "evaluator" | "scheduler"`.
- **`CallerContext`:** `{ principalId, principalKind }` attached strictly by trusted transport/host wrappers. Untrusted payloads may never override caller identity.
- **`Grant`:** Scoped, revocable permission binding `principalId` + `goalId` (optionally attenuated from `parentGrantId`) to allowed capabilities, resource scope prefixes, allowed `CapabilityEffectClass`es, optional expiry, and revocation flag.

### 2.2 Goal, GoalContract & Pure Projections
- **`GoalLifecycleState` (5 operational states):** `"draft" | "active" | "paused" | "cancelling" | "closed"`.
- **`CompletionPolicy` (on immutable `GoalContract`):** `"close_on_accept" | "keep_active"`.
- **`GoalOutcome` (recorded only when `closed`):** `"achieved" | "partially_achieved" | "failed" | "cancelled"`.
- **`GoalRecord`:** Pure operational record (`goalId`, `contractVersion`, `lifecycleState`, optional `outcome` + `outcomeReason`, optimistic CAS `version`, `createdAt`, `updatedAt`). Health and availability are **derived**, not mutated onto `GoalRecord`.
- **`WorkAvailability` (`deriveGoalWorkAvailability`):** `"runnable" | "waiting_for_event" | "blocked"`.
- **`DerivedGoalHealth` (`deriveGoalHealth`):** Projects `{ status, source, reason?, activePolicyViolations, latestEvaluation?, latestAdvisory? }` from three independently persisted collections:
  1. **`PolicyViolationRecord`** (`deterministic_policy`): Unresolved `guard_breach` or `budget_overrun` records.
  2. **`EvaluationRecord`** (`independent_evaluation`): Recorded solely by `evaluator` or `human_owner`.
  3. **`AgentAdvisoryRecord`** (`agent_advisory`): Non-authoritative concerns (`info` | `at_risk`) reported by an agent without clobbering evaluations or policy violations.
- **`UnresolvedObligations` (`listUnresolvedObligations`):** Projects `{ unresolvedInvocationIds, heldUnknownReservations, unresolvedPolicyViolations }` independently of `goal.outcome`.

### 2.3 Invocation, Evidence, Deliverable & Budgets
- **`CapabilityEffectClass`:** `"read_only" | "idempotent_write" | "non_idempotent_write"`.
- **`InvocationRecord`:** One capability attempt (`invocationId`, logical `operationId`, `goalId`, `principalId`, `grantId`, `capabilityName`, `capabilityVersion`, `effectClass`, `state`, optional `reservationId`, `receiptHash`, `errorCode`).
- **`EvidenceRecord`:** Immutable provenance-tagged observation or receipt (`evidenceId`, `goalId`, optional `invocationId`, `sourceKind`, `contentHash`, `observedAt <= learnedAt`).
- **`DeliverableRecord`:** Worker artifact linked to recorded evidence; never closes or certifies a goal.
- **`ResourceUnit` & `ResourceAmount`:** Safe non-negative integers in `"micro_usd" | "tokens" | "tool_calls"`.
- **`BudgetEntry` & `ReservationRecord`:** Tracks `{ cap, reserved, settled, heldUnknown, overrun }`. Authorization respects `reserved + settled + heldUnknown + estimated <= cap`; settlement truthfully records actual external spend and tracks any `overrun` above `cap`.

---

## 3. Explicitly Deferred Primitives

- `Task` / exclusive `Lease` / fencing tokens / `WakeCondition` → Session 10
- Scoped `KnowledgeRecord` / `ConceptDefinition` retrieval → Session 11
- Versioned synthesized software capability registry → Session 12
- `Revision` / `Experiment` / protected `PromotionGate` → Sessions 13–14
