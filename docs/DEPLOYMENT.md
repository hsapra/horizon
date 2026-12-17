# Self-Hosted Deployment & AWS Setup

Horizon runs as a single-process Control Plane + Workbench UI (`@horizon/server` + `@horizon/workbench`) with zero mandatory SaaS dependencies, pluggable BYOK cloud sandboxes (Modal, E2B, Daytona, Custom MicroVM API, or local containers), and built-in GitHub/Slack/generic webhook ingestion.

---

## 1. Local Appliance (Mac / Linux — 2 Minutes)

```bash
make setup && make build
node packages/cli/dist/cli.js start --port 4310
```

Or launch the native desktop shell (`make desktop`). On localhost installations without an inbound tunnel, Horizon's built-in **GitHub ETag Event Poller** polls connected repos every 60s using `If-None-Match` (`304 Not Modified` uses zero GitHub rate limit and `$0` LLM cost) and publishes PR merges, review comments, and pushes straight onto the Global Event Bus.

### Local agent desktops and isolated replay

From the repository root, with Docker running and the workspace built, start a separate test installation.

```bash
docker pull python:3.12-slim
docker build -t horizon-agent-desktop:local -f packages/sandbox/docker/desktop.Dockerfile packages/sandbox/docker
HORIZON_AGENT_DESKTOP_IMAGE=horizon-agent-desktop:local \
  node packages/cli/dist/cli.js start --host 127.0.0.1 --port 4311 --require-auth --data-dir "$HOME/.horizon-fleet"
```

Sign in as an administrator. In **How it runs**, select an active agent or its trace and open **Desktop**. The read-only viewer connects through the control plane. It exposes no VNC port. Setting `HORIZON_AGENT_DESKTOP_IMAGE` enables graphical shells and browsers for local agents only. Remote pools retain their existing capabilities. The image needs a writable crew directory for UID 1000 on Linux.

Each agent gets its own Linux home volume and Chromium state. Agents in a crew share a writable `/workspace`. Treat them as collaborators with access to the same files. The desktop has no outbound network. Use the host's authorized connectors for external data. Closing the viewer leaves the agent running. Stopping the service or explicitly pausing can end a process. Retain the data directory, its namespace and Docker volumes to recover the same homes. Changing the data directory selects a different installation.

Executable proposals run in a separate disposable container with a replay-only socket. `make test` and `make check` pull the Python image above if it is missing. If there is no suitable local runtime or image, executable replay cannot approve a change. For a headless authenticated deployment, set `HORIZON_ADMIN_TOKEN` in the service's secret store. Redirected stdout does not include the generated credential.

### Verifying a crew

```bash
HORIZON_DESKTOP_TEST_IMAGE=horizon-agent-desktop:local make check
npm run bench:fleet
node scripts/replay-fleet.mjs "$HOME/.horizon-fleet/sessions"
```

The benchmark runs a scripted reconciliation task against the real daemon and filesystem. It checks the balance, assigned owner, restart and idle requests. To compare another built checkout, run `node scripts/bench-fleet.mjs /path/to/checkout`. The offline replay command needs existing live service sessions. It prints aggregate diagnostic counts and does not invoke a model. Timer pairs are independent tests with an unchanged queue. They do not estimate production savings.

---

## 2. AWS Self-Hosted Deployment (EC2 + Docker Compose or ECS + EFS)

### Quickstart on an AWS EC2 Instance (Ubuntu / Amazon Linux)

1. Provision an EC2 instance (e.g. `t4g.medium` or `t3.medium`, 30 GB EBS) behind an ALB or Caddy/Nginx TLS reverse proxy pointing `https://horizon.yourcompany.com` → port `4310` with health check `GET /api/health`.
2. Set your own BYOK environment variables (never commit secrets to git):

```bash
export HORIZON_PUBLIC_URL="https://horizon.yourcompany.com"
export HORIZON_ADMIN_TOKEN="$(openssl rand -hex 24)"
export HORIZON_REQUIRE_AUTH="true"
export HORIZON_REQUIRE_SIGNED_WEBHOOKS="true"
export HORIZON_GITHUB_WEBHOOK_SECRET="$(openssl rand -hex 24)"
export HORIZON_SLACK_WEBHOOK_SECRET="$(openssl rand -hex 24)"

# Optional: native Modal cloud sandboxes (or configure later in Workspace Settings → Sandboxes)
export MODAL_TOKEN_ID="ak-..."
export MODAL_TOKEN_SECRET="as-..."

docker compose up -d --build
```

3. Open `https://horizon.yourcompany.com`, finish one-time org setup, and connect your LLM provider + GitHub/Slack connectors.

### Configuring Live Webhooks (GitHub, Slack, Custom)

In **Workspace Settings → Connectors & team → Webhooks & live events** (or `GET /api/webhooks/config`):

