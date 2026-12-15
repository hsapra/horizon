# Self-Hosted Deployment & AWS Setup

Horizon runs as a single-process Control Plane + Workbench UI (`@horizon/server` + `@horizon/workbench`) with zero mandatory SaaS dependencies, pluggable BYOK cloud sandboxes (Modal, E2B, Daytona, Custom MicroVM API, or local containers), and built-in GitHub/Slack/generic webhook ingestion.

---

## 1. Local Appliance (Mac / Linux — 2 Minutes)

```bash
make setup && make build
node packages/cli/dist/cli.js start --port 4310
```

Or launch the native desktop shell (`make desktop`). On localhost installations without an inbound tunnel, Horizon's built-in **GitHub ETag Event Poller** polls connected repos every 60s using `If-None-Match` (`304 Not Modified` uses zero GitHub rate limit and `$0` LLM cost) and publishes PR merges, review comments, and pushes straight onto the Global Event Bus.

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
