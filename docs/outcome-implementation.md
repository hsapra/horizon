# Outcome Ownership Implementation

This document tracks the 5-phase implementation of end-to-end outcome ownership in Horizon on top of reference commit `0a8a82aa80ffc28b444806d03bee3669850ff643`.

## Core Separation of Concerns

Every crew attempt, receipt, and KPI keeps three distinct questions separate:

1. **Execution** — Did the attempt run cleanly without errors, malformed responses, or blocked/waiting halts?
2. **Delivery** — Did the intended external change actually happen, confirmed by a host-attested receipt bound to the subject revision and independent verification?
3. **Objective** — Did the change move the approved primary metric toward target without breaching a guardrail?

## Five Phases & Frozen 12-Check Benchmark

| Phase | Target Checks | Implemented Deliverables |
| :--- | :--- | :--- |
| **1. Durable work & wake discipline** | `blocked`, `waiting`, `owner-roundtrip` | Preserves `blocked`/`waiting` statuses, reason, dependency, due time, owner, and revision across `llm-adapter`, `runner-helpers`, `crew-runner`, `crew-backlog`, `owner-continuity`, `daemon`, and `reconciler`. Prevents `read_only`/reviewer hijacking of persistent owners, honors persisted wait deadlines across restarts, ignores unrelated events, deduplicates wakes, and stops repeating exhausted studies without new evidence/hypothesis. |
| **2. Verifiable approval, execution & delivery** | `approval-restart`, `url-only-completion`, `unsupported-live-receipt`, `dry-run-delivery` | Persists immutable, HMAC-protected approval requests (`actor`, `scope`, `itemRevision`, `payloadDigest`, `idempotencyKey`) to `RuntimeStore` before offering approval; rechecks authority, scope, expiry, digest, and revision at execution; reconciles crash-after-write outcomes before retrying; fails closed on missing historical payloads (`409`); rejects bare URLs, unbacked `work.recordDelivery`, and dry-run deliveries; enforces revision-bound verification freshness. |
| **3. Software routing, 4-slot concurrency & owner continuity** | `program-handled`, `program-error`, `judgment-handoff` | Short-circuits events handled cleanly by `$0` `FleetProgram`s (0 LLM calls); fails explicit error JSON even on exit code 0; routes `needs_judgment` back to the owning agent with original item, evidence, program output, and precise decision; runs 4-slot concurrent dispatch for independent items with single-owner lease claims, abandoned-claim recovery, and optimistic revision checks. |
| **4. Observable KPI health & browser E2E** | `missed-target`, `target-met` | Explicit metric contract (`primaryMetricId`, `direction`, `targetValue`, `unit`, `baselineValue`, `sourceRevision`, `population`, `window`, `minCoverage`, `maxAgeMs`, numeric `guardrails`), strict `unknown`/`stale`/`missed`/`breached`/`on_track`/`exceeding` evaluation, server-acknowledged launch approval (`POST /api/crews` rejects invalid/unapproved launches; UI never shows running on launch failure or success on lost payload), and real Chromium browser-to-server E2E proof (`npm run test:e2e:browser`). |
| **5. Paired replay gate & safe rollout** | Extended Phase 5 suite | Freezes starting workspace snapshot, inputs, dependencies, causal fork history (`forkEventSeq` + no future-session leakage), shared tool responses, model, budget, and policy pins across Control vs Candidate; rejects no-op candidates, guardrail regressions, stale base/companion/policy hashes, elevated write permissions, missing historical snapshots, and failed Control arms; enforces Code-Mode fail-closed write pins & `versionHash`; restricts `meta_proposal` approval to `admin`/`builder`; journals transactional activations/rollbacks with startup reconciliation preserving outbox writes; keeps offline replay estimates strictly distinct from realized `crew.monthlySavingsUsd`; retired legacy `replay-benchmark.ts`. |

## Verification Commands

```sh
make check
npm run audit:reachability
npm run bench:outcomes -- --compare .horizon/benchmarks/before.json \
  --out .horizon/benchmarks/candidate-05.json
npm run test:e2e:browser
git diff --check
```
