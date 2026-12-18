<p align="center">
  <img src="./apps/workbench/src/assets/logos/horizon-mark.png" alt="Horizon" width="84" />
</p>

# Horizon

Horizon is a self-hosted workspace for pursuing measurable goals. Describe
the outcome you want. Horizon inspects evidence you can access, proposes a
target and a guardrail, and shows the baseline. After you approve, it keeps
checking, investigates changes and shows the results against the same target.

For example, ask “Reduce the failure rate of https://github.com/acme/app
without increasing median run time.” A lead can read evidence, delegate
questions and resume an unfinished investigation. Today the live connector is
read-only. The [experiments](docs/reports/V2-VALIDATION.md) also exercise
governed actions, delayed outcomes and recovery in simulated environments.

## Try a goal

Use Git, Make, npm and Node with built-in SQLite (22.13+ on Node 22, or
23.4+). For a live investigation, sign in to the Claude CLI with Pro or Max
as the user running Horizon. The adapter currently supports unmanaged
first-party subscriptions. Self-hosting still sends the objective, corrections,
scoped evidence, prior findings, retrieved lessons and selected tool results to Anthropic.

```sh
git clone https://github.com/hsapra/horizon.git
cd horizon
# Use the checkout containing this README.
make doctor
npm ci
make build
node packages/cli/dist/cli.js start
```

1. Complete setup privately on loopback. Open the sign-in link in your
   terminal and select Claude CLI in Workspace settings.
2. Connect your personal GitHub account with Actions read permission. Choose
   **New crew** and describe the outcome with a repository URL. This release
   measures completed Actions runs. It needs at least two observations. When
   a source is missing, the goal stays in draft without spending on inference.
3. Inspect the baseline, measurement rules, tool access and total budget.
   Use **Revise draft** to correct the proposal. **Approve & monitor** binds
   that revision and starts the investigation.
4. Open **Evidence** to compare the latest observation with the baseline.
   **Check now** requests a fresh read. The server also checks on schedule,
   including after a restart with the same data directory. **Pause** stops new
   work. **Cancel goal** keeps history.
5. Review **Lessons** before sharing. A finding starts private to the goal.
   **Share lesson** makes that version available to other authorized goals
   using the same source and measurement window. **Withdraw** stops future
   retrieval. Past decisions keep the inputs they actually used.

## Use the CLI

The CLI calls the same server as Workbench. Set `HORIZON_TOKEN` to your session
token or use `HORIZON_ADMIN_TOKEN` for the host administrator. Keep credentials
out of shell history. The default URL is `http://127.0.0.1:4310`. Use HTTPS for
remote `HORIZON_URL` values.

```sh
node packages/cli/dist/cli.js create "Reduce failures at https://github.com/acme/app without increasing median run time"
node packages/cli/dist/cli.js goals
# Replace GOAL_ID and the revision with the values you reviewed.
node packages/cli/dist/cli.js goal GOAL_ID revise --revision 1 --feedback "Keep median run time at or below five minutes"
node packages/cli/dist/cli.js goal GOAL_ID approve --revision 2 --budget-usd 15
node packages/cli/dist/cli.js goal GOAL_ID check --revision 2
node packages/cli/dist/cli.js goal GOAL_ID pause --revision 2
```

Discovery starts with a $5 ceiling. The total you approve includes discovery
and applies across restarts. Omitting the flag accepts the displayed default.
The server reserves up to $1 per inference within that total and enforces the
organization cap. These figures estimate equivalent API costs. Missing receipts
stay reserved until [operator reconciliation](docs/DEPLOYMENT.md#reconcile-a-missing-inference-charge). A successful measurement keeps the goal active. Missing or stale
evidence cannot establish success.

## What is available

- The [deployment guide](docs/DEPLOYMENT.md) covers local operation, Docker,
  a private single-host layout, backup and restore. The stock image includes
  Workbench and the server. It does not contain a signed-in Claude CLI.
- The original fleet daemon, session metrics, webhook launchers, ambient tool
  execution and background optimizers have been retired. There is no legacy
  import. The connector, [sandbox provider](docs/SANDBOX_PLUGINS.md), wiki
  and replay packages remain available.
- A lead can create up to four additional tasks and resume suspended work
  when observations change. It can retain workers for recurring checks,
  change their responsibilities or retire them. They have read access only.
- An optional [isolated report](docs/DEPLOYMENT.md#optional-local-report-automation)
  can rank samples on healthy checks. A verified report can replace a model
  call. No generated code gets connector credentials or runs on the host.
- The validation record separates measured outcomes from model claims.
  Autonomous specialization, general learning and recursive improvement
  remain open research questions.

[Architecture](docs/ARCHITECTURE.md) · [Invariants](INVARIANTS.md) ·
[Decisions](docs/adr/README.md) · [Contributing](CONTRIBUTING.md) ·
[Security](SECURITY.md) · [Apache 2.0](LICENSE)
