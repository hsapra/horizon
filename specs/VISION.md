# Horizon V2 Vision

> Understand first. Build the smallest working slice. Break it. Measure it. Improve it.

## Three Foundational Statements

1. Horizon can investigate an unfamiliar repository today because it has a capable model, safe tools, and a verified goal.
2. Horizon can become better tomorrow by reusing validated knowledge, creating software, and learning better ways to organize intelligence.
3. The runtime can never rely on model goodwill to enforce protected state or external action boundaries.

## The Problem We Are Solving

Conventional tool-using agents execute tasks while humans still discover work, define success, track open obligations, coordinate inquiries, verify outcomes, and decide what lessons carry forward. Horizon V2 is a **goal-native runtime** designed to manage an outcome under uncertainty within explicit authority, budget, and verification boundaries.

Four architectural responsibilities live inside one modular-monolith TypeScript process backed by SQLite:

- **Control and truth:** Goal contracts, principal identity, scoped grants, deterministic state transitions, resource reservations, and independently accepted evidence.
- **Execution:** Event-driven scheduler, bounded resumable activations, unified capability gateway, durable effect intents/receipts, and fail-closed isolation.
- **Working intelligence:** Revisable strategy, small dynamic organization (single-agent by default; director–worker only when evidence justifies it), scoped freshness-aware knowledge, and progressive determinization under one capability contract.
- **Evolution:** Separate, budget-bounded trace diagnosis, immutable candidate versions, independent held-out experiments, protected promotion gates, and atomic rollback.

## Smallest Problem Horizon Solves Today (First Wedge)

**RepoProbe v0 — safe local repository and CI failure investigation:**

> Investigate why a test suite is failing. Find the root cause, reproduce it, and propose the smallest fix with evidence. Do not modify the original repository or contact external services.

Horizon operates on a disposable repository copy using read/list/search tools and a bounded test runner under an approved contract and budget. It produces an evidence-backed investigation report, exact reproduction commands, cited source paths/receipts, explicit uncertainties, and an optional unapplied patch artifact.

## Invocation vs. Deliverable vs. Achieved Goal

These three states have distinct trust semantics and are never conflated:

- **Successful invocation:** One authorized capability or tool call executed through the gateway and produced a recorded receipt. It proves an operation ran; it does not prove the finding is valid or the goal succeeded.
- **Accepted deliverable:** A produced artifact, report, or patch that an independent evaluator (or authorized human reviewer) verified against the goal's acceptance contract. A worker submitting a report is a claim, not acceptance.
- **Achieved goal:** The approved goal contract's outcome criteria, measurement freshness rules, and guard constraints are satisfied according to independent accepted evidence. Executing agents cannot certify their own goal or mutate its acceptance contract.

## Initial Session 1 Decisions

- **Goal modes:** Horizon models `produce`, `achieve`, `maintain`, and `optimize`. Phase 1 implements `produce` and `achieve` first; `maintain` and `optimize` follow after Gate A.
- **Safe tools (Phase 1):** Disposable local repository copy, allowlisted read/list/search, and bounded test execution. No live external writes, no raw credentials exposed to models or scripts, and no unsafe scoped-host fallback for untrusted code.
- **Model & experiment budget:** One configured provider/model for the single-agent baseline (`B0`) and Horizon (`H1`), plus an inexpensive development model (replicated on a second model before claiming generalization). Provisional spending caps are `$5` per small iteration and `$25` per substantive comparative run, subject to maintainer approval before running. Fast CI uses deterministic scripted runs.
- **Explicit non-goals for Private Alpha:** No Workbench or desktop UI port before CLI gates pass, no general CRM/support/revenue automation, no universal ontology server, no multi-host scheduler, no broad connector catalog, and no autonomous rewrites of kernel, policy, or evaluator code.

## Four Defining Properties (Earned by Evidence)

1. **Adaptive organization:** Dynamically allocate and revise work based on evidence, defaulting to a single agent unless parallelism measurably beats equal-budget baselines.
2. **Compounding knowledge:** Retrieve scoped, freshness-checked, evidence-backed records when they measurably help later goals; invalidate stale assumptions.
3. **Progressive determinization:** Turn proven repeated procedures into independently tested, versioned capabilities sharing the same contract, with explicit abstention and agent fallback.
4. **Bounded recursive evolution:** Evaluate immutable revisions against held-out evidence behind a protected gate, including bounded improvements to the optimizer itself.
