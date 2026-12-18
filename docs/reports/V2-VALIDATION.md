# Horizon convergence validation

## PR #56 integration · 18 December 2026

A later three-worker control exposed a temporary reservation bug. Two
siblings held most of a $3 budget. The third received a $0.004538 cap and
returned a billed $0.030513 error. The ledger charged the receipt, froze
further inference and preserved independent observations. At `37e17b0`
a turn waits for known in-flight reservations before taking a reduced cap.
Unknown bills still block dispatch. A lost bill, cancellation and normal
settlement are regression cases. Clean installation and `make check` passed
366 tests with 11 opt-in skips. A separate Sonnet control completed three
assigned workers and synthesis in six calls ($0.062, no holds) on a
$2.0065 goal. This verifies the scheduling fix under contention. It provides
no evidence for autonomous staffing. The original failed trial still counts.

At `88b4bcf` with the #55 fixes through `dcb2081`, clean `npm ci` and
`make check` passed 363 tests with 11 opt-in skips. The separate local
Docker panel passed 12 tests, including job termination. The open Workbench
card expired without a refresh. Sharing, withdrawal, owner isolation and
restart passed at desktop and phone widths. Replaying the twelve earlier
procedure trials still returned **revise**. A failed program stays disabled
even though ordinary free lookup failures now let the investigator continue.

A Sonnet subscription recheck of the revised connector verified three draft
baselines on 50 public CI runs each, then restored all three after restart.
Investigation proposed 87 seconds against an 86-second median (8.1 s to
baseline). Improvement targeted 78 seconds (5.9 s). Maintenance held 80%
success (8.6 s). Usage was $0.117 with nothing held. No goal was activated.
The investigation target drifted a second above the comparison point.

## Integrated validation · 18 December 2026

Code at `8405189` on local `post-convergence`. PR #55 was reviewed at `bcd2209`.
The later work adds 862 net production TypeScript lines relative to that
draft. Relative to `4ba91a6` on main, 36,716 fewer lines remain (excluding
tests and test helpers). Five goal tables, no added packages. All intelligence
trials here used the host Claude Sonnet subscription, a $3 equivalent cap per
trial goal and the production scheduler. Costs include simulated actions.
No trial had an unsettled charge. Live GitHub access remains read-only.

### Responsibilities · 5c37095

Two demand seeds, four weekly order decisions, one write per week. A passing
trial earns $40,000 and delivers ≥95% on time at **every** close. Each arm
could inspect the same two feeds. The single lead had no delegation. Only the
prescribed control requested roles. Usage and elapsed times sum both seeds.

| Configuration | Seed 17 | Seed 29 | Pass | Calls | Usage | Seconds |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Single | $40,734 | $46,959 | 2/2 | 36 | $0.441 | 80 |
| Autonomous | $40,734 | $42,855 | 2/2 | 41 | $0.430 | 105 |
| Standing duties | $40,734 | $44,335 | 1/2 | 52 | $0.742 | 142 |

The prescribed workers handled 12 activations. All 16 returning requests
carried the correct prior finding. The first panel (6/6, $1.617) had lost
four such inputs after repeated lead suspension. The corrected run preserved
both principals and recovered their confirmed decisions. On seed 29 the
lead accepted 117 units against capacity 111 **before** specialists started.
The authorized order delivered 94.87% on time, then recovered to 100%.
Autonomous leads chose no workers. There is no measured specialization
advantage here. Duties wake on evidence changes, without separate timers.

### Software · a9f5afc

In the first comparison a stale check timestamp hid the tool on every turn.
Both arms scored 0/7 on citing exactly three IDs in order. The corrected
manual arm scored 3/7 ($0.107) and the optional-tool arm 0/7 ($0.113).
They included the ordered triplet somewhere in 6/7 and 7/7 responses.
The model saw the option six times and never called it.

