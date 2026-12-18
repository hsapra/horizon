# Following a goal through Horizon

Measured goal is the default in New crew. The CLI and Workbench call the
same authenticated API. No measured goal is also written into the legacy crew collection.

```mermaid
flowchart TD
  UI[Workbench and desktop] --> API[Server auth and owner session]
  CLI[CLI] --> API
  API -->|/api/goals| G[Goal commands and scheduler]
  G --> T[Runnable questions and child results]
  T --> I
  T --> S
  G --> K[Pure lifecycle and measurement rules]
  G --> S[(goals-v2.sqlite)]
  G --> I[GoalStore.invoke]
  I --> S
  I -->|scoped read| GH[Owned service sessions or GitHub Actions]
  I -->|bounded subscription call| C[Claude CLI]
  S -->|due time and unfinished work| G
  G -->|private update| UI
  API -->|general crews only| L[Existing CrewDaemon]
  L --> F[File checkpoints, workspaces and outbox]
  L --> A[Existing proxy, sandbox, wiki and replay tools]
```

## Trace one investigation

1. [The route](../apps/server/src/routes/goals.ts) takes the principal from the
   session. A builder or admin supplies an objective. No caller
   controls the owner, readings, status or operation key.
2. [The scheduler](../packages/runtime/src/goals.ts) creates a draft with a
   pending discovery. A single host owns scheduling. The same FIFO with three
   slots handles owner commands, due checks and interrupted work.
3. [The store](../packages/runtime/src/goal-store.ts) checks the pending
   generation and allowance and commits the operation before calling an adapter.
   The [source adapter](../apps/server/src/goal-sources.ts) checks access on
   each read. It accepts completed service sessions from the same owner and
   roster, or checks repository and run identity through the personal connector. The
   [model adapter](../apps/server/src/llm-adapter.ts) checks subscription login,
   disables tools, and returns a bounded turn and usage. Credentials stay on the host.
4. [Core](../packages/core/src/goals.ts) validates the proposal and computes
   the target and guard values over the latest N samples. The newest sample
   determines freshness. A repeated fetch cannot extend it. Approval binds
   the owner, revision, source, rules and baseline.
5. The scheduler commits a distinct reading before asking for an explanation.
   [Investigators](../packages/runtime/src/crew.ts) see the approved window,
   baseline, recent corrections and prior finding. The first can answer or
   split work. A finished child wakes dependents. The parent receives results
   for synthesis. A failed explanation cannot erase a measured guard breach.
   Workbench receives a private invalidation and fetches the owner's view.
6. Restart takes an exclusive SQLite lock, advances the owner epoch and fences
   abandoned dispatches. A confirmed receipt can satisfy the same intent. A
   missing cost holds the reservation. A pause or cancellation invalidates the
   continuation while accepted costs can still settle.

## Authoritative state

| Fact | Writer and location |
| --- | --- |
| Workspace, roles and provider selection | Server in `workbench-state.json` |
| Accounts, session credentials and vault key | Host vault in `vault.enc` and `vault.key` |
| Goal, owner, current revision, work generation and wake | Goal commands in SQLite `goals` |
| Owner epoch | Exclusive writer in `runtime` |
| Accepted inputs, usage, uncertainty and source receipts | Gateway in `operations`, keyed by goal and logical operation |
| Proposals, approval hashes, observations and transitions | Append-only `events`, linked by goal, revision and generation |
| Task identity, parent, prerequisite, progress and result | Scheduler in `tasks`, scoped to one reading |
| Health, history and spend shown to the owner | Derived at query time, baseline plus up to 27 recent points |
| Existing general crews | CrewDaemon, `runtime-state.json`, crew files, Git-backed wiki and workspace state |

The measured gateway supports evidence reads and subscription model turns.
The in-memory event bus handles notifications. It is never required to recover
a goal. The legacy runtime cannot act on measured goal IDs. Migrating other
capabilities requires equivalent authority, settlement and recovery tests before
cutover. See [ADR 0008](adr/0008-measured-goals.md) and [invariants](../INVARIANTS.md).
