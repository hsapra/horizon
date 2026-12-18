# ADR-003: Persistent Asynchronous Crew Workstreams & Economic Organization Instrumentation

- **Status:** Accepted (Grand Challenge V2 Architecture Refinement)
- **Date:** 2026-12-18
- **Kernel Impact:** Zero (`src/core/**` and `src/kernel/**` unchanged; enforcement budget stays `2,181 / 2,600`)

## Context

An architectural audit of Horizon V2 following the first 30-day RevenueOps Grand Challenge (`v1`, commit `233986c`) revealed a gap between the durable primitives implemented in `src/runtime/organization.ts` and how the execution runtime actually used them:

1. **Synchronous one-shot fan-out:** `bench/grand-challenge/horizon-crew-runtime.ts` exposed `org_delegate` only as a single-turn, depth-1 `Promise.all` batch (`delegatedThisActivation`), preventing recursive delegation, independent asynchronous event-driven suspend/resume of Crewmates, mid-flight peer coordination, and mid-flight dissolution/restructuring.
2. **Disconnected evolution artifacts:** `ControlledEvolutionEngine` (`src/runtime/evolution.ts`) persisted promoted `RoutingPolicyConfig` pointers (`parallelThreshold`, `minBudgetRatio`, `maxConcurrentWorkers`), but the runtime only printed the active version string rather than enforcing `maxConcurrentWorkers` or budget thresholds on actual Crew workstream allocation.
3. **Uninstrumented organizational economics:** Organizational decisions lacked structured records capturing expected economic value, uncertainty, bottlenecks, marginal intelligence cost, and retrospectively measured effectiveness.

## Decision

Introduce a minimal, domain-agnostic **`CrewCoordinator`** (`src/runtime/crew-coordinator.ts`) strictly **outside the protected kernel**, layered directly over `OrganizationManager`, `ActivationStore`, `ScopedKnowledgeStore`, `ControlledEvolutionEngine`, and `CapabilityGateway`:

1. **Persistent asynchronous workstreams:** Crewmates are first-class durable records bound to `OrganizationManager` tasks, exclusive fenced leases (`I04`), kernel-attenuated grants (`I02`), and `ActivationStore` wake conditions.
2. **True concurrency & peer blackboard:** Ready workstreams execute concurrently up to the live evolved `ControlledEvolutionEngine` `maxConcurrentWorkers` limit while reading newly published sibling `FindingRecord`s mid-flight.
3. **Recursive delegation & controlled scope expansion:** Depth-1 Crewmates may delegate depth-2 subtasks (`depth <= maxDelegationDepth`) with further attenuated grants, or request capability expansion strictly bounded by the parent grant (`I02`) and owner policy.
4. **Independent suspend/resume & mid-flight dissolution:** Crewmates suspend independently on external event topics or timers, survive cold OS restarts, and can be dissolved mid-flight (`cancelTaskSubtree` -> immediate kernel `RevokeGrant`) while preserving verified findings (`I13`).
5. **Advisory economic instrumentation:** Every organizational choice (stay single-agent, spawn, recursive delegate, restructure, dissolve) records structured advisory inputs (opportunities, estimated value, uncertainty, bottlenecks, marginal intelligence cost, rationale) and supports retrospective effectiveness backfilling.

## Non-Goals

- No hardcoded business-specific Crewmate roles or mandatory delegation thresholds in `src/runtime/`.
- No new kernel lifecycle states or cognitive phases (preserving ADR-001).
- No separate "adaptive mode": adaptive organization is the normal execution path, and staying single-agent remains a valid, first-class decision whenever coordination cost exceeds marginal benefit.
