# Horizon V2

Horizon V2 is a clean-slate rebuild of Horizon as a **goal-native runtime** for managing outcomes under uncertainty with deterministic authority boundaries, durable execution, independent verification, and evidence-gated improvement.

> Operating principle: **Understand first. Build the smallest working slice. Break it. Measure it. Improve it.**

## Relationship to Horizon V1

Horizon V1 is preserved unchanged in Git history:

- `main`: untouched V1 baseline (`0a8a82a`)
- `archive/v1` branch & `v1-final` tag: frozen V1 snapshot at `0a8a82a`
- `v2` branch: clean-slate rebuild with no inherited runtime code, manifests, or dependencies

V1 is reference material only. Any future salvage follows the porting policy in [AGENTS.md](AGENTS.md).

## Requirements

- Node.js `22.12.0` (see `.node-version`)
- npm `10.9.0`

## Quickstart

```bash
npm ci
npm run check
npm run horizon -- --help
```

## Scripts

- `npm run lint` — Biome static analysis and formatting check
- `npm run lint:fix` — Auto-fix safe Biome issues
- `npm run typecheck` — Strict TypeScript check (`tsc --noEmit`)
- `npm run test` — Vitest unit test suite
- `npm run test:invariants` — Run core transition, validation, kernel, and seeded invariant fuzz suites
- `npm run check:kernel` — Verify ≤ 2,600-line AST kernel enforcement budget (ADR-002) and pure-dependency boundaries
- `npm run check` — Full local gate (`lint` + `typecheck` + `check:kernel` + `test`)
- `npm run horizon -- [args]` — Run the Horizon V2 CLI
- `npm run bench -- --suite repo-probe --system baseline --seed <1|2|3> [--live]` — Run RepoProbe v0 benchmark (`scripted` by default; `--live` uses `ANTHROPIC_API_KEY` if set or local `claude` CLI)

## Current Layout (Session 6)

```text
horizon/
├── docs/decisions/
│   ├── ADR-001-narrow-waist-operational-kernel.md # Narrow-waist operational kernel decision & review rule
│   └── ADR-002-ast-kernel-enforcement-budget.md   # Honest AST-counted 2,600-line kernel budget decision
├── specs/
│   ├── VISION.md                      # Mission, first wedge, and core distinctions
│   ├── ONTOLOGY.md                    # Phase 1 runtime vocabulary and deferred scope
│   ├── EXECUTION.md                   # Goal & invocation state machines and trust boundary
│   └── INVARIANTS.md                  # Live I01-I15 contract mapped to U01-U20
├── src/
│   ├── core/                          # Pure IDs, safe integer amounts, types, transitions, validators
│   ├── kernel/                        # Pure deterministic transition(state, command) kernel & projections
│   ├── runtime/                       # Versioned capability registry, trusted gateway, SQLite operational store & migrations, dispatcher, crash recovery, synthetic ledger & RepoProbe capabilities
│   └── cli/                           # Minimal CLI and benchmark runner entry points
├── scripts/check-kernel.ts            # TypeScript AST kernel size ceiling & purity boundary gate
├── bench/
│   ├── environments/repo-probe/       # Disposable RepoProbe v0 seeds and allowlisted tools
│   ├── grader/                        # Protected hidden truth and independent grader
│   ├── systems/                       # Kernel-independent B0 baseline, gateway runner, and model clients
│   └── results/                       # Sanitized baseline run manifests
├── tests/                             # Unit, kernel, flexibility, state-aware fuzz, gateway failure matrix, grader, and baseline tests
├── AGENTS.md                          # V2 engineering constitution and protected-path rules
└── LICENSE                            # Apache 2.0
```

### Security & Durability Status (Session 6)

- **Durable SQLite operational store:** `src/runtime/sqlite-store.ts` persists authoritative operational tables, append-only `events` journal, accepted intents, semantic operation bindings, invocation traces, and monotonic counters atomically inside SQLite WAL `BEGIN IMMEDIATE` transactions (`node:sqlite`, zero native dependencies), with `VACUUM INTO` live backup/restore and `recoverOutstandingWork` verified across real `SIGKILL` process termination.
- **In-process trust context:** `TrustedExecutionContext` is an in-process TypeScript binding, **not** a cryptographic or OS authentication boundary.
- **Trusted fixtures only:** `repo_probe.run_tests` fails closed unless explicitly backed by a verified checked-in RepoProbe fixture matching its baseline hash; working-directory confinement and scrubbed env are **not** a security sandbox for untrusted arbitrary code.

## Key Documents

- [specs/VISION.md](specs/VISION.md) — Product mission, first wedge, and initial Session 1 decisions
- [AGENTS.md](AGENTS.md) — Coding agent rules, protected paths, kernel budget, and porting policy
