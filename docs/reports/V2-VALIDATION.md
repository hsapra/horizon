# Horizon convergence validation

18 December 2026 · Runtime experiments at `f187b99583815fb2d6130488f049293373c895c2` on main
`4ba91a6630284e6947caa87c35c419c44edbf4c8`.

**Conclusion.** Horizon resumes investigations and can act through scoped tools.
It cannot yet assign a standing responsibility or learn which organization to
retain. In the hardest simulation the first allocation sometimes made success
impossible. An additional specialist arriving a week later could not undo it.

## Why the rule won on the hard seed

The [world](../../apps/server/src/test/revenue-ops.ts) freezes two decisions
from the RevenueOps simulation at `748a07f`. It holds other activity fixed.
On days 8 and 15, six then four slots are shared between expiring deals and
customer rescues. The independent day 21–22 average must reach $1.9M and
customer experience (CX) ≥45. A legal action can still produce a bad outcome.

| Policy | Seed A dollars / CX | Seed B dollars / CX | A+B model calls | Usage | Elapsed A+B |
| --- | ---: | ---: | ---: | ---: | ---: |
| Hold | 1,690,897 / 52.4 | 1,479,102 / 31.7 | 0 | $0 | — |
| Exposure rule | 2,048,897 / 69.5 | 1,927,102 / 49.7 | 0 | $0.002 | — |
| Solo | 2,261,897 / 61.4 | 1,935,102 / 44.3 | 24 | $0.456 | 62.6s |
| Prescribed pair | 2,259,897 / 63.2 | 1,886,102 / 37.1 | 38 | $0.575 | 79.1s |
| Autonomous | 2,261,897 / 61.4 | 1,882,102 / 40.7 | 22 | $0.418 | 68.7s |

All arms had the same two windows, seeded effects, observations available,
slot limits, permitted plans and evaluator. The three model arms used the
same Sonnet subscription, $5 goal cap and tools. Only the experimental
control requested a deals specialist and a retention specialist. Only leads
could commit. Times include discovery and final review on a shared host.
Amounts are receipt-based API equivalents including $0.0005 per simulated
plan. These are single trajectories per arm and seed, with stochastic models.

**Different prior knowledge.** The rule reads customer health, filters error
rates above 2%, orders by exposed revenue and patches above 500 ms p95,
otherwise onboards. These hand-selected cutoffs separate the cases unusually
well. It reads no hidden churn dates, draws or future closes. The model
can also inspect support and deals. Neither policy is given the future book.
A separate informed reference uses privileged choices and is excluded above.

- Each effective rescue adds 1.8 CX from its churn date. Deals add zero CX.
  The rule rescued ten accounts on B. Solo rescued seven and booked two deals,
  earning $8,000 more while missing CX by 0.7. Autonomous rescued five, the
  prescribed pair three. All hard action checks held.
- Solo's day 8 left five rescues. Replacing just its day 15 plan with four
  timely patches yields $1,916,102 / 47.9. Starting with only three rescues
  caps CX at 31.7 + 7 × 1.8 = 44.3. These cases are [regression tests](../../apps/server/src/goal-simulation.test.ts).
- Giving solo the unverified rule up front produced $1,882,102 / 40.7 on B.
  Separately revealing the causal contribution of rescues and sales, without
  future values, yielded $1,900,102 / 47 twice and $1,882,102 / 40.7 once.
  Three unchanged runs scored 44.3, 40.7 and 40.7. This is a small diagnostic
  on one seed. The useful information came from the experimenter.

## What persists

| Question | Observation |
| --- | --- |
| Identity and responsibility | The lead principal persists within a revision. Suspended workers keep task, principal, question, dependencies and note. Finishing releases the responsibility. Asking the same question again creates a new worker. |
| Independent activation | Due times belong to goals. A suspended worker waits for changed evidence. Its parent waits for unfinished children. No worker owns a recurring trigger, a separate queue or an independent action grant. |
| Evidence and prior decisions | The journal keeps actual requests, available tools, receipts and costs. Context includes baseline, current samples, prior action, recent findings and feedback. A suspended task receives its prior read results still in scope. Earlier evidence in the journal is not automatically available. |
| Expertise | No persistent provider session, procedural learning, shared verified knowledge, role promotion, generated capability or organizational optimizer. No evidence of compounding. |

**Process restart.** In a separate real run PID 1056 read three feeds, committed
plan `57da0a3d` and suspended task 1 at event 30. PID 1680 resumed the same
principal at event 35 with all three reads, the receipt, hypothesis and new
$1,884,195 / 66.2 measurement. It read two feeds, spent four slots on two
deals (`78ffbe22`), suspended again and saw $1,886,102 / 37.1. Eleven model
calls, $0.213590 total, zero held, two distinct writes. Recovery succeeded.
The guard failed.

## Matched experiments

The [cloud incident](../../apps/server/src/goal-investigation.test.ts) rotates
one problem through three regions. The deterministic rule and all nine
model runs reached $20,400 with 0.2% failures. Solo used 27 calls and $0.272.
The prescribed pair used 46 and $0.507. Autonomous used 26 and $0.270.
Replacing only “If independent work is worth its cost” with “You may work
directly or” in a scratch build produced no autonomous delegation across
either world, just like the default. Both passed four of five cases.
The tasks fit a single context. No independent deadline elapses during a read.