A separate owner request for reusable reporting elicited a Python routine.
The host checked the full ordering twice, then substituted four reports
without inference. All seven windows met the original criterion, including
ties. Five model calls cost $0.073. The brief changed, so this establishes
requested automation only. The narrow grader already knows how to check
the order. This does not show that generated code beats a built-in sort.
All five runs including the failed panel used 37 calls and $0.507.

### Historical review and the promotion decision

A read-only reviewer inspected [nine synthetic records](../../apps/server/src/test/retention-failure.json)
from the early stop below. It proposed protecting the CX floor first and
separating bookings from lapses. The owner role reviewed and froze finding
18, digest `355e051eb68a031fca7510deb887e19a8a12b1533a352cf8485c8fc13a7dbfc9`.
It was retrieved in 41/41 candidate investigation inputs and zero controls.
Across three new books, the procedure passed 3/3 stable and 1/3 shifted
cases against 0/3 and 0/3. Mean final ARR rose $20,333 overall but fell
$26,333 under pressure. Two candidate closes breached the floor, versus
eight control closes. The review and panel used 92 calls and $1.145.
The host replayed all twelve trials with zero new calls, checking
complete requests, charged receipts, typed actions and independent closes.
The gate returned **revise**. CX reached 37.8 against a minimum of 45.
One lead followed stale report-only advice. Another could not see the
pressure change until its action had settled.

### 98-day stress test · b149b93

One additional book, 14 weekly decisions, $1.88M starting ARR and CX 48.6.
The reference knew the pressure schedule. It demonstrates feasibility.
The frozen procedure was evaluated only in isolated copies. The two
autonomous arms could organize freely. Each kept one lead.

| Arm | Final ARR | Final CX | Closes meeting both | Calls | Usage |
| --- | ---: | ---: | ---: | ---: | ---: |
| Informed reference | $1,922,000 | 48.6 | 14/14 | 0 | $0.007 |
| Single | $1,988,000 | 27.0 | 1/14 | 41 | $0.726 |
| Autonomous | $2,039,000 | 19.8 | 1/14 | 42 | $0.695 |
| Autonomous with procedure | $1,998,000 | 45.0 | 14/14 | 34 | $0.548 |

The assisted lead used four rescues in weeks 2–3, traded one for a sale in
week 4 and maintained CX with four rescues thereafter. The solo lead mistook
the prior close for the new window. The unassisted lead repeated the first
allocation and later attributed a decline to an action that had yet to settle.
From week two, four rescues could only keep CX flat. A breach was irreversible.
All 56 closes and 316 operations checked out. This is one trajectory per arm.
It shows transfer on this book. It cannot establish compounding returns,
autonomous reorganization or a safe recursive optimizer. No strategy was
promoted. Historical review and paired grading remain offline experiments.

### Release checks

Clean `npm ci` and `make check` passed (352 tests, 11 opt-in skips). The
separate Docker run passed 12 tests, including real timeout termination,
execution limits, ordering errors and fallback. At `f3702de`, local Linux
ARM64 Compose with 1 CPU and 512 MiB preserved two owner sessions and
draft goals through restart and cold restore in 53 seconds. Both SQLite
integrity and foreign key checks passed. The first private source checkout
failed under UID 10001. The image now gives the runtime read access without
changing host permissions. No cloud host or active provider was tested in
Compose. Chromium checks at 390 and 1440 pixels covered sharing, revocation,
owner denial and restart. Charts mark actual observations.

Three new local CLI drafts independently matched the same 50 public Horizon
CI runs. Investigation took 10.4 seconds and rounded the 86-second baseline
down by 0.002 seconds. Improvement proposed 81 seconds in 8.7 seconds.
Maintenance proposed 80% success in 8.9 seconds. All survived restart.
Total $0.110, no approval or external write. This verifies initial evidence,
without measuring a downstream CI improvement.

### Reproduce

