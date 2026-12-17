# Outcome Ownership Implementation Plan

This document tracks the 5-phase implementation of end-to-end outcome ownership in Horizon on top of reference commit `0a8a82aa80ffc28b444806d03bee3669850ff643`.

## Core Separation of Concerns

Every crew attempt, receipt, and KPI keeps three distinct questions separate:

1. **Execution** — Did the attempt run cleanly without errors, malformed responses, or blocked/waiting halts?
2. **Delivery** — Did the intended external change actually happen, confirmed by a host-attested receipt bound to the subject revision and independent verification?
3. **Objective** — Did the change move the approved primary metric toward target without breaching a guardrail?

## Five Phases & Frozen 12-Check Benchmark

| Phase | Target Checks | Core Engineering Deliverables |
| :--- | :--- | :--- |
| **1. Durable work & wake discipline** | `blocked`, `waiting`, `owner-roundtrip` | Preserve `blocked`/`waiting` statuses, reason, dependency, due time, owner, and revision across `llm-adapter`, `runner-helpers`, `crew-runner`, `crew-backlog`, `owner-continuity`, `daemon`, and `reconciler`. Prevent `read_only`/reviewer hijacking of persistent owners, honor persisted wait deadlines across restarts, ignore unrelated events, and stop repeating exhausted studies without new evidence/hypothesis. |
| **2. Verifiable approval, execution & delivery** | `approval-restart`, `url-only-completion`, `unsupported-live-receipt`, `dry-run-delivery` | Persist immutable approval requests (`actor`, `scope`, `itemRevision`, `payloadDigest`, `idempotencyKey`) to disk before offering approval; recheck authority & digest at execution; reconcile crash-after-write outcomes before retrying; reject bare URLs, unbacked self-reported `work.recordDelivery`, and dry-run deliveries; enforce revision-bound verification freshness. |
| **3. Software routing, 4-slot concurrency & owner continuity** | `program-handled`, `program-error`, `judgment-handoff` | Short-circuit events handled cleanly by `$0` `FleetProgram`s (0 LLM calls); treat explicit error JSON on exit 0 as error; route `needs_judgment` back to the owning agent with full structured payload, item, and evidence; wire 4-slot concurrent dispatch for independent items with single-owner claiming and optimistic revision checks. |
| **4. Observable KPI health & browser E2E** | `missed-target`, `target-met` | Explicit metric contract (`primaryMetricId`, `direction`, `targetValue`, `unit`, `baselineValue`, `sourceRevision`, `population`, `window`, `minCoverage`, `freshness`, numeric `guardrails`), strict unknown/stale/partial/missed/breached evaluation, server-acknowledged launch approval (no phantom running crews on failure), and real browser-to-server E2E proof. |
| **5. Paired replay gate & safe rollout** | Extended Phase 5 suite | Freeze starting workspace, inputs, dependencies, tool mocks, model, budget, and policy pins across Control vs Candidate; reject no-op, guardrail regressions, stale hashes, elevated permissions, missing historical snapshots, and failed Control arms; recheck hashes/permissions at activation; atomic rollback & restart reconciliation; keep replay evidence strictly separate from realized business impact. |

## Verification Commands

```sh
make check
npm run audit:reachability
npm run bench:outcomes -- --compare .horizon/benchmarks/before.json \
  --out .horizon/benchmarks/candidate-01.json
git diff --check
```
