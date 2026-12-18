# Run Horizon on one host

Run one control plane per data directory, with a writable local filesystem that
supports SQLite locking. The same process serves Workbench, the API, events and
the goal scheduler. A second writer will fail to open the database. Keep the
data off shared network filesystems and disable overlapping deployments.

## Local install

Use Git, Make, npm and Node with built-in SQLite (22.13 or later on the 22.x
line, or 23.4+). Run these commands from the repository root.

```sh
make setup
make build
node packages/cli/dist/cli.js start
```

Open `http://127.0.0.1:4310` and complete setup privately. The first successful
setup creates the administrator. An interactive terminal can display a sign-in
link. Treat it as a password. Use `HORIZON_DATA_DIR` to change the default
`~/.horizon`. Protect this directory and run Horizon as a dedicated user.

For [measured goals](../README.md), sign in to an unmanaged Claude CLI
with a Pro or Max subscription as that user. Select Claude CLI in the model
settings. To read Actions
metadata, connect your personal GitHub account with Actions read access.
Additional issue and pull request reads require the corresponding repository
permissions and owner approval. Horizon sends the objective, scoped metadata
and tool results to Claude. The host computes the measurement. Other configured integrations
can contact their own services. This path needs network access and has no
dependency on a Horizon telemetry or control service.

## Optional local report automation

For a local installation with a dedicated Docker engine, an operator can
offer a read-only ranking tool to **new** goal approvals. It requires a local
Unix socket at `/var/run/docker.sock`, a cached Python image without volumes,
GNU timeout and Docker resource controls. The validated image was
`python:3.12-slim` on Linux ARM64. Inspect and trust the exact image first.

```sh
export HORIZON_REPORT_IMAGE="$(docker image inspect --format '{{.Id}}' python:3.12-slim)"
node packages/cli/dist/cli.js start
```

The lead may propose Python to order numeric samples by primary risk, guard
risk and input position. Each invocation gets a disposable, non-root,
read-only container without network, host mounts or credentials. The host
checks the complete order and renders the three highest-risk labels. After
two successful windows the same program can replace a healthy lead check.
This applies only to read-only goals with no ongoing duties or continuations.
The host rechecks every output. Invalid output returns the work to the model.
Unconfirmed cleanup blocks that check and disables the tool for the revision.
Inspect the local Docker engine for leftover `horizon-program-` containers.

To disable the tool, unset `HORIZON_REPORT_IMAGE` and restart. Changing the image
requires new approval. Do not mount a Docker socket in the stock Compose service.

## Running Executor next to Horizon

Horizon can connect to a self-hosted [Executor](https://github.com/UsefulSoftwareCo/executor)
server as a company (`scope: "service"`) or personal (`scope: "personal"`) MCP
connection with `kind: "executor"` and an org MCP URL ending in `/org/<slug>/mcp`.
Run Executor on its own loopback or private port with its own data directory, and
keep its URL private to the Horizon host.

All discovered Executor tools start disabled. The person who connected a personal
Executor (or an org admin for the company Executor) explicitly enables individual
tools that Executor reports as read-only via `/api/organizations/:org/apps/:app/tools/:tool`.
Write tools cannot be enabled because live goals are read-only, and Horizon never
exposes Executor's `execute`, `resume`, or raw `call` tools. Enabled tools join a
goal's catalog at approval time (company only for shared goals; personal then
company for private goals) and are re-verified for scope, enabled state, and
read-only status before every call.

> **Warning on company tokens:** Create the company Executor token (and any company
> connector token) from a dedicated service or bot account with only the access
> shared goals should have. If an admin creates a company token from their own
> personal Executor account, every shared goal in the organization inherits that
> person's apps and permissions.

## Docker Compose

Use a current Docker Engine with Compose. Supply a durable, randomly generated
admin token from your secret manager. This example creates one for a trial.
Keep it available to subsequent Compose commands. Anyone with Docker access
can inspect environment variables and read the volume.

```sh
export HORIZON_ADMIN_TOKEN="$(openssl rand -hex 32)"
docker compose up -d --build --wait
curl -fsS http://127.0.0.1:4310/api/health
docker compose exec -T horizon node packages/cli/dist/cli.js goals
```

Finish setup privately before sharing the host. To sign in again, open
`http://127.0.0.1:4310/#signin=<token>` in a trusted browser using your own
hex token. Keep URLs with tokens out of logs and messages. The image runs as
UID 10001 with the volume `horizon-data` at `/data`. It includes the control plane
and built UI. It does **not** bundle provider CLIs, their login sessions or a
sandbox daemon. Use the local install for subscription-backed goals. In the
stock container, missing credentials leave a visible blocked draft.
Never mount the Docker socket or your personal home directory into the image.

