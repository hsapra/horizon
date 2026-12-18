# Horizon convergence validation

18 December 2026 · Local branch `v2-convergence` · Tested implementation
`1058932f1b8e7c3b0d6ff1c5918af32fa6a5e06a` on
`4ba91a6630284e6947caa87c35c419c44edbf4c8`. This record follows the code commit.

**What works.** The same scheduler runs measured goals from Workbench,
the CLI and simulations. An owner can correct and approve a baseline, see
progress and inspect work after restart. A worker can divide an investigation,
depend on another answer and synthesize results. **Open question.** We have
no evidence yet that dynamic organization consistently improves outcomes.
The measured path can recommend changes. Only a simulated operator applied them.

## Scope and accounting

| Milestone | Evidence and limits |
| --- | --- |
| 0 · Baseline | Main passed 339 tests in 63 files. Published donor `748a07fdd5425d5cbc90c9e8042ad0d26726bcdf` passed its own 97 tests. Ten extra probes failed on spend, missing or stale guards, source, value, time, revision, cancellation, live recovery and duplicate dispatch. Neither `599dcd7` nor `e34d51b` was recoverable from available local or remote references. The reported 114-test state remains unverified. |
| 1–3 · Product | Retained main’s server, onboarding, vault, connectors, subscription harness, desktop and Workbench. Adapted the donor lifecycle, reservation, fencing and independent measurement rules. Removed the CLI demo and provider shim, disconnected fleet scheduler and reconciler, duplicate outbox implementation, unused planning cards, replay benchmark controller, bootstrap and fabricated replay evidence. General crews still use their existing daemon. No automatic data migration. |
| 4 · Organization | Real SQLite task graph with read-only scope, three concurrent calls, five tasks per reading and two delegation levels. Owner cancellation fences the whole tree. Workers cannot request arbitrary capabilities or cancel subtrees. No durable cross-goal identities. |
| 5 · Simulation | One reproducible consequence-based world below. The original two challenge worlds and general event delivery have yet to be migrated. |
| 6–10 · Open | Prior assignments and findings are local advice. Verified shared knowledge, program promotion, replay-selected strategies, recursive improvement and release validation remain unproven on this path. |

Production TypeScript went from **72,578 to 72,359 lines** across `apps/*/src`
and `packages/*/src`, excluding tests and declarations. The diff removes 2,922
and adds 2,703 production lines. Tests grew by 1,668 lines net. The protected
files contain 1,191 nonblank lines. No new external dependency. Main had no
measured SQLite store. A newly initialized database has five tables, 39 columns
and five foreign keys, counting each composite constraint once. Counts exclude
legacy files. See [state owners](../ARCHITECTURE.md), [cutover](../adr/0008-measured-goals.md)
and [rules with tests](../../INVARIANTS.md).

## Reproduce

Use the tested code above in a clean directory. Normal checks require no
model login. The last command is optional and uses a real, signed-in,
unmanaged Claude Pro or Max subscription. It can consume up to $5 equivalent
per model-backed arm with a $1 reservation per call. A provider overrun
is charged in full. These figures measure reported API-equivalent usage.

```sh
npm ci --no-audit --no-fund
make check
# Opt in only after authorizing subscription usage
HORIZON_LIVE_SUPPORT=1 node_modules/.bin/vitest run apps/server/src/goal-simulation.test.ts
```

- Clean macOS ARM64, Node 26.3.1, npm 11.16.0. Install took 3.20 s.
  Lint, types, **427 tests in 69 files** and production build passed in
  39.33 s. No skips. npm warned about six packages with install scripts.
  Vite’s existing large-chunk warning remains. CI targets main. CODEOWNERS
  requests review, while approval enforcement depends on repository settings.
- The 180-day scripted test uses normal due checks. Six incident windows
  each produce two child workers and a synthesis. Two restarts, a duplicate
  window and missing evidence leave 179 distinct readings and 198 metered
  fixture turns. Separate SIGKILL tests interrupt dispatch, settlement and
  committed delegation. A controlled five-task tree releases a dependent
  while an independent sibling is still executing.
- Independent review found lost corrections, approval after access revocation,
  shutdown losing a continuation, and two workers competing for the final
  slots. Regression tests cover all four. An incomplete response now stays
  charged and blocked until new evidence. Old readings are checked against
  their source receipts before display or reuse.
- Desktop host IPC passed with configured and generated credentials. Chromium
  desktop and mobile checks covered corrections, evidence, chart navigation
  and general crew setup. [Docker backup and restore](../DEPLOYMENT.md) passed
  locally on Linux ARM64, Node 22.24, 1 CPU and 512 MiB. Two blocked drafts
  retained identity and zero spend. No live container inference, cloud host,
  air-gapped model, or recovery of a production customer backup was tested.

## Recorded product trajectory

