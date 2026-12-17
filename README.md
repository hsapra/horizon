<p align="center">
  <img src="./apps/workbench/src/assets/logos/horizon-mark.png" alt="Horizon Logo" width="84" />
</p>

<h1 align="center">Horizon</h1>

<p align="center">
  <strong>An open-source, multiplayer harness for persistent, self-improving crews and crewmates.</strong>
</p>

<p align="center">
  Turn a Mac mini, laptop, or self-hosted Linux/AWS box into a 24/7 organizational AI appliance — combining persistent agent fleets, autonomous <code>$0</code> crew-authored software, a workspace Command Chat, role-aware human Inbox approvals, pluggable zero-secret sandboxes, and multi-day replay-gated Meta-Loops.
</p>

<p align="center">
  <a href="#visual-tour">Visual Tour</a> ·
  <a href="#intro-to-crews--crewmates">Crews &amp; Crewmates</a> ·
  <a href="#how-crewmates-improve-over-time">Self-Improvement</a> ·
  <a href="#crews-you-can-kick-off">Crew Ideas</a> ·
  <a href="#setup-guide">Setup Guide</a> ·
  <a href="#system-architecture">Architecture</a>
</p>

---

![Horizon Workbench — Command Chat in Coastal Sea](./docs/assets/workbench-chat-sea.png)

## Visual Tour

Horizon Workbench pairs a calm, high-contrast desktop interface with toggleable right-weighted watercolor canvases (**Coastal Sea**, **Golden Autumn**, or **Clean White**) and a first-class **Command Chat (`⌘J`)** that inspects live runs and executes validated workspace actions directly.

| Command Chat (`⌘J`) — Golden Autumn | Crews Board — Coastal Sea |
| :---: | :---: |
| ![Command Chat — Golden Autumn](./docs/assets/workbench-chat-autumn.png) | ![Crews Board — Coastal Sea](./docs/assets/workbench-crews-sea.png) |
| **Workspace Settings, Appearance & Org/Personal Connectors** | **Live Horizontal Delegation Flow & Execution Traces** |
| ![Workspace Settings & Connectors](./docs/assets/workbench-settings-autumn.png) | ![Live Horizontal Delegation Flow](./docs/assets/workbench-delegation-flow.png) |

---

## Intro to Crews & Crewmates

Most AI tools treat work as disconnected chat sessions that forget context every time a thread closes. Horizon models work the way a real organization operates: **persistent crews** own ongoing objectives, **persistent crewmates** accumulate craft memory and build reusable software, and **human teammates** steer and approve high-impact actions cleanly from one shared Inbox or Command Chat.

### What is a Crew?

A **Crew** is a durable, goal-driven team owning a continuous responsibility (for example: *triaging production regressions*, *monitoring open pull requests and shipping fixes*, *qualifying inbound leads*, or *identifying repetitive operational bottlenecks*).

Every crew maintains authoritative, git-auditable state on disk that survives across runs:

```text
crews/<crew-slug>/
├── fleet.json          # Persistent crewmates (roles, tiers, routes, tool scopes) & $0 FleetPrograms
├── BACKLOG.json        # Durable WorkItems surviving across sessions (Discovered → Completed)
├── PLAN.md             # Current multi-step operating plan & next milestones
├── MEMORY.md           # Authoritative institutional findings & active decisions
├── OUTCOMES.jsonl      # Verified real-world outcomes & human feedback
├── agents/             # Per-crewmate system specs (<role>.md) evolved by Meta-Loops
├── skills/             # Focused domain playbooks distilled from feedback & winning runs
├── routines/           # Repeatable multi-step operating procedures
├── software/           # Autonomous $0 Python FleetPrograms running without waking an LLM
├── evals/              # Runnable Python regression checks guarding future upgrades
└── memory/
    ├── agents/         # Per-crewmate craft memory (survives across sessions)
    └── entities/       # Per-entity continuity threads (PR #14, customer X, ticket Y)
```

