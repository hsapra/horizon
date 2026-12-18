# AGENTS.md — Horizon V2 Engineering Constitution

This repository branch (`v2`) is a clean-slate rebuild of **Horizon** as a goal-native runtime. Every coding agent and human contributor MUST follow this constitution.

---

## 1. Architecture & Boundaries

Horizon V2 runs as a single-package TypeScript modular monolith backed by SQLite, separating four responsibilities cleanly:

1. **Control and truth (protected kernel):** Goal contracts, caller identity, scoped grants, deterministic state transitions, resource reservations, and independently accepted evidence. Zero model calls, network I/O, or database I/O inside pure transition logic. **Kernel review rule (ADR-001):** The kernel represents authority, obligations, resources, evidence, and operational reality — never the cognitive process (`researching`, `planning`, `learning`, `optimizing`, `reorganizing`) through which intelligence discovers how to achieve a goal.
2. **Execution:** Event-driven scheduler, bounded resumable activations, unified capability gateway, durable intents/receipts (`UNKNOWN` preserved until reconciled), and fail-closed OS isolation.
3. **Working intelligence:** Revisable strategy, small dynamic organization (single-agent default), scoped freshness-aware knowledge, and progressive determinization under one capability contract.
4. **Evolution:** Trace-driven immutable candidates, independent held-out experiments, protected promotion gate, and atomic version-pointer rollback.

Do not create empty directories, inert stub CLI commands, or speculative package workspaces ahead of working code.

---

## 2. Rules for Coding Agents

- **Design before writing:** State the problem, smallest change, affected invariants, tests, and alternatives. Wait for maintainer approval before making any architectural change.
- **One scoped change at a time:** No broad multi-session implementations, speculative layers, surprise dependencies, or silent architectural decisions.
- **Never weaken verification:** Never weaken tests or alter expected outputs merely to get green. Never modify protected graders or holdout fixtures to help a candidate pass.
- **One authoritative command/effect path:** All protected transitions and side effects flow through the real kernel and gateway. Prompts are never a substitute for permissions or state transitions.
- **Strict boundaries & determinism:** Validate external inputs at trust boundaries and return typed errors. Never derive canonical state from display strings or Markdown. Avoid hidden globals, wall-clock reads, or unseeded randomness in pure logic; inject clocks and seeded sources.
- **Honest limitations:** Explicitly state what is not guaranteed (e.g., external provider idempotency, model correctness, environment-blocked tests).
- **Evidence-backed reporting:** Report exact commands run, observed output, failure cases tested, diff summary, and a concise code walkthrough. Never fabricate test runs.
- **Human ownership:** Agent generation and review assist the maintainer; the maintainer owns semantics, architecture, and acceptance. No autonomous multi-session implementation.

---

## 3. Architectural Changes & Protected Paths

An **architectural change** is anything that alters semantics or authority, including:

- `specs/**`, `src/core/**`, `src/kernel/**`, and protected execution interfaces under `src/runtime/**`
- DB migrations, schema definitions, and public command/API/capability contracts
- Sandbox/egress controls, identity/grant rules, evaluator/promoter policies, and holdout graders (`bench/grader/**`)
- Dependency direction, major dependencies, architecture CI, and invariant tests

### Protected Paths (Conservative Proxy)

- `AGENTS.md`
- `specs/**`
- `src/core/**`
- `src/kernel/**`
- `src/runtime/**`
- `bench/grader/**`
- `docs/decisions/**`
- `.github/**`
- `package.json`, `package-lock.json`, `tsconfig.json`, `biome.json`, `vitest.config.ts`

Path matching is a conservative proxy: architectural changes outside these paths still require review. Any protected change requires maintainer sign-off, matching spec/ADR updates, and invariant/contract tests. No agent-controlled CI bypass or override is permitted.

---

## 4. Hard Kernel Size Budget

The protected kernel has a hard ceiling of **2,600 nonblank production TypeScript lines** (updated from `2,000` via maintainer-approved [ADR-002](docs/decisions/ADR-002-ast-kernel-enforcement-budget.md) to reflect strict, zero-exclusion TypeScript AST counting across all runtime files in `src/core/**` and `src/kernel/**`), covering authority checks, transition/invariant rules, mutation entry points, and any enforcement logic wherever located (do not move enforcement logic out of `src/kernel/` to evade the ceiling).

- Excluded: tests, generated schema types, adapters containing no enforcement decisions, and AST-verified zero-runtime type-only files (`src/core/types.ts`, `src/kernel/types.ts`).
- Changing the ceiling requires an explicit maintainer-approved ADR in `docs/decisions/`.
- Treat the ceiling as a design forcing function, never an optimization objective or an excuse to compress, obscure, or relocate code for accounting convenience.

---

## 5. V1 Porting Policy

V1 (`archive/v1`, tag `v1-final` at `0a8a82a`) is reference code only, never an architectural dependency.

- For any salvaged function or adapter, record: original path and commit SHA, why a working V2 slice needs it, contract/authority impact, compatibility test, and known weaknesses.
- Copy only the smallest useful unit with relevant tests and attribution.
- Never port the V1 crew aggregate, crew daemon, duplicated dispatch path, JSON backlog, or Workbench-state canonical model as V2 internals.

---

## 6. PR Size, Verification & Definition of Done

- **Target diff size:** One behavior change per PR, generally under 300 changed production lines (excluding lockfiles, tests, and fixtures). Split competing abstractions and incidental refactors.
- **Required local gate:** Run `npm run check` (`lint` + `typecheck` + `test`) before finishing any change.
- **Definition of done:**
  - Scope and hypothesis are explicit.
  - Design and code are small and understandable; no unexplained helpers or dependencies.
  - Both accepted and rejected paths are tested.
  - Actual commands and results are reported honestly (including any skips or environment limits).
  - Semantic or behavioral changes are reflected in `specs/` and `docs/decisions/ADR-XXX.md` when applicable.
  - Recovery/rollback path and real-effect limitations are explicit.
  - No secrets, protected holdouts, local DBs, or user state committed.
  - Maintainer review and sign-off recorded.
