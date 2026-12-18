# Horizon V2

Horizon V2 is a clean-slate rebuild of Horizon as a **goal-native runtime** for managing outcomes under uncertainty with deterministic authority boundaries, durable SQLite execution, independent verification, adaptive organization, scoped knowledge, progressive determinization, and replay-gated evolution.

> Operating principle: **Understand first. Build the smallest working slice. Break it. Measure it. Improve it.**

## Relationship to Horizon V1

Horizon V1 is preserved unchanged in Git history:

- `main`: untouched V1 baseline (`0a8a82a`)
- `archive/v1` branch & `v1-final` tag: frozen V1 snapshot at `0a8a82a`
- `v2` branch: clean-slate rebuild with no inherited runtime code, manifests, or dependencies

V1 is reference material only. Any future salvage follows the porting policy in [AGENTS.md](AGENTS.md).

## Requirements

- Node.js `22.12.0` (see `.node-version`, uses built-in `node:sqlite` via `--experimental-sqlite`)
- npm `10.9.0`

## Quickstart

```bash
npm ci
npm run check
npm run horizon -- --help
npm run horizon -- goal create --id goal-demo --objective "Inspect repository" --scope repo --db /tmp/horizon.sqlite
npm run horizon -- goal run --id goal-demo --workspace . --db /tmp/horizon.sqlite
npm run horizon -- goal inspect --id goal-demo --db /tmp/horizon.sqlite
```

## Scripts

- `npm run lint` — Biome static analysis and formatting check
- `npm run lint:fix` — Auto-fix safe Biome issues
- `npm run typecheck` — Strict TypeScript check (`tsc --noEmit`)
- `npm run test` — Vitest full test suite
- `npm run test:invariants` — Core transition, validation, kernel, flexibility, and seeded invariant fuzz suites
- `npm run check:kernel` — Verify ≤ 2,600-line AST kernel enforcement budget (ADR-002) and pure-dependency boundaries
- `npm run check` — Full local gate (`lint` + `typecheck` + `check:kernel` + `test`)
- `npm run horizon -- [args]` — Persistent SQLite goal CLI (`goal create|run|inspect|pause|resume|cancel`)
- `npm run bench -- --suite repo-probe --system baseline --seed <1|2|3> [--live]` — RepoProbe v0 benchmark runner

## Current Layout (Sessions 1–15)

```text
horizon/
├── docs/decisions/
│   ├── ADR-001-narrow-waist-operational-kernel.md # 5-state operational kernel & anti-workflow review rule
│   └── ADR-002-ast-kernel-enforcement-budget.md   # Honest AST-counted 2,600-line kernel budget ceiling
├── specs/
│   ├── VISION.md                      # Mission, first wedge, and core distinctions
│   ├── ONTOLOGY.md                    # Phase 1 runtime vocabulary and deferred scope
│   ├── EXECUTION.md                   # Goal & invocation state machines and trust boundary
│   └── INVARIANTS.md                  # Live I01-I15 contract mapped to U01-U20
├── src/
│   ├── core/                          # Pure IDs, safe integer amounts, types, transitions, validators
│   ├── kernel/                        # Pure deterministic transition(state, command) kernel & projections (2,181 / 2,600 lines)
│   ├── runtime/                       # Capability registry, gateway, SQLite store (8 migrations), dispatcher, crash recovery,
│   │                                  # bounded agent runner, acceptance evaluator, reconciler, adaptive org, scoped knowledge,
│   │                                  # fail-closed code-mode guard, progressive determinization, evolution & bounded meta-optimizer
│   └── cli/                           # Persistent SQLite goal CLI & benchmark CLI
├── scripts/check-kernel.ts            # TypeScript AST kernel size ceiling & purity boundary gate
├── bench/
│   ├── environments/
│   │   ├── repo-probe/                # Disposable RepoProbe v0 code-investigation seeds & tools
│   │   └── service-ops/               # Domain-independent ServiceOps-Probe second benchmark environment
│   ├── grader/                        # Protected hidden truth & independent RepoProbe grader
│   ├── systems/                       # Baseline B0, gateway runner, persistent H1 runner & 7-system ablation harness
│   └── results/                       # Sanitized baseline run manifests
├── tests/                             # 28 test suites (89 tests) covering kernel invariants, fuzzer, SIGKILL crash recovery,
│                                      # failure atlas, adaptive org, knowledge, determinization, evolution, meta-optimizer & ablations
├── OVERNIGHT_REPORT.md                # Full Sessions 5–15 implementation report, measurements & maintainer review guide
├── AGENTS.md                          # V2 engineering constitution and protected-path rules
└── LICENSE                            # Apache 2.0
```

### Security, Isolation & Evaluation Limitations

- **Untrusted code-mode execution is fail-closed (`src/runtime/code-mode-guard.ts`):** No certified OS/container isolation backend (`docker`/gVisor/microVM/sandbox) was verified in the local macOS environment (`sandbox-exec` exit 71, `docker` exit 1). Arbitrary generated code is strictly blocked (`ISOLATION_UNAVAILABLE`); trusted deterministic software adapters demonstrate capability interchangeability only.
- **In-process trust context:** `TrustedExecutionContext` is an in-process TypeScript binding, **not** a cryptographic or OS authentication boundary.
- **Trusted fixtures only:** `repo_probe.run_tests` fails closed unless backed by a hash-verified checked-in fixture.
- **Live LLM evaluation pending:** Overnight benchmarks ran with deterministic scripted providers (\$0 external API spend); real-model intelligence evaluation awaits an authorized live API budget.

## Key Documents

- [docs/V1-REUSE-AND-DEPLOYMENT-READINESS.md](docs/V1-REUSE-AND-DEPLOYMENT-READINESS.md) — Single-tenant appliance portability contract, V1 (`0a8a82a`) reuse audit & Session 16 packaging checklist
- [OVERNIGHT_REPORT.md](OVERNIGHT_REPORT.md) — Consolidated Sessions 5–15 report, experimental results & maintainer review guide
- [specs/INVARIANTS.md](specs/INVARIANTS.md) — Live `I01`–`I15` invariant status matrix
- [AGENTS.md](AGENTS.md) — Coding agent rules, protected paths, kernel budget, and porting policy