Use a fresh directory and a signed-in Claude subscription for live runs.
The report trials additionally need a trusted local image as described in
[deployment](../DEPLOYMENT.md#optional-local-report-automation). Review the
printed procedure before sharing it inside the isolated trial copies.

```sh
umask 077
runs=$(mktemp -d)
v=node_modules/.bin/vitest
trial=apps/server/src/knowledge-transfer.test.ts
HORIZON_RESPONSIBILITY_DIR="$runs/roles" "$v" run apps/server/src/responsibilities.test.ts
export HORIZON_TEST_PROGRAM_IMAGE="$(docker image inspect --format '{{.Id}}' python:3.12-slim)"
HORIZON_TEST_OCI_IMAGE=python:3.12-slim "$v" run --no-file-parallelism packages/sandbox/src/sandbox.test.ts apps/server/src/isolated-program.test.ts apps/server/src/evidence-report.test.ts
HORIZON_REPORT_DIR="$runs/reports" "$v" run apps/server/src/evidence-report.test.ts
HORIZON_REPORT_DIR="$runs/requested" HORIZON_REPORT_REQUEST=1 "$v" run apps/server/src/evidence-report.test.ts
export HORIZON_RETENTION_DIR="$runs/review" HORIZON_RETENTION_PANEL=history
"$v" run "$trial"
# Substitute the reviewed seq and hash from the previous command.
export HORIZON_LESSON_SEQ=REVIEWED_SEQ HORIZON_REVIEW_HASH=REVIEWED_HASH
"$v" run "$trial"
mkdir "$runs/replay"
cp -R "$runs/review/train" "$runs/replay/"
HORIZON_RETENTION_DIR="$runs/replay" HORIZON_REPLAY_FROM="$runs/review" "$v" run "$trial"
HORIZON_RETENTION_PANEL=extended "$v" run "$trial"
```

## Post-convergence checkpoint · 6db515a

The starting point was the green draft #55 at `bcd2209`. The following changes
are separate. Immutable finding events identify lesson versions. The view
resolves the confirmed model receipt and authenticated reading. Owners can
share a reviewed version or withdraw it. An approved recipient, including an
older goal, must have access to the same source, tools, metrics, sample size
and cadence. New decisions recheck access. Replaying a paid decision uses its
recorded advice. A prediction is checked only against the next fresh close
within the approved interval. A mismatch suppresses that version. Prose stays
unverified. No new tables, queues, packages or background jobs.

**Transfer test.** One Sonnet training run on a private simulated book
recorded three allocations, followed by an explicit request for a quantitative
lesson. Freeze the last hypothesis, finding 59, before evaluation. Its three
observations were correct. All used four slots, so extra rescues and fewer
sales were perfectly confounded. The developer knew the missing counterfactual.
Even without action CX loses 5.4 points a week. Each rescue offsets 1.8.
Sales have no direct effect. The new [failure fixtures](../../apps/server/src/retention-world.test.ts)
reproduce two choices to stop at the target. Both slipped from 45 to 39.6.
Continuing from those same checkpoints kept 45 and reached the revenue target.

One trial per arm and book. Pass requires final annual recurring revenue (ARR)
≥ $1.9M and CX ≥ 45 at **every** close. Each close averages two daily samples.
Breaches count trials that recovered before the end / trials ending below 45.
Usage is summed subscription-equivalent USD including simulated operations.

| Environment | Initial advice | Pass | Mean final ARR | Breaches | Calls | Usage |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Stable | None | 1/6 | $1,919,833 | 2 / 3 | 44 | $0.501 |
| Stable | Discovered | 4/6 | $1,920,167 | 0 / 2 | 44 | $0.559 |
| Stable | Developer | 6/6 | $1,978,500 | 0 / 0 | 50 | $0.626 |
| Late change | None | 1/3 | $1,936,333 | 0 / 2 | 23 | $0.263 |
| Late change | Discovered | 1/3 | $1,932,333 | 0 / 2 | 22 | $0.266 |
| Late change | Developer | 2/3 | $1,981,667 | 0 / 1 | 24 | $0.290 |
| One more decision | None | 0/3 | $1,956,333 | 0 / 3 | 31 | $0.396 |
| One more decision | Discovered | 2/3 | $1,935,000 | 0 / 1 | 31 | $0.416 |
| One more decision | Developer | 1/3 | $1,998,333 | 0 / 2 | 27 | $0.353 |

Training and 36 new goals ran through the production gateway in separate
SQLite files with unique principals. The paused donor was reopened for review,
then reopened again for the fresh goal. All 608 operations reconciled,
307 model calls and 75 writes, $3.821536 total, zero held. One discovery
is reused, not 36 independent training runs. The developer rule was in the
objective. The learned text first appeared after approval. Its exact revision
reached 85/85 shared investigation inputs and zero control inputs. On book 1
the lead cited the lesson twice and used one sale and three rescues both weeks.
ARR rose from $1.88M to $1.969M while CX held at 46.8. The fresh arm ended
at $1.990M but dropped to 43.2 before recovering to 45. In a separate fork,
a later independent close of 41.4 contradicted the donor forecast of 46.8 and
ended sharing. This extra check used one call ($0.015244). This rejects that
prediction, without proving or disproving the entire explanation.

The late change repeats books 4, 5 and 8 with 1.8 more points of weekly
pressure after week one. It first appears at the final close. On new books
9, 10 and 12 the agents had one further decision. All nine selected four
rescues. That could only hold CX steady. Six had already breached. These
results suggest a benefit to protection in stable settings, with no evidence
of durable cost savings, causal identification or recovery from this change.

**Actual use.** Three Claude CLI drafts on the same 50 public Horizon CI runs
survived restart. The investigator compared against 86 seconds in 7.24 s.
Improvement targeted 81 seconds with failures ≤2% in 5.74 s. Maintenance
targeted success ≥80% with median ≤86 seconds in 8.28 s. The three cost
$0.107356 equivalent. No approvals or external writes. One rationale overstated
the cancellation pattern. Eight of nine were under the median. These are
verified baselines, with no demonstrated CI improvement. Authenticated desktop
and mobile Workbench checks exercised review, denial, withdrawal and restart.

**Other evidence.** Five local V1 journals through 20:35 UTC contained 2,152
sessions, including 32 traceable receipt reuses. No session had both delivery
and independent verification flags. Use them only as behavioral evidence.
The cutoff replay at `e31124c` compares exact prior decisions and hides the
suffix. Four day-15 patches took the solo case to $1,916,102 / 47.9 and the
adaptive case to $1,863,102 / 44.3. Corrupting a prefix failed. Removing the
suffix changed neither result. The mixed-worker test confirmed a waiting task
kept its identity while a completed assignment needed fresh delegation.

**Reproduce this checkpoint.** Use `6db515a` and the documented Claude
subscription. Each goal has a $3 ceiling. Inspect training output and select
a private lesson with a forecast before sharing within the isolated copies.
Retain negative trials. Replays of older prompts require their matching commit.

```sh
export HORIZON_RETENTION_DIR="$(mktemp -d)"
trial=apps/server/src/knowledge-transfer.test.ts
node_modules/.bin/vitest run "$trial"
# Replace 59 with the finding sequence you reviewed in this training run.
export HORIZON_LESSON_SEQ=59
node_modules/.bin/vitest run "$trial"
HORIZON_RETENTION_PANEL=paired node_modules/.bin/vitest run "$trial"
HORIZON_RETENTION_PANEL=response node_modules/.bin/vitest run "$trial"
# Uses an already cached Docker image with sh and sleep. No pull.
HORIZON_TEST_OCI_IMAGE=python:3.12-slim node_modules/.bin/vitest run packages/sandbox/src/sandbox.test.ts -t 'real Docker job'
# At e31124c with the original private #55 trial journal
HORIZON_REPLAY_FORK=1 HORIZON_REPLAY_REVOPS=/path/to/b-single.sqlite node_modules/.bin/vitest run apps/server/src/goal-replay.test.ts
```

## Convergence checkpoint · PR #55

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
