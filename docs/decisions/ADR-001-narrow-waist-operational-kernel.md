# ADR-001: Narrow-Waist Operational Kernel (5 Lifecycle States + Orthogonal Projections)

- **Status:** Accepted (Session 4, maintainer-approved with post-review refinements)
- **Protected paths affected:** `AGENTS.md`, `specs/ONTOLOGY.md`, `specs/EXECUTION.md`, `specs/INVARIANTS.md`, `src/core/**`, `src/kernel/**`, `scripts/check-kernel.ts`

## Governing Kernel Review Principle

> **The kernel represents authority, obligations, resources, evidence and operational reality. It does not represent the cognitive process through which intelligence discovers how to achieve a goal.**

This is a standing review rule for every future kernel change. If a proposal introduces cognitive or workflow states such as `researching`, `planning`, `learning`, `optimizing`, or `reorganizing` into the kernel, the default answer is **no** — those are intelligent behaviors above the kernel, not fundamental runtime semantics.

---

## Problem

An early Session 3 draft modeled 11 goal lifecycle states (`draft`, `clarifying`, `awaiting_approval`, `ready`, `running`, `waiting`, `paused`, `cancelling`, `succeeded`, `failed`, `cancelled`). That mixed operational authorization, cognitive/workflow phases, work availability, and terminal outcomes into one rigid state machine.

## Decision

1. **Five operational `GoalLifecycleState` values only:**
   - `draft` — Contract or acceptance criteria not yet finalized; **only `read_only` discovery invocations are permitted** (`U01`).
   - `active` — Authorized to pursue the objective via any legal composition of primitives.
   - `paused` — Prevents scheduling new work and dispatching newly prohibited effects; resuming reconsiders eligible work without losing history.
   - `cancelling` — Propagates cancellation to grants/queued work and drains in-flight `dispatching` or `unknown` obligations while blocking new starts.
   - `closed` — Terminal operational state paired with an independently recorded `GoalOutcome` (`achieved | partially_achieved | failed | cancelled`), explicitly distinguished from unresolved operational/accounting obligations (`listUnresolvedObligations`).
   - None of pause, resume, cancel, or close implies that an already-executed external effect has been reversed.

2. **Derived `WorkAvailability` (projection, never freely writable):**
   - Computed by `deriveGoalWorkAvailability(state, goalId, now?)` from persisted operational state (lifecycle, active grants, invocations, budgets, and later tasks/wake conditions). No single agent can unilaterally block a goal.

3. **Contract-owned `completionPolicy`:**
   - `GoalContract.completionPolicy` (`"close_on_accept" | "keep_active"`) is immutable per contract version.
   - Evaluators determine whether criteria are satisfied; the approved contract determines whether acceptance closes the goal. Ongoing goals (`keep_active`) capture both passing and regressing evaluations in history without closing.

4. **Independent health signals and pure derived health projection:**
   - Agent advisories (`state.advisories`), independent evaluations (`state.evaluations`), and deterministic policy violations (`state.policyViolations`) are stored independently with immutable provenance.
   - `deriveGoalHealth(state, goalId)` projects user-facing health (`guard_breached > independent_evaluation > agent_advisory > unknown`) without clobbering underlying signals.
   - Unrelated, stale, or unmeasured evaluations **never** clear an outstanding policy violation. A fresh, non-breached, decisive evaluation may resolve **only** the specific `guard_breach` violation IDs explicitly named in `resolvesViolationIds` for which it cites non-empty post-breach remediation evidence (`observedAt >= violation.detectedAt`). `budget_overrun` violations are never cleared by evaluations.