Work inside a crew advances through a persistent lifecycle (`Discovered → Investigating → Ready → Executing → Verifying → Delivered → Measuring outcome → Completed`), rather than restarting from scratch on every timer tick.

### What are Crewmates?

Each crew runs a **dual-plane hybrid team** defined in `fleet.json`:

1. **Persistent AI Crewmates (`agents/<id>.md`)**
   - Named specialists (e.g., *Lead Orchestrator*, *Investigator*, *Implementer*, *Independent Verifier*) with explicit responsibilities, bound skills, attenuated tool permissions, and model tiers (`lead`, `specialist`, `fast`).
   - Instead of spawning anonymous amnesiac workers on every event, crewmates keep durable craft notes (`memory/agents/<id>.md`) and per-entity history (`entities/<key>.md`) so a follow-up PR comment or customer reply days later wakes up with full context.
   - Multi-depth delegation runs through `FleetKernel`, which enforces max delegation depth, concurrency bounds, non-blocking async worker pools, and atomic budget carving.
2. **Autonomous `$0` Crew Software (`software/*.py` / `scripts/*.py`)**
   - Crewmates (and background Meta-Loops) convert repetitive polling, log filtering, metric computation, and health checks into deterministic Python **FleetPrograms**.
   - Programs run independently on schedules or events inside zero-secret sandboxes via `horizon_rpc`, completing routine quiet checks at **`$0` LLM cost** and waking an AI crewmate *only* when judgment is genuinely required (`{"status": "needs_judgment"}`).
3. **Human Teammates & Multiplayer Governance**
   - Teammates interact with crews through **Command Chat (`⌘J`)** (`Inspect`, `Guide`, or `Configure` modes), the **Inbox** (approvals, questions, and Meta-Loop diffs with `j`/`k` triage), **Slack / Microsoft Teams**, and the git-versioned **Org Wiki**.
   - Every crew has one reversible header state (**Active** / **Dry run** / **Paused**), an explicit autonomy tier (**Shadow → Propose → Guarded → Autonomous**), daily spend caps, and plain-English guardrails enforced synchronously by the Action Firewall.

---

## How Crewmates Improve Over Time

Horizon crews do not stay static after day one, and they **never** blindly overwrite live production instructions. Every crew matures through five stages:

| Stage | How the Crew Operates |
| :--- | :--- |
| **1. Exploration** | Crewmates inspect connected repos, metrics, tickets, and docs to map real workflows, establish baselines, and populate `BACKLOG.json`. |
| **2. Tool Building** | Crewmates author reusable scripts and queries inside their sandbox so they stop recomputing the same joins and checks from scratch. |
| **3. `$0` Automation** | Background Meta-Loops distill recurring polling and verification loops into scheduled `$0` Python `FleetProgram`s that only escalate exceptions. |
| **4. Exception Handling** | AI crewmates concentrate their token budget on ambiguity, complex implementations, and novel failures while deterministic code handles routine checks. |
| **5. Meta-Harness Evolution** | Meta-Loops continuously refine the crew's `fleet.json` topology, specialist prompts, skills, routines, regression evals, and `$0` programs through replay-gated upgrades. |

### The Closed-Loop Self-Improvement Pipeline

```mermaid
flowchart LR
    Exec["1. Recordable Execution\n(TraceEvents + OUTCOMES.jsonl\n+ Inbox Feedback)"]
    Score["2. 3-Axis Scoring\n(Execution · Delivery · Objective)"]
    Meta["3. Meta-Agent Synthesis\n(fleet.json · agents/ · skills/\nroutines/ · software/ · evals/)"]
    Sim["4. Paired Multi-Day Replay\nControl (vN) vs Candidate (vN+1)\nin CounterfactualWorld + Director"]
    Gate["5. Promotion Gate\n(Target Gain · 0 Guard Regression\n0-Tool Guard · Holdout Calibration)"]
    Prod["6. Safe Promote or Inbox\n(+ 1-Click Rollback)"]
    Watch["7. Post-Promote\nReality Watchdog\n(Auto-Revert + Golden Case)"]

    Exec --> Score --> Meta --> Sim --> Gate
    Gate -- "Verified Safe Patch" --> Prod
    Gate -- "Policy / Write Expansion / Low Confidence" --> Inbox["Human Inbox Approval"]
    Prod --> Watch
    Watch -- "Live Regression Detected" --> Exec
```

