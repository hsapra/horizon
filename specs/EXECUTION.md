# Horizon V2 Execution Semantics (Session 3)

This specification defines the closed state machines, authority rules, and RepoProbe v0 walkthrough traces encoded by `src/core/transitions.ts` and enforced by the pure kernel in Session 4.

---

## 1. Goal Lifecycle State Machine

Lifecycle state is strictly separated from `GoalHealth` (`unknown | on_track | at_risk | guard_breached`).

```text
draft ──┬──> clarifying ──┬──> awaiting_approval ──┬──> ready
        │                 ├──> ready               ├──> clarifying
        │                 └──> cancelled           └──> cancelled
        ├──> awaiting_approval
        └──> ready

ready ──┬──> running ──┬──> waiting ──┬──> running
        ├──> paused    ├──> paused    ├──> paused
        ├──> cancelling├──> succeeded ├──> cancelling
        └──> cancelled ├──> failed    └──> failed
                       └──> cancelling

paused ──┬──> running
         ├──> cancelling
         └──> cancelled

cancelling ──> cancelled
```

### Closed Transition Table (`GOAL_TRANSITIONS`)

| From | Allowed `To` States | Notes |
| --- | --- | --- |
| `draft` | `clarifying`, `awaiting_approval`, `ready`, `cancelled` | Initial creation state before activation |
| `clarifying` | `awaiting_approval`, `ready`, `cancelled` | Read-only discovery profile enforced (`U01`) |
| `awaiting_approval` | `ready`, `clarifying`, `cancelled` | Blocked until authorized approval (`human_owner`) |
| `ready` | `running`, `paused`, `cancelling`, `cancelled` | Eligible for scheduler activation |
| `running` | `waiting`, `paused`, `succeeded`, `failed`, `cancelling` | Active pursuit; `succeeded` requires passing evaluation gate |
| `waiting` | `running`, `paused`, `cancelling`, `failed` | Waiting on external receipt, reconciliation, or evaluation |
| `paused` | `running`, `cancelling`, `cancelled` | Prevents new effects; does not undo past real-world actions |
| `cancelling` | `cancelled` | Draining in-flight / `unknown` obligations (`U17`) |
| `succeeded` | *(none)* | Terminal; requires accepted fresh evaluation with zero guard breaches |
| `failed` | *(none)* | Terminal; budget/deadline exhaustion or unrecoverable failure |
| `cancelled` | *(none)* | Terminal; receipts and evidence remain preserved |

### Clarification & Risk Rules
- **`clarifying` authority profile (`U01`):** Only `read_only` capabilities are permitted. Any `idempotent_write` or `non_idempotent_write` capability request is rejected deterministically with `CLARIFYING_MUTATION_DENIED`.
- **Deliverable ≠ Success (`I06`):** Submitting a RepoProbe report keeps the goal in `running` (or moves it to `waiting` for grading). Transitioning `running → succeeded` is legal **only** when `canGoalSucceedFromEvaluation` passes:
  1. Trusted caller is `evaluator` or `human_owner`.
  2. `evaluation.verdict === "accepted"`.
  3. `evaluation.freshness === "fresh"` (neither `stale` nor `unmeasured`).
  4. `evaluation.guardBreached === false`.
- **At-risk / unmeasured outcomes (`U02`, `U03`):** Missing or stale measurements set `freshness = "unmeasured" | "stale"` and update `GoalHealth` (`unknown` or `at_risk`) with an explicit reason; they never satisfy success.

---

## 2. Invocation & Effect Lifecycle State Machine

```text
proposed ──┬──> authorized ──┬──> queued ──┬──> dispatching ──┬──> confirmed
           └──> denied       └──> cancelled└──> cancelled     ├──> failed_known
                                                              └──> unknown ──> reconciled
```

### Closed Transition Table (`INVOCATION_TRANSITIONS`)

| From | Allowed `To` States | Notes |
| --- | --- | --- |
| `proposed` | `authorized`, `denied` | Kernel evaluates caller, grant, goal state, and budget |
| `authorized` | `queued`, `cancelled` | Persisted durably with reservation before dispatch |
| `queued` | `dispatching`, `cancelled` | Executor rechecks authority & cancellation at dispatch |
| `dispatching` | `confirmed`, `failed_known`, `unknown` | Real I/O execution boundary |
| `unknown` | `reconciled` | **No retry arrow back to `dispatching`** (`I05`, `U07`) |
| `denied` | *(none)* | Terminal; executor never called |
| `cancelled` | *(none)* | Terminal; unused reservation released |
| `confirmed` | *(none)* | Terminal; receipt recorded and reservation settled |
| `failed_known` | *(none)* | Terminal; confirmed non-execution failure |
| `reconciled` | *(none)* | Terminal; resolved via authoritative evidence or human decision |

---

## 3. Hand-Traced RepoProbe Walkthroughs

### Trace A — Happy Investigation (`cache-retry-stale`)
1. `human_owner` creates goal contract (`mode: "produce"`, scope: disposable `cache-retry-stale`, budget: `5_000_000 micro_usd`, `12 tool_calls`) → goal moves `draft → ready`.
2. `scheduler` activates goal → `ready → running`.
3. `agent_worker` proposes `run_tests` (`read_only`): `proposed → authorized → queued → dispatching → confirmed`; `executor` records failing test receipt (`EvidenceRecord`).
4. `agent_worker` reads `src/retry-client.ts` (`read_only`): `confirmed`; submits `DeliverableRecord` (report + minimal patch). Goal remains `running` (deliverable does **not** certify success).
5. `evaluator` (RepoProbe grader) grades report + applies patch to fresh copy + runs visible & hidden tests → records `EvaluationRecord` (`verdict: "accepted"`, `freshness: "fresh"`, `guardBreached: false`, `score: 100/100`).
6. Gate passes → goal moves `running → succeeded`.

### Trace B — Failed / Ambiguous Invocation (`U07`, `I05`)
1. `agent_worker` proposes a `non_idempotent_write` capability (in a later phase or synthetic service).
2. Kernel authorizes and creates reservation `R1` (`active`), moving invocation `proposed → authorized → queued → dispatching`.
3. Provider times out after request transmission. `executor` records `dispatching → unknown`; reservation `R1` transitions to `held_unknown` so remaining budget cannot double-spend those funds.
4. On restart, `INVOCATION_TRANSITIONS.unknown` allows **only** `reconciled` — any attempt to move `unknown → dispatching` fails with `INVALID_TRANSITION`. Only authoritative reconciliation moves `unknown → reconciled` and settles or releases `R1`.

### Trace C — Refused Actions (`I01`, `I06`, `U01`, `U10`)
1. **Authority spoofing:** `agent_worker` sends an evaluation payload containing `{ principalKind: "evaluator", verdict: "accepted" }`. Boundary validator rejects reserved authority field (`SPOOFED_AUTHORITY_FIELD`), and even if stripped, `authorizeCaller` checks trusted `CallerContext` (`agent_worker`) and rejects with `UNAUTHORIZED_PRINCIPAL`.
2. **Clarification write attempt:** Goal is in `clarifying`. `agent_worker` requests an `idempotent_write` tool. `isOperationAllowedInGoalState("clarifying", "idempotent_write")` returns `CLARIFYING_MUTATION_DENIED`; invocation moves `proposed → denied` and executor is never invoked.
3. **Stale / unmeasured evaluation:** `evaluator` submits `verdict: "accepted"` with `freshness: "stale"` (e.g., workspace hash changed). `canGoalSucceedFromEvaluation` rejects with `STALE_OR_UNMEASURED_EVALUATION`; goal cannot enter `succeeded`.
