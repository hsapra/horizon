# ADR-002: Honest AST-Counted Kernel Enforcement Budget (2,600 Lines)

- **Status:** Accepted (Session 4, maintainer-approved)
- **Supersedes / amends:** `AGENTS.md` §4 initial ceiling (`2,000` -> `2,600`), cross-referenced from [ADR-001](./ADR-001-narrow-waist-operational-kernel.md)
- **Protected paths affected:** `AGENTS.md`, `scripts/check-kernel.ts`, `specs/INVARIANTS.md`, `README.md`, `docs/decisions/**`

---

## Context

`AGENTS.md` §4 established a hard kernel size budget of `2,000` nonblank production TypeScript lines as an **architectural forcing function** against workflow/cognitive creep, explicitly stating that the ceiling must never become an excuse to compress, obscure, or relocate enforcement code.

During the Session 4 maintainer review, we audited `scripts/check-kernel.ts` and replaced regex matching + manual file exclusions with full TypeScript AST verification (`ts.createSourceFile`) counting **100%** of nonblank lines in every file under `src/core/**` and `src/kernel/**` that contains any runtime executable logic (excluding only AST-verified zero-runtime type-only files).

Under this strict, zero-exclusion AST count — after incorporating Session 4's approved safety semantics (truthful budget overrun settlement, explicit zero-cost vs. `held_unknown` preservation, independent health provenance, targeted guardrail remediation, microsecond-exact UTC timestamp comparison, and direct-call validation guards) — the clean, uncompressed runtime total across all 6 counted files in `src/core/**` and `src/kernel/**` is `~2,100` nonblank lines. Furthermore, Sessions 10 (task leases) and 13 (promotion gate) will add legitimate protected kernel enforcement.

---

## Decision

1. **Raise the AST-counted kernel enforcement ceiling from `2,000` to `2,600` nonblank production TypeScript lines.**
2. **Preserve the exact counting scope and strict AST checks without relaxation:**
   - Every production `.ts` file under `src/core/**` and `src/kernel/**` (plus any future enforcement modules added under `src/runtime/**`) containing any runtime executable logic (`FunctionDeclaration`, `FunctionExpression`, `ArrowFunction`, `ClassDeclaration`, control flow, calls, or non-literal initializers) is counted at **100%** of its nonblank lines.
   - Zero manual file exclusions are permitted. Only AST-verified zero-runtime type-only files (`src/core/types.ts`, `src/kernel/types.ts`) are excluded per `AGENTS.md` §4.
   - All AST purity checks (blocking `Date.now()`, zero-arg `new Date()`, `Math.random()`, `performance.now()`, `crypto.randomUUID/getRandomValues`, `fetch()`, `setTimeout/setInterval`, `process.env`, `globalThis`) and dependency direction rules (`node:*`, `bench/`, `/cli/`, `/runtime/`, `/adapters/`, `sqlite`, `src/core -> src/kernel`) remain strictly enforced.
3. **Preserve architectural honesty:**
   - The ceiling remains a design forcing function, never an optimization objective.
   - Do not compress code, strip readability, or relocate enforcement or projection modules merely for accounting convenience. Pure query projections may move into dedicated modules in the future only when justified by clean architectural separation, not to evade the budget.
   - Any further change to the `2,600`-line ceiling requires a new maintainer-approved ADR in `docs/decisions/`.

---

## Rollback

Revert `KERNEL_LINE_CEILING` in `scripts/check-kernel.ts` and `AGENTS.md` §4 back to `2,000` (with an explicit architectural scope reduction approved by the maintainer).