- **Honest 3-Axis Scoring:** Horizon separates *Execution* (did tools run cleanly?), *Delivery* (was a PR, message, or artifact independently verified?), and *Objective* (did real-world KPIs or human feedback improve?) so busywork is never rewarded as success.
- **Full Meta-Harness Surface:** Background Meta-Agents inspect forensic trace dossiers and can propose versioned patches across **all six surfaces**: `fleet.json` architecture (adding, splitting, merging, re-tiering, or retiring crewmates), `agents/*.md` specs, `skills/*.md`, `routines/*.md`, runnable `evals/*.py` guards, and autonomous `$0` `software/*.py` programs.
- **Multi-Day Stateful Counterfactual Simulation:** Before promoting a change, Horizon runs a **paired Control (`vN`) vs Candidate (`vN+1`)** experiment in isolated per-trial virtual workspaces (`PLAN.md`, `MEMORY.md`, `BACKLOG.json`, `memory/agents/*.md`):
  - A **4-tier stateful per-tool simulator** grounds Day 1 reads in exact recorded cassettes, simulates writes into a virtual overlay, and reflects Day 1 writes and Day 2+ events in subsequent reads.
  - A separate **Director Agent (`WorldScheduler`)** schedules reactive follow-ups and shared exogenous multi-day events while fast-forwarding the virtual clock across days (keeping Ed25519 capability JWT expiry strictly on real wall-clock time).
  - Personal-scope recordings (`scope: "personal"`) are excluded from background Meta-Loops by default.
- **Strict Safety & Auto-Rollback:** Any patch that expands write permissions, alters hard guardrails/budgets, or triggers a zero-tool regression is blocked from auto-promotion and routed to your Inbox (or rejected). After promotion, the **Reality Watchdog** monitors live sessions, automatically rolls back if live outcomes regress, and pins the failure as a permanent golden regression test for all future Meta-Loops.

---

## Crews You Can Kick Off

Create any crew in plain English via **+ New crew** in the Workbench (a conversational drafting chat, never a rigid form) or via `horizon create "..."`. Here are proven starting points across teams:

| Domain | Example Crew Brief | Typical Connectors | What Evolves Over Time |
| :--- | :--- | :--- | :--- |
| **Engineering & Code Quality** | *"Continuously audit our repo for security gaps, stale docs, and untested edge cases; verify fixes with `make check` and open small reviewable PRs."* | GitHub, Local/Cloud Sandbox, Slack | Persistent Auditor + Implementer + Independent Verifier crewmates; `$0` PR/CI watchdogs; `evals/` guards |
| **Incident & Bug Triage** | *"Watch Sentry for new production exceptions, correlate stack traces against recent commits, draft root-cause briefs, and ask in Inbox before opening hotfix PRs."* | Sentry, GitHub, Datadog, Slack | `$0` exception deduplicator + stack-trace fetcher; specialist Root-Cause Investigator |
| **Operations & Workflow Discovery** | *"Inspect PostHog funnels and support tickets to spot recurring manual operator tasks, validate whether existing automation covers them, and propose high-leverage fixes."* | PostHog, GitHub, Slack, MCP | Persistent Opportunity Backlog (`BACKLOG.json`); `$0` metric collector & impact monitor |
| **Customer Support & Triage** | *"Triage incoming P1 enterprise tickets across Slack and Linear within 48h, draft grounded replies from the Org Wiki, and never close a P1 without owner sign-off."* | Slack, Linear (MCP), Org Wiki, Resend | Customer-specific entity memory (`entities/`); distilled reply playbooks (`skills/`) |
| **Sales & Lead Routing** | *"Enrich and score new HubSpot inbound leads, route qualified accounts to the right owner in Slack, and never quote custom pricing without Inbox approval."* | HubSpot, Slack, Notion, Google Workspace | Deterministic `$0` lead scorer + CRM deduplicator; refined outreach skills |
| **Finance & Billing Ops** | *"Monitor Stripe subscriptions and failed invoices daily, detect anomalous spend drops or churn risk, and escalate recovery drafts to the finance lead."* | Stripe, Slack, Resend, Airtable | `$0` daily Stripe anomaly detector waking an analyst only on real anomalies |
| **Knowledge & Docs Hygiene** | *"Keep Notion specs, runbooks, and `org-wiki/` synchronized with merged PRs and Slack decisions, routing major rewrites to owners for approval."* | GitHub, Notion, Slack, Org Wiki | Persistent Doc Steward crewmate + `$0` drift scanner |
| **Personal Chief of Staff** | *"Triage my connected Gmail and Google Calendar each morning, flag urgent threads and scheduling conflicts, and draft replies strictly inside my personal session."* | Personal Google Workspace (Gmail, Calendar, Drive) | Private per-user scoped session (strictly isolated from org memory & background Meta-Loops) |

