# Horizon V2 Execution Semantics (Narrow-Waist Operational Kernel)

The kernel enforces **deterministic execution semantics**, not deterministic workflows. See [ADR-001](../docs/decisions/ADR-001-narrow-waist-operational-kernel.md).

---

## 1. Goal Operational Lifecycle (5 States)

```text
draft ────┬──> active ──┬──> paused ──┬──> active
          │             │             ├──> cancelling ──> closed
          ├──> cancelling             └──> closed
          └──> closed   ├──> cancelling ──> closed
                        └──> closed
```

| From | Allowed `To` States | Operational Meaning |
| --- | --- | --- |
| `draft` | `active`, `cancelling`, `closed` | Contract not finalized; **only `read_only` discovery invocations permitted** (`U01`). |
| `active` | `paused`, `cancelling`, `closed` | Authorized to pursue the objective; stays `active` across strategy shifts and `keep_active` evaluations. |
| `paused` | `active`, `cancelling`, `closed` | Prevents new starts & newly prohibited dispatches; resuming preserves full history. |
| `cancelling` | `closed` | Draining in-flight `dispatching` / `unknown` obligations while blocking all new starts (`U17`). |
| `closed` | *(none)* | Terminal state with independently recorded `GoalOutcome`; unresolved obligations remain visible and reconcilable. |

### Operational Guarantees (Pause, Resume, Cancel, Close)

| Operation | Guarantee |
| --- | --- |
| **Pause** | Prevent scheduling new work and dispatching newly prohibited effects. |
| **Resume** | Reconsider eligible work without losing evidence, deliverables, evaluations, advisories, policy violations, or reservations. |
| **Cancel** | Revoke goal grants (cascading to child grants), cancel queued invocations, release unused active reservations, block new work, and drain `cancelling -> closed (cancelled)` only once both in-flight invocations and `held_unknown` accounting obligations are resolved. |
| **Close** | Record terminal outcome (`achieved`, `partially_achieved`, `failed`, or `cancelled`) without hiding or erasing unresolved external effects (`dispatching` / `unknown`), `held_unknown` accounting reservations, or unresolved policy violations (`GoalClosed` + `listUnresolvedObligations`). |

None of these operations implies that an already-executed external effect has been reversed. In particular, `outcome: "achieved"` certifies **only** that an independent evaluator accepted the contract criteria on fresh evidence with zero unresolved policy violations at closure; it does **not** assert that outstanding `dispatching`/`unknown` effects have completed or that unsettled `held_unknown` accounting obligations are zero or within cap.

### Post-Close Command Semantics
Once a goal is `closed`:
- **Rejected (10 commands):** `CreateGoal` (duplicate ID), `IssueGrant`, `TransitionGoal`, `RequestInvocation`, `StartInvocationDispatch`, `PublishDeliverable`, `ReportAdvisory`, `RecordEvaluation`, `CloseGoal`, `CancelGoal`.
- **Permitted (narrowly scoped to outstanding obligations & idempotent admin):**
  - `RecordInvocationResult` — only for an invocation that was already `dispatching` prior to closure.
  - `ReconcileUnknownInvocation` — only for an invocation in `unknown` state OR an invocation with a remaining `held_unknown` reservation (settling the unresolved accounting obligation once explicit `actualCost` is established; post-close overruns still emit `BudgetOverrunDetected` and record `budget_overrun`).
  - `RevokeGrant` — idempotent administrative no-op (`grantIds: []`) when grants are already revoked.

---

## 2. Budget Authorization vs. Explicit Zero-Cost & Truthful Settlement

