# Following a goal through Horizon

Workbench, the desktop shell and CLI use one authenticated goal API. The
server owns all scheduled work. Simulations supply a clock, evidence and
capabilities to the same runtime.

```mermaid
flowchart TD
  UI[Workbench and desktop] --> API[Server auth and owner session]
  CLI[CLI] --> API
  API -->|/api/goals| G[Goal commands and scheduler]
  G --> T[Assignments and child results]
  I -->|approved tool| A[Scoped host connector]
  T --> I
  T --> S
  G --> K[Pure lifecycle and measurement rules]
  G --> S[(goals-v2.sqlite)]
  G --> I[GoalStore.invoke]
  I --> S
  I -->|scoped read| GH[GitHub Actions]
  I -->|bounded subscription call| C[Claude CLI]
  S -->|due time and unfinished work| G
  G -->|audience update| UI
```

## Trace one investigation

1. [The route](../apps/server/src/routes/goals.ts) takes the principal from the
   live hydrated session. A builder or admin creates a goal with an objective
   and optional reader/steerer audiences (private by default). Members granted
   read or steer access on a goal can inspect or steer it (active and paused
   goals accept `steer` feedback that feeds later decisions without changing
   approved targets, budget, tools, access or approval); the owner alone
   changes access, cancels, shares a copy, or shares/withdraws lessons. No
   caller controls the owner, readings, status or operation key.
2. [The scheduler](../packages/runtime/src/goals.ts) creates a draft with a
   pending discovery. A single host owns scheduling. The same FIFO with three
   slots handles owner commands, due checks and interrupted work.
3. [The store](../packages/runtime/src/goal-store.ts) checks the pending
   generation and allowance and commits the operation before calling an adapter.
   The [source adapter](../apps/server/src/goal-sources.ts) checks access on
   each read, including current owner role, repository and run identity through
   company credentials only for shared goals, or personal then company
   credentials for private goals. The
   [model adapter](../apps/server/src/llm-adapter.ts) checks subscription login,
   disables ambient tools and returns a single metered decision. The host
   [matches tool calls](../packages/runtime/src/goal-tools.ts) to the approved
   catalog and checks live access before dispatch. Credentials stay on the host.
4. [Core](../packages/core/src/goals.ts) validates the proposal and computes
   the target and guard values over the latest N samples. The newest sample
   determines freshness. A repeated fetch cannot extend it. Approval binds
   the owner, revision, source, tools, budget, rules and baseline.
5. The scheduler commits a distinct reading before asking for an explanation.
   [Investigators](../packages/runtime/src/crew.ts) see the approved window,
   baseline, recent corrections, prior action and findings. Each can acquire
   evidence incrementally or suspend. Children can only read. A finished child
   wakes dependents. The lead may act through an approved write capability.
   Only a subsequent independent measurement can establish the outcome. A failed explanation cannot erase a measured guard breach.
   Workbench receives a goal-scoped invalidation for current readers and fetches their view.
6. Restart takes an exclusive SQLite lock, advances the owner epoch and fences
   abandoned dispatches. A confirmed receipt can satisfy the same intent. A
   missing cost holds the reservation. A pause or cancellation invalidates the
   continuation while accepted costs can still settle.

## What carries over

A lead finding can retain a worker principal and an objective across observation
windows. A change to the primary metric, the guard or the evidence wakes matching
duties as ordinary read-only assignments. The latest roster event is authoritative.
A suspended graph retains its identities. Prior findings resolve through the
original decision receipt even after the task row has moved.

[Lessons](../packages/runtime/src/lessons.ts) refer to a confirmed finding and
its measured reading. New decisions can use private lessons and exact versions
shared by the owner. Sharing requires matching source, tools, metrics, sample
size and cadence. A contradictory next observation suppresses a prediction.
The host never treats a successful prediction as proof of a causal claim.

[Report versions](../packages/runtime/src/goal-tools.ts) bind code to the
approved tool, grader and image. The host derives eligibility from confirmed
tool receipts. No second deployment registry is needed. The [paired gate](../packages/core/src/replay.ts)
checks candidate and control results offline. It has no authority to modify
running goals, grant access or share advice.

## Authoritative state

| Fact | Writer and location |
| --- | --- |
| Workspace, roles and provider selection | Server in `workbench-state.json` |
| Accounts, session credentials and vault key | Host vault in `vault.enc` and `vault.key` |
| Goal, owner, audiences, current revision, work generation and wake | Goal commands in SQLite `goals` |
| Owner epoch | Exclusive writer in `runtime` |
| Accepted inputs, usage, uncertainty and source receipts | Gateway in `operations`, keyed by goal and logical operation |
| Proposals, approval hashes, observations and transitions | Append-only `events`, linked by goal, revision and generation |
| Task identity, parent, prerequisite, progress and result | Scheduler in `tasks`, with suspended graphs resumed on changed evidence |
| Health, history and spend shown to current readers | Derived at query time, baseline plus up to 27 recent points |

The [mailbox](../packages/runtime/src/mailbox.ts) serializes each goal and
drains accepted work on shutdown. The event bus delivers goal-scoped invalidations to current readers only.
Recovery depends only on persisted authority, the journal and current access.
The fleet daemon, its second ledger, file checkpoints, activation routes and
background model calls have been removed. Sandbox providers, connector and
wiki libraries remain separate from goal authority.

See [ADR 0008](adr/0008-measured-goals.md) and [invariants](../INVARIANTS.md).