---

## Setup Guide

Horizon runs identically on a personal laptop, an always-on Mac mini, or a self-hosted cloud server with zero mandatory external SaaS dependencies.

### Prerequisites

- **Node.js 22+** and **npm**
- **git**
- *Optional (recommended for local sandboxes):* **Docker**, **Podman**, or macOS **Apple Container**
- *Optional (instant GitHub setup):* Authenticated **GitHub CLI (`gh`)**
- *Optional (100% local models):* **Ollama** running on `127.0.0.1:11434`

### Option 1 — Local Desktop App (Fastest for macOS / Linux)

```bash
git clone https://github.com/hsapra/horizon.git
cd horizon

make doctor   # Verify Node 22+, npm, git
make setup    # Install workspace dependencies
make desktop  # Build everything and launch the native Horizon desktop app
```

The desktop app automatically manages the local Control Plane daemon on `http://127.0.0.1:4310`, persists data under your app data directory, and shows live crew status in the menu bar.

### Option 2 — Headless Single-Host Appliance (Web UI + CLI)

Great for running 24/7 on a Mac mini, home server, or Linux VM:

```bash
make setup
make build

# Serves Control Plane API, SSE stream, Always-On Daemon & Workbench UI on one port
node packages/cli/dist/cli.js start --port 4310
```

Open `http://127.0.0.1:4310` in your browser. (For frontend hot-reload during development, run `make dev` to serve Workbench on `http://localhost:5173`.)

### Option 3 — First-Run Workspace Setup (`#setup`)

On first launch, Horizon walks you through a 3-minute setup (accessible anytime later under **Workspace settings**):

1. **Connect a Model Provider (`Workspace settings → Models`)**
   - **API keys:** Anthropic, OpenAI, Google Gemini, or OpenRouter (encrypted in the local host secret vault — never exposed to sandboxes).
   - **Existing CLI logins:** Reuse local `claude` or `codex` CLI authentication with zero extra API billing setup.
   - **Local models:** Point at **Ollama** for fully offline execution.
2. **Configure a Sandbox Pool (`Workspace settings → Sandboxes`)**
   - **Local Host Container (`$0`):** Runs with `--network=none --read-only --cap-drop=ALL`. Build the batteries-included container image (Node 22, Python 3.12, Chromium, Xvfb) with:
     ```bash
     make sandbox-image
     ```
   - **BYOK Cloud Sandboxes:** Plug in **Modal** (native SDK with persistent volumes & optional GPUs), **E2B**, **Daytona**, or any **Custom HTTP MicroVM API** directly from the Sandboxes UI. See [Sandbox Plugin Guide](./docs/SANDBOX_PLUGINS.md).
