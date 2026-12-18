# Horizon V2 Invariants Contract

This document is the live acceptance contract for Horizon V2 invariants (`I01`–`I15`) and their mapping to the mandatory failure atlas (`U01`–`U20`). An invariant is marked `Enforced` only when code **and** automated tests exercise the real production path.

---

## Live Invariant Matrix

| ID | Guarantee | Status | Code Location | Automated Test(s) | Failure Atlas | Assumptions / Notes |
| --- | --- | --- | --- | --- | --- | --- |
| **I01** | No unauthorized protected command | Partial (Session 3 pure auth + boundary checks; full kernel in Session 4) | `src/core/transitions.ts`, `src/core/validators.ts` | `tests/core-transitions.test.ts`, `tests/core-validation.test.ts` | `U01`, `U06`, `U16` | Assumes host transport stamps `CallerContext` accurately. |
| **I02** | Child authority never exceeds delegated parent authority | Planned (Sessions 4, 10) | — | — | `U06`, `U17` | Grant attenuation enters with kernel grants and delegation. |
| **I03** | Authorized reservations + settled spend cannot exceed cap | Partial (Session 3 safe integer amounts; ledger in Session 4) | `src/core/amounts.ts`, `src/core/validators.ts` | `tests/core-validation.test.ts` | `U07`, `U08` | Subject to explicit provider upper-bound assumptions (`micro_usd`, `tokens`, `tool_calls`). |
| **I04** | Only one current exclusive task lease | Planned (Session 10) | — | — | `U04`, `U05` | Enters with task/lease state machine. |
| **I05** | No blind retry of ambiguous non-idempotent effect | Partial (Session 3 closed `unknown -> reconciled` matrix; gateway/crash tests in Sessions 5–6) | `src/core/transitions.ts` | `tests/core-transitions.test.ts` | `U07` | External provider reconciliation semantics required in Session 5. |
| **I06** | Executing agents cannot certify own goal or mutate measurement contract | Partial (Session 2 grader isolation + Session 3 eval gate; full kernel in Session 4) | `bench/grader/repo-probe-grader.ts`, `src/core/transitions.ts` | `tests/repo-probe-grader.test.ts`, `tests/core-transitions.test.ts` | `U02`, `U10` | Grader manifest lives outside disposable workspace; evaluator principal separated from worker. |
| **I07** | No unauthorized transition / version / schema mutation | Partial (Session 3 closed transition matrices; CAS version checks in Session 4) | `src/core/transitions.ts`, `src/core/validators.ts` | `tests/core-transitions.test.ts`, `tests/core-validation.test.ts` | `U01`, `U13` | Exhaustive `(from, to)` transition table verified. |
| **I08** | Accepted state changes and events are atomic | Planned (Sessions 4, 6) | — | — | `U19` | Requires SQLite transaction adapter in Session 6. |
| **I09** | No protected-state write by program/optimizer | Partial (Session 2 workspace boundary; OS sandbox in Sessions 5, 12) | `bench/environments/repo-probe/tools.ts`, `bench/grader/repo-probe-grader.ts` | `tests/repo-probe-env.test.ts`, `tests/repo-probe-grader.test.ts` | `U11`, `U18` | Certified OS isolation required before running untrusted generated scripts. |
| **I10** | Active attempt retains exact capability/context versions | Planned (Sessions 7, 13) | — | — | `U13` | Version-pinned activations start in Session 7. |
| **I11** | Scope cannot leak through retrieval, trace/export, capability, or meta-work | Partial (Session 2 env scrubbing & path confinement; scoped retrieval in Session 11) | `bench/environments/repo-probe/tools.ts`, `bench/systems/model-clients.ts` | `tests/repo-probe-env.test.ts`, `tests/baseline-b0.test.ts` | `U16` | Full principal-aware retrieval scoping arrives in Session 11. |
| **I12** | Cancellation prevents new authorized starts | Planned (Sessions 4, 5, 10) | — | — | `U17` | Enforced at kernel transition and gateway dispatch recheck. |
| **I13** | Reassignment preserves verified history | Planned (Session 10) | — | — | `U05`, `U09` | Enters with task ownership and worker pool. |
| **I14** | Only eligible independently evaluated changes become active | Planned (Sessions 12–14) | — | — | `U11`, `U14`, `U20` | Protected promotion gate enters in Session 13. |
| **I15** | System can recover outstanding work or explicitly escalate *(liveness)* | Planned (Sessions 6–9) | — | — | `U05`, `U07`, `U15`, `U19` | Liveness property under explicit host/provider availability assumptions. |

---

## Review Metadata

- **Owner:** Hritik Sapra (`@hsapra`)
- **Last updated:** Session 3 (initial ontology, execution semantics, and pure core domain)
- **Hard kernel budget:** Enforcement code across `src/kernel/` and pure enforcement helpers in `src/core/` counts toward the 2,000 nonblank production TypeScript line ceiling (automated CI counter arrives in Session 4).
