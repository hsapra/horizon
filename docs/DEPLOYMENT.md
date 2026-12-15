# Open-Source Deployment & Internal Onboarding

Horizon deploys out of the box as a single-machine organizational appliance (e.g. an Apple Silicon Mac mini or Linux server) while cleanly separating the control plane from pluggable cloud sandboxes and outbound remote machine daemons.

---

## 1. Distribution Model (Apache 2.0)

- **Core Harness + Workbench + Built-in Local Sandbox + Reference Crew Packs:** 100% open source under **Apache 2.0**.
- **Self-Hosted First:** Zero mandatory SaaS dependencies, zero lock-in to a single LLM provider (works with Anthropic, Gemini, OpenAI, or local Apple Silicon Ollama models).
- **Composable Crew Packs:** Teams can export, fork, and share Crew Packs (`@horizon-crews/revenue`, `@horizon-crews/recruiting`, `@horizon-crews/procurement`, etc.) containing starter responsibilities, metrics, skills, evals, and policy templates.

---

## 2. Three Deployment Topologies

### Tier 1 — Single Mac Mini Org Appliance (Default · 3-Minute Setup)
Ideal for startups and mid-sized teams (5–200 people) wanting 24/7 org-wide crews on silent, low-power (4–7W) local hardware:

```bash
# 1. Build and start Horizon (the interactive onboarding wizard with daemon install is planned, not yet implemented)
npm install && npm run build
npx horizon start

# Planned onboarding wizard will automatically:
#   - Initializes embedded Postgres + pgvector (or connects existing Postgres)
#   - Configures built-in Local Sandbox (Apple Container / Docker with dropped caps)
#   - Connects LLM provider (Claude / Gemini / OpenAI / local Ollama Metal)
#   - Binds Slack / MS Teams / Email & optional Tailscale HTTPS for the Workbench UI
#   - Launches `horizond-control` as a persistent background service

# 2. Verify appliance health
horizon doctor
```

### Tier 2 — Hybrid Appliance + Pluggable External Sandbox Pools
Keep the Control Plane and Intelligence of Record on your Mac mini (or private VPC), and attach external execution pools directly in the Workbench **Sandboxes** tab:

- **Cloud MicroVMs:** Plug in **E2B**, **Modal**, or **Daytona** API credentials to burst heavy or untrusted code execution into ephemeral cloud microVMs.
- **Remote Private Machines (`horizond`, planned):** Run a lightweight outbound daemon on any Linux/macOS server or GPU workstation:
  ```bash
  # Planned: the @horizon/horizond package and `connect` command do not exist yet
  npx @horizon/horizond connect --control-plane https://horizon.internal --pool vpc-analytics --token <pair-token>
  ```
  Because `horizond` dials *outward* over mTLS/WebSocket, **zero inbound firewall ports or SSH tunnels** are required. Builders drag-and-drop crews between the built-in Mac mini sandbox and external pools at any time.

### Tier 3 — Enterprise Self-Hosted Cluster
Deploy the exact same codebase via Docker Compose or Helm with managed Postgres (`pgvector`), NATS JetStream for the Global Event Bus, and Kubernetes/Firecracker sandbox pools.

---

## 3. Internal Team Onboarding Flow

1. **IT / Infra (3 minutes):** Boots Horizon on a Mac mini (or VPC), binds Slack/Teams & Tailscale/SSO, verifies `horizon doctor`.
2. **Crew Builder (30 minutes per crew):**
   - Picks a Crew Pack or defines **Responsibilities → Outcomes → Target Metrics**.
   - Connects **Org Service Accounts** (HubSpot, Linear, NetSuite, Stripe) and assigns a **Sandbox Pool**.
   - Runs **Bootstrapping** (crew mines past threads/SOPs and opens Known Unknowns in the Builder's Inbox).
   - Runs **Refining** (reviews broad simulated scenarios across the action space; corrects both action choice and execution phrasing).
3. **Org Rollout (Zero setup for teammates):**
   - Builder shares the canonical crew with target teams (e.g., Sales, Recruiting, Ops) in `shadow` → `propose` → `guarded` autonomy tiers.
   - Employees immediately collaborate with the crew in Slack, Teams, Email, or Web Studio — optionally linking their **Per-User Personal Connectors** (Gmail/Calendar) inside their own scoped sub-sessions.
   - Teammates clear **Inbox** items; every answer compounds into Procedural Memory, Evals, and Background Meta-Loop optimizations.