3. **Connect Organization vs Personal Tools (`Workspace settings → Connectors & team`)**
   - **Organization connectors (`service` scope):** Shared workspace credentials used by crews with permission — **GitHub** (1-click `gh` CLI reuse or PAT + automatic 0-cost ETag polling on localhost), **Slack**, **Microsoft Teams**, **Sentry**, **Datadog**, **PostHog**, **Notion**, **Airtable**, **HubSpot**, **Stripe**, **Resend**, plus **Custom MCP Servers** (every MCP write tool defaults safely to *Ask Inbox* until allowed).
   - **Personal connectors (`personal` scope):** Private per-user **Google Workspace** OAuth 2.0 connections (**Gmail**, **Google Calendar**, **Google Drive**) supporting **multiple accounts per person**, scoped strictly to your own sub-session.
4. **Invite Teammates & Share Access**
   - Expose your local appliance safely to teammates via **Tailscale Serve** or **Cloudflare Tunnel**, or deploy on AWS.
   - Invite teammates via `#join` links with role-based access (**Org Admin**, **Crew Builder**, **Operator**, **Reviewer**) and team-scoped crew ownership.
5. **Kick Off Your First Crew & Drive Everything via Command Chat (`⌘J`)**
   - Click **+ New crew**, describe the goal in plain English, and start in **Dry run** or **Guarded** mode.
   - Press **`⌘J`** anytime to open **Command Chat** — ask exactly what any crew is doing (live steps, delegated workers, recent tool calls, `BACKLOG.json`, spend vs caps) in **Inspect** mode, or switch to **Guide** / **Configure** to send live nudges, change budgets/guardrails/status, trigger runs or Meta-Loops, resolve Inbox items, or update org settings directly with inline execution receipts.

### Option 4 — Self-Hosted Production Deployment (AWS / Docker Compose)

Deploy Horizon behind HTTPS with Bearer authentication, HMAC-signed live webhooks (GitHub, Slack, Linear/Sentry/PostHog), and BYOK cloud sandboxes (Modal/E2B):

```bash
export HORIZON_PUBLIC_URL="https://horizon.yourcompany.com"
export HORIZON_ADMIN_TOKEN="$(openssl rand -hex 24)"
export HORIZON_REQUIRE_AUTH="true"
export HORIZON_REQUIRE_SIGNED_WEBHOOKS="true"
export HORIZON_GITHUB_WEBHOOK_SECRET="$(openssl rand -hex 24)"
export HORIZON_SLACK_WEBHOOK_SECRET="$(openssl rand -hex 24)"

# Optional BYOK Modal cloud sandboxes
export MODAL_TOKEN_ID="ak-..."
export MODAL_TOKEN_SECRET="as-..."

docker compose up -d --build
```

For full EC2/ECS/TLS setup, webhook signing headers, and every CLI flag & environment variable, see **[Self-Hosted Deployment & AWS Setup](./docs/DEPLOYMENT.md)**.

---

## CLI Quick Reference

```bash
# Check local Node 22+, sandbox driver, and Ollama status
node packages/cli/dist/cli.js doctor

# Start the Control Plane + built Workbench UI
node packages/cli/dist/cli.js start --port 4310 --data-dir ~/.horizon

# Start with Bearer auth and a public HTTPS webhook URL
node packages/cli/dist/cli.js start --host 0.0.0.0 --port 4310 --require-auth --public-url https://horizon.yourcompany.com

# Bootstrap & simulate a new crew from plain English
node packages/cli/dist/cli.js create "Triage enterprise P1 issues across Slack and GitHub within 48h, never closing a P1 without VP Product sign-off." --days 14

# Run the local dynamic-fleet engineering crew demo
node packages/cli/dist/cli.js demo --local
```

---

## System Architecture

