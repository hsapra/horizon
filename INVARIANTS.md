# Measured goal invariants

[ADR 0008](docs/adr/0008-measured-goals.md) defines the migration boundary.
Run `make check` from the repository root. The tests below use controlled
providers unless an operator opts into the [live trial](docs/reports/V2-VALIDATION.md).

| Rule | Enforcement | Evidence |
| --- | --- | --- |
| K01, K05 · The current owner and active generation authorize work. Only discovery runs in draft. | [Lifecycle](packages/core/src/goals.ts), [commands](packages/runtime/src/goals.ts) and [gateway](packages/runtime/src/goal-store.ts) | [Runtime](packages/runtime/src/goals.test.ts) rejects stale revisions, races pause with a read and settles a cancelled call. |
| K02 · Health requires the approved source, objective, baseline, evaluator, metric and guard. | [Evaluator](packages/core/src/goals.ts) and receipt checks in `GoalStore.view` | [Window tests](packages/core/src/goals.test.ts) cover missing, stale, duplicate and invalid samples. Runtime tests mutate current and historical records. |
| K03, K04, K09 · Workers cannot change scope or cancel another goal. Whole-tree cancellation is atomic. | [Scheduler](packages/runtime/src/crew.ts), task foreign keys, generation check and SQLite transaction | Runtime tests inject a journal failure, attempt unrelated cancellation and cancel with two outstanding turns. Worker authority is limited to inference on one reading. No arbitrary grants or child cancellation API. |
| K06 · Reserve before inference, account for actual usage and hold uncertainty. | `GoalStore.invoke` and [Claude adapter](apps/server/src/llm-adapter.ts) | [Adapter tests](apps/server/src/goal-model.test.ts) and runtime tests cover overrun, missing usage, organization limits, capped concurrency, partial responses and revocation. |
| K07, K08 · A logical operation binds one input. Unknown effects remain unresolved. | SQLite operation key and receipt. General crew writes still use [their outbox](apps/server/src/runner-connectors.ts). | Runtime tests kill the process before and after settlement. [Write tests](apps/server/src/durable-program-dispatcher.test.ts) and [approval tests](apps/server/src/isolation.test.ts) cover timeouts, rejection, duplicate delivery and restart. |
| R01–R06 · One writer owns scheduled work. Queries are passive. Ready tasks need valid dependencies. | SQLite exclusive lock, stored due time, pending activation, same-reading task graph and three shared dispatch slots | Runtime tests cover competing writers, cross-reading edges, cycles, slow siblings, excess requests, graceful stop, child recovery after SIGKILL and 180 virtual days. Durable external subscriptions and broader fairness guarantees remain open. |
| D01 · Simulations use product commands and scheduling. | [Server](apps/server/src/routes/goals.ts) and [simulation](apps/server/src/goal-simulation.test.ts) both call `openGoalRuntime`. | [Architecture tests](apps/server/src/architecture-guards.test.ts) check imports, purity and size. [HTTP tests](apps/server/src/goals.test.ts) follow a delegated investigation through restart. |
| P01, P02 · Only an authorized owner can manage the goal and supply its evidence. | [Source checks](apps/server/src/goal-sources.ts), server session, personal vault and private updates | [Session source tests](apps/server/src/goal-sources.test.ts), [isolation](apps/server/src/isolation.test.ts), [host tests](apps/server/src/server.test.ts), [Workbench](apps/workbench/src/views/home/GoalCard.test.tsx) and [CLI](packages/cli/src/goals.test.ts). |

M01–M02 and E01–E03 remain outside this cutover. Historical findings are
unverified advice. No measured worker can publish shared knowledge, execute
generated code, change a guardrail or promote its strategy. Existing general
crew replay tests do not establish those properties for a measured goal.