During integration, Chromium 147 opened the built Workbench against the real
server with two paused, fixture-owned crews and Claude CLI Max. Four each of
eight service sessions recorded 8 and 4 turns, with durations of 6 and 4 minutes.
The objective requested fewer turns without increasing median duration.

1. Events 1–8 created the draft, pinned the source and recorded host and
   Sonnet receipts. Sonnet proposed an eight-session window, at most five
   mean turns and five median minutes, checked daily. Host baseline 6 and 5.
2. Events 9–14 bound the approval, repeated the read and produced a finding.
   Restart restored the same at-risk goal. A model claim that slowing one
   six-minute case would change this median was wrong. Host arithmetic held.
3. Events 15–21 read eight new sessions, four each at 3 and 1 turns, lasting
   5 and 4 minutes. The measured point moved to **2 turns and 4.5 minutes**.
   Events 22–24 rechecked identical data without a new point or inference.
   UI, CLI and all four source receipts matched the independent calculation.
   Three turns recorded $0.009275, $0.011416 and $0.015650, with $0 held.
   We changed the observations, so this proves measurement and persistence only.

## Outcome experiments

[The support trial](../../apps/server/src/goal-simulation.test.ts) fixes weekly
demand and staffing constraints. A simulated operator reads the lead’s final
recommendation and can move one of six helpers. Invalid instructions cannot
change staffing. The grader computes the next week’s mean and guard from
capacity and demand independently. The runtime never sees future demand.
The scripted 12-week test averaged 13.90625 minutes, meeting the 14-minute
target in eight weeks. It measures a programmed rule.

Six-week Sonnet trial on the clean `3bda94f` build, 24.12 s, no unresolved usage.
Both model-backed runs had eight turns and zero child tasks.

| Configuration | Mean minutes | Weeks meeting target and guard | Breach weeks | Equivalent usage |
| --- | ---: | ---: | ---: | ---: |
| No action | 15.0000 | 0/6 | 0 | $0 |
| One investigator | 13.8125 | 4/6 | 0 | $0.080584 |
| Delegation available | 15.0625 | 3/6 | 1 | $0.083545 |

After week four, the last arm sent `A` then corrected itself to `B` in prose.
The operator accepted only the first-line command. Moving to A would violate
minimum staffing, so no one moved. B reached 36 minutes the following week.
The evaluator recorded the breach. Two earlier runs tied at 13.8125 with zero
breaches ($0.184598 and $0.167368 per pair). A passing test verifies accounting
and scoring. The model can still make a bad decision. No actual worker was
moved. No comparison here isolates the effect of delegation.

### Additional probes during development

These are local exploratory measurements, separate from the repeatable
support trial. Amounts are per experiment and exclude shared setup when reused.

- Real repository metadata, earlier CLI build. 50 completed runs, zero
  failures, 11 cancellations. A proposal took 11.34 s and $0.001847. A
  restart and an unchanged read incurred no new inference. A different
  proposal prioritized the wrong measure, which owner revision corrected.
- Frozen 24-case help desk windows. Sonnet scored 10/10 in each arm.
  Haiku scored 5/10 in each, including an incomplete result. Total $0.141883.
  This exposed the bug accepting a truncated explanation.
- Rollout pilot, 48 service sessions per window, seed 89721. Queue counts
  changed from 18/14/10/6 to 6/10/14/18. Each queue's mean rose by one
  turn from 10/8/4/2. Overall turns fell 7.167 → 5.833. At the original mix
  they rose to 8.167 and recorded sample spend rose $0.688 → $0.818.
  A model could correctly veto expansion even with both headline metrics
  passing. In two paired trials opposite arms failed to return a usable
  answer ($0.395634 with setup, then $0.284899 incremental). No children ran.
- Requesting exact figures and every regressing shift exhausted both Sonnet
  answers, with 8,192 output tokens reported per failed call ($0.526953 with
  setup). The next window used seed 89722, 8/10/12/18 sessions, and a prior
  blocked assignment in context. Independent arithmetic yielded 6.083 turns,
  four median minutes, 8.167 turns at the original mix and $0.886 spend.
  Sonnet ($0.469393) and Opus ($0.938593) both returned incomplete answers
  in both modes. No guardrail or evaluator was relaxed.
- The final adapter honors Workbench reasoning effort and rejects incomplete
  output even when a partial JSON value parses. Replaying the same continuation
  with Sonnet fast mode reduced usage to $0.182743 per pair. Both calls still
  recorded 8,192 output tokens, no usable finding and no child assignment.
  The incomplete turns were charged with zero held. The exact provider
  termination reason was not retained. These trials do not identify why the
  models failed to organize differently.

The next evidence needed is a model choosing an organization on its own,
finishing the work and improving independently graded outcomes on new cases.
The current evidence supports neither automatic strategy promotion nor a
claim that adding more workers helps.