5. **Truthful cost settlement, explicit zero cost, overruns, and effect-vs-cost separation:**
   - **Authorization** (`RequestInvocation`) strictly respects available budget (`reserved + settled + heldUnknown + estimated <= cap`).
   - **Settlement** (`RecordInvocationResult`, `ReconcileUnknownInvocation`) distinguishes effect outcome from cost settlement (failed or `not_executed` operations may still incur provider cost).
   - **Omitted `actualCost` is never assumed to be zero:** A trusted executor must establish known zero cost explicitly (`actualCost: { unit, value: 0 }`). Whenever `actualCost` is omitted on `RecordInvocationResult` (`confirmed` or `failed_known`) or `ReconcileUnknownInvocation`, the reservation remains in `held_unknown` (`budget.heldUnknown`) so the unresolved accounting obligation stays visible and reconcilable until explicit `actualCost` is recorded.
   - Actual externally incurred spend exceeding `cap` settles truthfully (without requiring a budget top-up), emits `BudgetOverrunDetected`, records an unresolved `budget_overrun` policy violation (`guard_breached`), and prevents additional unauthorized expenditure.

6. **Post-close command boundary, achieved certainty limits, and idempotent revocation:**
   - `close_on_accept` auto-closure as `achieved` requires zero remaining unresolved policy violations on the goal (after applying any valid targeted `resolvesViolationIds` remediation in the same evaluation).
   - `outcome: "achieved"` certifies **only** that an independent evaluator accepted the contract criteria on fresh evidence; it does **not** certify that outstanding `dispatching` / `unknown` effects completed, that external effects were reversed, or that `held_unknown` costs are zero/within cap. `GoalClosed` explicitly lists both `unresolvedInvocationIds` and `heldUnknownReservationIds`, and `listUnresolvedObligations` preserves them visibly.
   - Once `closed`, work-creating and evaluation commands are rejected; only legitimate outstanding obligation resolution (`RecordInvocationResult` for already-`dispatching`, `ReconcileUnknownInvocation` for already-`unknown` or remaining `held_unknown` accounting obligations) and idempotent administrative `RevokeGrant` (returning `grantIds: []` when already revoked) remain legal.

7. **Freshness enforcement split & Gateway trust boundary (Session 5 contract):**
   - **Deterministically enforced in kernel:** Valid UTC ISO-8601 format, microsecond-exact `observedAt <= now` (no future observations), `freshness === "fresh"` required for `achieved` and targeted `guard_breach` remediation, post-breach evidence ordering (`evidence.observedAt >= violation.detectedAt`), finite bounded `score`/`maxScore`, and rejection of spoofed authority fields even on direct `transition()` calls.
   - **Relies on independent evaluator:** Assessing whether external repository/metric state drifted since `observedAt`, assigning `"fresh" | "stale" | "unmeasured"`, and confirming semantic relevance of remediation evidence to a specific guardrail.
   - **Gateway trust boundary (implemented in Session 5):** Trusted `CallerContext`, clock `now`, capability `effectClass` (from the trusted capability registry), and upper-bound `estimatedCost` authorization may **never** originate from untrusted model-supplied fields.

8. **Honest AST-based kernel size budget (`scripts/check-kernel.ts` & [ADR-002](./ADR-002-ast-kernel-enforcement-budget.md)):**
   - Counts **100%** of nonblank lines in every production file under `src/kernel/**` and `src/core/**` that contains any runtime executable code (functions, classes, calls, or control flow), verified via TypeScript AST (`ts.createSourceFile`), against the `2,600`-line hard ceiling established in ADR-002. Only strictly AST-verified zero-runtime type-only files are excluded per `AGENTS.md` §4.

9. **Staged Architectural Flexibility Acceptance Tests:**
   - **Implemented in Session 4:** Valid/invalid lifecycle transitions, state-aware + adversarial + failure fuzzing with deep immutability and measured coverage, evaluation without automatic closure (`keep_active`), protected-state mutation attempts, pause/resume/cancel/close & post-close matrix, budget overrun truthfulness, and domain-independent goal representation.
   - **Deferred until implementing sessions (no fake stubs):** Recursive delegation, mid-flight strategy adaptation, dynamic organizational restructuring (`Session 10`), and agent-to-software capability replacement (`Session 12`).

## Rollback

Revert Session 4 changes on `v2` (prior Session 3 state at `e351a43`). No persistent SQLite schema exists yet.