For each RevenueOps seed, stop the prescribed control after the first plan
and copy its closed database and provider snapshot. Reopen each copy in a
new process. Keep the lead, first outcome, questions, spend, approvals and
capacity fixed. The following scratch-only treatments changed the matching
child's principal or supplied that child's exact earlier finding and permitted
read receipts. The product has no role registry. A repeated UUID alone gives
a fresh CLI process no expertise.

| Day 15 workers | A dollars / CX | B dollars / CX | B total usage | B resume time |
| --- | ---: | ---: | ---: | ---: |
| Fresh | 2,257,897 / 59.6 | 1,882,102 / 40.7 | $0.287 | 22.9s |
| Same principal only | 2,261,897 / 61.4 | 1,882,102 / 40.7 | $0.270 | 20.5s |
| Fresh, finding only | 2,261,897 / 61.4 | 1,882,102 / 40.7 | $0.284 | 24.8s |
| Fresh, finding and reads | 2,182,897 / 63.2 | 1,886,102 / 37.1 | $0.316 | 25.5s |
| Same principal, finding and reads | 2,259,897 / 63.2 | 1,886,102 / 37.1 | $0.315 | 26.6s |

All ten resumes used nine calls. The B checkpoint already had only three
rescues. In a second cohort with the written rule available before day 8,
fresh, transferred and returning workers all ended B at $1,893,102 / 42.5.
Verified identical history and provider snapshot within each fork, and checked
actual restored inputs. These short trials establish neither persistent
specialization nor its value. The autonomous model cannot choose a standing role.

**Next experiment.** Pre-register a 12-week service portfolio with overlapping
renewal, acquisition and incident queues, staggered arrivals, delayed churn
and a mid-run capacity shift. Use the same tools, authority, total budget,
clock and held-out seeds. Give a strong solo worker and both crew controls
equal access to prior evidence. Compare temporary workers, transferred
procedures and returning specialists from checkpoints where both targets
are still reachable. Measure weekly joint attainment, time to first benefit,
cost, missed deadlines and recovery after the shift. Test for growing advantage
on unseen cases. Autonomous retention requires a real runtime choice first.

## Delivery and failures

- CLI, Workbench and desktop use one server scheduler. Removed the fleet daemon,
  second ledger, polling and webhook activations, background model loops,
  legacy UI and obsolete session metric. Five SQLite tables remain. Production
  TypeScript under app/package src fell by 37,578 lines against main, excluding
  tests, test fixtures and declarations. The protected-file check counts 1,672
  nonblank lines. [GoalTool](../../packages/runtime/src/goal-tools.ts) reuses
  existing descriptors and adds executable argument validation, fixed cost
  and dispatch with a host operation ID. No new dependencies or tables.
- Clean install and local `make check` passed with 319 tests and three opt-in
  cases skipped. The suite is smaller after retiring daemon tests. The 180-day
  invariant simulation uses a fixture model. Chromium checked setup, creation,
  revision, reload and settings at widths 1430 and 390. A subsequent wiki
  isolation fix passed the full local suite and a browser edit preserving
  personal scope. Shared views no longer expose the host's raw wiki log.
  The compiled CLI with
  real Claude and synthetic connector responses resumed after server restart,
  50% to 0% failures at one minute, five model calls, two reads, $0.052865.
  Source changes were supplied externally. Production goal tools are read-only.
- Linux ARM64 Compose, 1 CPU and 512 MiB, passed startup, shutdown, restart
  and fresh-volume restore in 54s. Three logins, two isolated blocked drafts,
  11 retired routes closed, no operations. Backup 71,680 bytes, SHA-256
  `843e879de59e54dd0764f26cd72366ffa0ade6b1fb122614790e768a3f9b2f31`.
  No AWS, live container inference or real customer restore tested.
- Earlier staffing test tied a greedy rule at 13.8125 minutes. In a 15.0625
  run, week 4's contradictory answer tried a forbidden move. The operator
  rejected it. The unchanged split led to a 36-minute wait and a 50% guard
  breach in week 5, cleared in week 6. The old text parser is gone. An
  interrupted earlier lab has three unverified $1 reservations. Leave them held.
- Early model traces included XML, incomplete output and a specialist request
  during discovery. A billed CLI failure recorded four internal turns and
  8,192 output tokens. A complete invalid decision gets one repair. An
  interrupted call never earns a free retry. The first restart probe also
  mistook an approved goal for a draft. Active context now carries its state.
  A stale synthesis check rejected a second delegation ($1,746,102 / 38.9).
  The corrected run accepted both plans ($1,882,102 / 40.7) before the final
  cohort above. No changes to the evaluator or production delegation wording.

## Reproduce

From the repository root, use the [documented subscription setup](../../README.md).
The live commands use real subscription capacity. Keep each printed directory
private. The primary cohort had 345 verified operations including 183 model
turns, 90 tool reads and 21 writes, $2.498140 total, zero held. All six
RevenueOps journals replayed without inference. A modified receipt was rejected.
Replay checks recorded decisions and effects. It cannot grade a new strategy.

```sh
npm ci
make check
HORIZON_LIVE_REVOPS=1 HORIZON_LIVE_INVESTIGATION=1 node_modules/.bin/vitest run apps/server/src/goal-{simulation,investigation}.test.ts
export HORIZON_LIVE_RESTART_DIR="$(mktemp -d)"
for process in 1 2; do
  node_modules/.bin/vitest run apps/server/src/goal-simulation.test.ts -t 'continues a real investigation'
done
HORIZON_REPLAY_REVOPS=/path/to/b-adaptive.sqlite node_modules/.bin/vitest run apps/server/src/goal-replay.test.ts
```