- **Authorization (`RequestInvocation`):** Strictly enforces `reserved + settled + heldUnknown + estimatedCost <= cap` and blocks further cost-incurring authorizations once an unresolved `budget_overrun` exists.
- **Explicit cost establishment (`RecordInvocationResult`, `ReconcileUnknownInvocation`):**
  - Effect outcome and cost settlement are distinct: `"failed_known"` and `"not_executed"` may incur positive external spend, and **omitted `actualCost` is never treated as zero cost**.
  - A trusted executor MUST establish known zero cost explicitly (`actualCost: { unit, value: 0 }`) to release a reservation to `0`.
  - When `actualCost` is omitted on `RecordInvocationResult` (`confirmed` or `failed_known`) or `ReconcileUnknownInvocation` (`unknown -> reconciled`), the effect outcome is recorded while the reservation stays in `held_unknown` (`budget.heldUnknown`), preserving the unresolved accounting obligation until explicitly settled via `ReconcileUnknownInvocation` with `actualCost`.
  - If actual settled spend causes `reserved + settled + heldUnknown > cap`, settlement **succeeds** to preserve historical truth, updates `budget.overrun`, emits `BudgetOverrunDetected`, records an unresolved `"budget_overrun"` `PolicyViolationRecord`, and blocks all subsequent cost-incurring authorizations.

---

## 3. Health Precedence, Targeted Remediation & Freshness Guarantees

### Independent Signal Storage & Derived Precedence (`deriveGoalHealth`)
1. **Unresolved `PolicyViolationRecord` (`deterministic_policy`)** → `status: "guard_breached"`.
2. **Latest `EvaluationRecord` (`independent_evaluation`)** when decisive (`fresh` + `accepted` → `on_track`; `rejected` or `stale` → `at_risk`) — underlying `latestAdvisory` remains preserved and returned alongside it, never overwritten.
3. **Latest `at_risk` `AgentAdvisoryRecord` (`agent_advisory`)** when no decisive evaluation exists → `status: "at_risk"`.
4. **Otherwise** → `status: "unknown"`, `source: "none"`.

### Targeted Guardrail Violation Remediation (`resolvesViolationIds`)
- Unrelated, stale, or unmeasured evaluations **never** clear an outstanding policy violation.
- A `fresh`, non-breached, decisive (`accepted` or `rejected`) evaluation resolves **only** the specific `guard_breach` violation IDs explicitly named in `resolvesViolationIds` when:
  1. `evidenceIds` is non-empty (every evidence belongs to `goalId`),
  2. Every targeted `violationId` exists on `goalId`, is an unresolved `"guard_breach"` (never `"budget_overrun"`), and
  3. At least one cited remediation evidence was observed at or after the violation's detection timestamp (`evidence.observedAt >= violation.detectedAt`).
- `close_on_accept` auto-closure as `achieved` requires zero remaining unresolved policy violations on the goal.

### Freshness Enforcement Split
- **Enforced deterministically by kernel (`transition()`):** Valid UTC ISO-8601 format, microsecond-exact `observedAt <= command.now` (no future observations on evaluations or evidence), `freshness === "fresh"` required for `achieved` and guardrail remediation, post-breach remediation evidence ordering (`evidence.observedAt >= violation.detectedAt`), finite bounded `0 <= score <= maxScore`, and rejection of spoofed authority fields even on direct `transition()` calls.
- **Relies on independent evaluator principal:** Checking whether external repository/environment state drifted since observation (e.g., RepoProbe's `workspaceHash === baselineHash` check), assigning `"fresh" | "stale" | "unmeasured"`, and verifying semantic relevance of cited evidence to a specific remediated guardrail.

---

## 4. Invocation Lifecycle & Gateway Trust Boundary (Session 5 Contract)

```text
proposed ──┬──> authorized ──┬──> queued ──┬──> dispatching ──┬──> confirmed
           └──> denied       └──> cancelled└──> cancelled     ├──> failed_known
                                                              └──> unknown ──> reconciled
```

- Inside the pure kernel, `RequestInvocation` atomically validates `proposed -> authorized -> queued` (storing `queued` on accept, or returning typed `Rejection` without storing an active invocation on deny; Session 5/6 gateway audit logs record denied attempts durably).
- `unknown` has only one outgoing transition: `unknown -> reconciled` (`I05`, `U07`).
- **Gateway trust boundary (implemented in Session 5):** Trusted `CallerContext`, clock `now`, capability `effectClass` (resolved from the trusted capability registry), and upper-bound `estimatedCost` authorization MUST originate strictly from trusted host/gateway components — never from untrusted model-supplied JSON fields.