```mermaid
flowchart TD
    subgraph Surfaces["Org Multiplayer Surfaces (Role-Aware)"]
        Web["Horizon Workbench (Desktop & Web · Command Chat ⌘J)"]
        Chat["Slack / MS Teams / Personal Google Workspace"]
        CLI["Horizon CLI (doctor · start · create · demo)"]
    end

    subgraph ControlPlane["Horizon Control Plane (Single-Host Appliance)"]
        Bus["Global Event Bus (Typed, Replayable, ACL-Enforced)"]
        Orch["Durable Crew Runtime, WorkItem Backlog & FleetKernel"]
        Proxy["Fail-Closed RPC & LLM Proxy (Host Secret Vault + Ed25519 JWTs)"]
        Inbox["Human Inbox (Approvals, Questions, Meta-Loop Reviews)"]
        Wiki["Git-Versioned Org LLM Wiki (Frontmatter RBAC)"]
    end

    subgraph Meta["Multi-Day Replay Simulation & Meta-Loops (ADR 0004)"]
        World["CounterfactualWorld (4-Tier Stateful Tool Mock + Director Scheduler)"]
        Gate["Paired Control-Arm Promotion Gate & Holdout Calibration"]
        Watchdog["Post-Promote Reality Watchdog (Auto-Revert + Golden Pinning)"]
    end

    subgraph Sandboxes["Zero-Secret Plug-and-Play Sandboxes"]
        LocalSB["Local Container (Apple Container / Podman / Docker)"]
        CloudSB["Cloud Sandboxes (Modal · E2B · Daytona · Custom MicroVM API)"]
        RemoteSB["Outbound Remote Runner (Zero Inbound Ports)"]
    end

    Surfaces <--> Orch
    Surfaces <--> Inbox
    Orch <--> Proxy
    Orch <--> Wiki
    Orch <--> Bus
    Proxy <--> Sandboxes
    Proxy --> World
    World --> Gate
    Gate -- "Verified Safe Upgrade" --> Orch
    Gate -- "Hard Policy / Write Expansion" --> Inbox
    Watchdog --> Orch
```

### Repository Map

```text
horizon/
├── packages/
│   ├── core/          # Runtime-agnostic domain models, replay contracts, promotion gate & pure state transitions
│   ├── proxy/         # Fail-closed RPC & LLM proxy, Ed25519 capability JWTs, secret vault, OAuth & connectors
│   ├── runtime/       # Durable step checkpoints, transactional outbox, per-entity mailbox, GoalReconciler, FleetKernel
│   ├── sandbox/       # Local container drivers, pluggable SandboxProviderRegistry (Modal, E2B, Daytona, HTTP), Python SDK
│   ├── bus/           # Monotonic replayable Global Event Bus & inter-crew delegation contracts
│   ├── wiki/          # Git-versioned Markdown Org LLM Wiki with deterministic frontmatter RBAC
│   ├── meta/          # CounterfactualWorld, Director WorldScheduler, paired control-arm replay & holdout calibration
│   └── cli/           # Horizon CLI (doctor, start, create, demo)
├── apps/
│   ├── server/        # Headless Control Plane HTTP + SSE server, Command Chat, daemon, Meta-Loops & webhooks
│   ├── desktop/       # Native Electron desktop shell (auto-daemon, menu bar summary, macOS Dock icon)
│   └── workbench/     # React 19 + Vite + Tailwind v4 Workbench UI
└── docs/              # Architecture specs, ADRs, deployment & sandbox plugin guides
```

### Development & Verification

Before opening a pull request, run the full local CI verification gate:

```bash
make check     # Biome lint + strict tsc across all 11 workspaces + Vitest + production build
make lint-fix  # Auto-fix safe Biome lint & formatting issues
```

---

## Documentation

- [System Architecture & Core Primitives](./docs/ARCHITECTURE.md)
- [Self-Hosted Deployment & AWS Setup](./docs/DEPLOYMENT.md)
- [Writing a Sandbox Provider Plugin](./docs/SANDBOX_PLUGINS.md)
- [Architecture Decision Records (`docs/adr/`)](./docs/adr/README.md)
- [Engineering & Agent Contract (`AGENTS.md`)](./AGENTS.md)
- [Security Policy](./SECURITY.md)
- [Contributing Guide](./CONTRIBUTING.md)

## License

Licensed under the [Apache License 2.0](./LICENSE).