The container smoke test used Linux ARM64, Node 22.24, Docker Engine 29.5.3
and Compose 5.1.4. The control plane, setup, a blocked draft and restore were
tested with 1 CPU and 512 MiB of RAM. Build, live inference, sandboxes and
larger histories need separate sizing. Allow disk for the image and growing
receipts, wiki, workspaces and backups. Monitor free space and volume growth.

## Single-server deployment

A private VM such as a single EC2 instance with encrypted local block storage
can use the same layout. The AWS configuration is a deployment suggestion.
The container check ran locally. Install on persistent storage and use an SSH
tunnel for first setup. Compose publishes only on `127.0.0.1`. Keep port 4310
private. For team access put a TLS reverse proxy on the same host, forward
to the loopback port, allow long-lived unbuffered SSE responses, and omit query
strings and authorization headers from logs. Restrict access at the network
edge. Bootstrap, doctor, and health routes include public information.

| Setting | Behavior |
| --- | --- |
| `HORIZON_PORT` | Local HTTP port or host port for Compose. Defaults to 4310. |
| `HORIZON_ADMIN_TOKEN` | Required by Compose. Local startup can generate and store a token in the host vault. |
| `HORIZON_PUBLIC_URL` | External HTTPS origin for OAuth redirects and invite links. |
| `HORIZON_ALLOWED_ORIGINS` | Comma-separated CORS allowlist. Set the exact browser origin. |

A successful health check
means HTTP is responsive. Check the goal's latest evidence, held usage
and next scheduled check to verify useful work.

## Back up and restore

Stop the writer before copying the **entire** data directory. Compose allows
155 seconds for graceful shutdown. For a local install send SIGTERM or Ctrl-C
and wait for exit. Keep the database and any journals, workspace files,
`vault.enc` and `vault.key` together. Encrypt the archive at rest. Preserve
external configuration and the image or source revision separately.

```sh
umask 077
backup="$HOME/horizon-$(date -u +%Y%m%dT%H%M%SZ).tar"
docker compose stop horizon
docker compose run --rm --no-deps -T horizon tar -C /data -cf - . > "$backup"
shasum -a 256 "$backup" > "$backup.sha256"
```

Keep the original writer stopped. Restore to a fresh project with an empty
volume. Use the matching source revision and the same environment. Isolate
egress and incoming traffic while checking an old backup. An older snapshot
can lack records of external actions that already happened.

```sh
shasum -a 256 -c "$backup.sha256"
export COMPOSE_PROJECT_NAME=horizon-restore
docker compose build horizon
docker compose run --rm --no-deps -T horizon sh -ec \
  'test -z "$(ls -A /data)" && tar -C /data -xf -' < "$backup"
docker compose up -d --wait
docker compose exec -T horizon node packages/cli/dist/cli.js goals
```

Check the organization, existing login, approved revisions, history and
outstanding operations. Reconcile uncertain effects against provider records
before restoring connectivity. Unknown charges stay reserved. Never delete
receipts to force a retry.

For an upgrade, take a stopped backup, retain the prior image and deploy the
new build with the same project and volume. If startup reports a locked
database, locate the other writer. For a vault, workspace, schema version
or integrity error, keep the failed volume intact and restore a known-good
snapshot. For rollback pair the previous build with its matching backup.
Older releases do not resume measured goals. Avoid `docker compose down -v`
on a data-bearing installation.

## Reconcile a missing inference charge

Stop the service. As the account that owns the data directory, inspect the
unresolved operations in `goals-v2.sqlite` using a read-only SQLite client.

```sql
SELECT g.owner, o.goal, o.key, o.inputHash
FROM operations o JOIN goals g ON g.id = o.goal
WHERE o.status = 'unknown' AND o.capability = 'model.inference.v1';
```

Independently match the provider charge to that exact request. Use the
original Claude CLI result if available. When the reply was lost, an
operator may instead attest a verified usage record with only
`actualCostUsd`, `inputTokens`, `outputTokens` and `evidenceRef`. The last field
is `sha256:` followed by the lowercase SHA-256 digest of the unique provider
charge identifier. Use the original result UUID when available so the same
bill cannot settle a second reservation. Never estimate an unknown charge.
Free scheduled measurements continue while paid work is blocked.
The command below is an operator attestation. A result
UUID deduplicates a bill but does not authenticate it. If attribution is
uncertain, leave the reservation held. Use operator-owned regular files
without group or public write access.

```sh
node packages/cli/dist/cli.js goal "$GOAL_ID" reconcile \
  --owner "$OWNER" --key "$KEY" --input-hash "$INPUT_HASH" \
  --attest-claude-receipt "$RECEIPT" --data-dir "$HORIZON_DATA_DIR"
```

Check the returned spend, held amount and state before restarting. This
records the full cost, even on overrun. It never supplies an answer, repeats
the operation or schedules work. The last resolved liability can finish
cancellation. For an active goal, review the blocker and request a fresh
check when appropriate. This command cannot resolve an unknown write.