| Source | Endpoint | Signing Header |
| :--- | :--- | :--- |
| GitHub | `POST https://<your-host>/api/webhooks/github` | `X-Hub-Signature-256` (`HMAC-SHA256` with `webhook:github`) |
| Slack | `POST https://<your-host>/api/webhooks/slack` | `X-Slack-Signature` (`v0` HMAC with `webhook:slack`) |
| Generic / Linear / Sentry / PostHog | `POST https://<your-host>/api/webhooks/event` | `X-Horizon-Signature-256` (`HMAC-SHA256` with `webhook:<source>` or `webhook:generic`) |

When live push webhooks arrive for a repo, the local GitHub ETag poller automatically steps aside for that repo so events are never delivered twice.

---

## 3. Pluggable Cloud Sandboxes (Modal, E2B, Daytona, Custom MicroVM API)

All sandbox providers are **BYOK** and configurable directly in **Workspace Settings → Sandboxes** (both when creating a pool and by clicking **Configure** on any existing pool):

- **Modal (Native SDK):** Supply your own `Modal Token ID` (`ak-...`) and `Modal Token Secret` (`as-...`), plus optional `App name`, `Container image`, `GPU profile` (`T4`, `L4`, `A10G`, `A100`), `Region`, `Modal environment`, `Persistent volume prefix`, and `Block outbound internet`. Each crew mounts a persistent Modal Volume at `/workspace`, and `sandbox.fs`, `sandbox.exec`, `sandbox.repoSync`, `sandbox.worktree`, and `sandbox.runCode` run directly inside the remote Modal container with zero host credentials injected.
- **E2B / Daytona / Custom MicroVM API:** Configure API key, custom `baseUrl`, `template` / image, `region`, and optional CPU/memory limits.
- **Local Host Container:** Zero-cost Apple Container, Podman, or Docker with `--network=none --read-only --cap-drop=ALL`.

### Sandbox lifetime and existing volumes

A crew keeps its running sandbox between turns and while waiting for work. There is no background keepalive. **Idle compute may still be billable**, especially on GPU pools. Explicit pause uses provider pause and resume where available. On cloud pools without a pause operation, it releases the compute. An explicit shutdown stops active compute. Local workspace files and mounted Modal volumes survive. Other providers control their own disk retention.

Native Modal uses its [24-hour maximum lifetime](https://modal.com/docs/guide/sandbox-lifecycle) with no additional idle cutoff. On demand, Horizon can reconnect to a running named Modal sandbox or a matching Docker or Podman container. After confirmed expiry it acquires a fresh lease on the same provider. A command that may already have run is never repeated automatically. A failed remote start does not fall back to local execution.

Keep `sandbox-namespace` with your control-plane data directory. Modal volume names now include a hash covering the installation, pool and full crew ID. Earlier builds could mount a shared volume such as `horizon-ws-crew` for several crews. **Review and separate legacy files by owner before migration.** Horizon leaves that volume untouched and mounts a new isolated volume for each crew.

GitHub authentication stays on the host. Public cloud clones can fetch directly. Private cloud checkouts and pinned remote commits transfer a shallow mirror through the sandbox driver, with a 32 MiB archive limit and a 90-second upload budget. The remote image needs Git, tar and base64.

---

## 4. CLI Flags & Environment Variables

| CLI Flag | Environment Variable | Default | Purpose |
| :--- | :--- | :--- | :--- |
| `--host` | `HORIZON_HOST` | `127.0.0.1` | Bind interface (`0.0.0.0` in Docker/AWS) |
| `--port` | `HORIZON_PORT` | `4310` | HTTP + SSE + Workbench port |
| `--data-dir` | `HORIZON_DATA_DIR` | `~/.horizon` | Persistent state, encrypted vault, `org-wiki/`, workspaces |
| `--require-auth` | `HORIZON_REQUIRE_AUTH` | `false` | Require Bearer auth on all API reads & writes |
| `--public-url` | `HORIZON_PUBLIC_URL` | local URL | External HTTPS origin for webhook URLs & invites |
| `--allowed-origins` | `HORIZON_ALLOWED_ORIGINS` | local | Comma-separated CORS allowlist |
| — | `HORIZON_ADMIN_TOKEN` | auto-persisted | Admin Bearer token (persisted in host vault if unset) |
| — | `HORIZON_REQUIRE_SIGNED_WEBHOOKS` | `= requireAuth` | Reject unsigned webhooks (`401`) when no secret is set |
| — | `HORIZON_GITHUB_WEBHOOK_SECRET` | — | Seeds `webhook:github` signing secret on boot |
| — | `HORIZON_SLACK_WEBHOOK_SECRET` | — | Seeds `webhook:slack` signing secret on boot |
| — | `HORIZON_WEBHOOK_SECRET` | — | Seeds `webhook:generic` signing secret on boot |
| — | `HORIZON_GITHUB_REPOS` | — | Optional comma-separated `owner/repo` list for ETag polling |
