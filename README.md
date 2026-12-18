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
- `npm run check` — Full local gate (`lint` + `typecheck` + `test`)
- `npm run horizon -- [args]` — Run the Horizon V2 CLI
- `npm run bench -- --suite repo-probe --system baseline --seed <1|2|3> [--live]` — Run RepoProbe v0 benchmark (`scripted` by default; `--live` uses `ANTHROPIC_API_KEY` if set or local `claude` CLI)

## Current Layout (Session 3)

```text
horizon/
├── specs/
│   ├── VISION.md                      # Mission, first wedge, and core distinctions
│   ├── ONTOLOGY.md                    # Phase 1 runtime vocabulary and deferred scope
│   ├── EXECUTION.md                   # Goal & invocation state machines and traces
│   └── INVARIANTS.md                  # Live I01-I15 contract mapped to U01-U20
├── src/
│   ├── core/                          # Pure IDs, safe integer amounts, types, transitions, validators
│   └── cli/                           # Minimal CLI and benchmark runner entry points
├── bench/
│   ├── environments/repo-probe/       # Disposable RepoProbe v0 seeds and allowlisted tools
│   ├── grader/                        # Protected hidden truth and independent grader
│   ├── systems/                       # Kernel-independent B0 baseline and model clients
│   └── results/                       # Sanitized baseline run manifests
├── tests/                             # Unit, core matrix, boundary, grader, and baseline tests
├── AGENTS.md                          # V2 engineering constitution and protected-path rules
└── LICENSE                            # Apache 2.0
```

Additional directories (`src/core/`, `src/kernel/`, `src/runtime/`, `bench/`, `docs/decisions/`) are introduced only in the sessions that add working code for them.

## Key Documents

- [specs/VISION.md](specs/VISION.md) — Product mission, first wedge, and initial Session 1 decisions
- [AGENTS.md](AGENTS.md) — Coding agent rules, protected paths, kernel budget, and porting policy
