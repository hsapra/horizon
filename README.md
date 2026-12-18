<p align="center">
  <img src="./apps/workbench/src/assets/logos/horizon-mark.png" alt="Horizon" width="84" />
</p>

# Horizon

Horizon is a self-hosted workspace for pursuing measurable goals. Describe
the outcome you want. Horizon inspects evidence you can access, proposes a
target and a guardrail, and shows the baseline. After you approve, it keeps
checking, investigates changes and shows the results against the same target.

For example, ask “Reduce model turns per completed service session without
increasing median run time.” Horizon can investigate alone or divide a question
among several workers. The measured path is read-only. People decide whether
to act on the recommendations.

## Try a goal

Use Git, Make, npm and Node with built-in SQLite (22.13+ on Node 22, or
23.4+). For a live investigation, sign in to the Claude CLI with Pro or Max
as the user running Horizon. The adapter currently supports unmanaged
first-party subscriptions. Self-hosting still sends the objective, corrections,
evidence metadata and prior findings to Anthropic.

```sh
git clone https://github.com/hsapra/horizon.git
cd horizon
# Use the checkout containing this README.
make doctor
npm ci
make build
export HORIZON_REQUIRE_SIGNED_WEBHOOKS=true
node packages/cli/dist/cli.js start
```

1. Complete setup privately on loopback. Open the sign-in link in your
   terminal and select Claude CLI in Workspace settings.
2. Choose **New crew → Measured goal** and describe what to improve. Today
   Horizon can measure turns, cost and duration from your crews’ completed
   service sessions. On a new installation you can also connect your own
   GitHub account with Actions read access and include a repository URL in
   your objective. Both sources need at least two completed observations.
   If it cannot measure a goal, Horizon keeps it in draft and explains what
   is missing.
3. Inspect the source, target, guardrail, sample size, interval and baseline.
   Use **Revise draft** to correct the proposal. **Approve & monitor** binds
   that revision and starts the investigation.
4. Open **Evidence** to compare the latest observation with the baseline.
   **Check now** requests a fresh read. The server also checks on schedule,
   including after a restart with the same data directory. **Pause** stops new
   work. **Cancel goal** keeps history.

In a [recorded Workbench run](docs/reports/V2-VALIDATION.md), Claude proposed a
target of five turns and a five-minute guardrail. Two sets of controlled session
records measured six turns, then two. Rechecking identical evidence added no
model usage. A change in the records alone cannot establish what caused it.

## Use the CLI

The CLI calls the same server as Workbench. Set `HORIZON_TOKEN` to your session
token or use `HORIZON_ADMIN_TOKEN` for the host administrator. Keep credentials
out of shell history. The default URL is `http://127.0.0.1:4310`. Use HTTPS for
remote `HORIZON_URL` values.

```sh
node packages/cli/dist/cli.js create "Reduce model turns per completed service session without increasing median run time"
node packages/cli/dist/cli.js goals
# Replace GOAL_ID and the revision with the values you reviewed.
node packages/cli/dist/cli.js goal GOAL_ID revise --revision 1 --feedback "Keep median run time at or below five minutes"
node packages/cli/dist/cli.js goal GOAL_ID approve --revision 2
node packages/cli/dist/cli.js goal GOAL_ID check --revision 2
node packages/cli/dist/cli.js goal GOAL_ID pause --revision 2
```

The server reserves $1 of reported subscription usage per model call against
a $5 lifetime allowance per goal and the configured organization cap. Figures
estimate equivalent API costs. Uncertain charges
remain held. A successful measurement keeps the goal active. Missing or stale
evidence cannot establish success.

## What is available

- The [deployment guide](docs/DEPLOYMENT.md) covers local operation, Docker,
  a private single-host layout, backup and restore. The stock image includes
  Workbench and the server. It does not contain a signed-in Claude CLI.
- Existing general crews retain their [Workbench](docs/assets/workbench-crews-sea.png),
  [connectors](docs/assets/workbench-settings-autumn.png), [chat](docs/assets/workbench-chat-sea.png),
  Inbox, wiki and [sandboxes](docs/SANDBOX_PLUGINS.md). Their self-reported
  KPIs are estimates. There is no automatic migration of old crews.
- The scheduler supports up to five tasks per reading. A previous finding can
  inform the next investigation. Shared knowledge, strategy promotion and
  sustained improvement have yet to be demonstrated for measured goals.

[Architecture](docs/ARCHITECTURE.md) · [Invariants](INVARIANTS.md) ·
[Decisions](docs/adr/README.md) · [Contributing](CONTRIBUTING.md) ·
[Security](SECURITY.md) · [Apache 2.0](LICENSE)
