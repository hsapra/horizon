# Horizon

**An open-source, multiplayer harness for persistent, self-improving crews built on an Intelligence of Record.**

Horizon turns a single Mac mini (or Linux server) into a 24/7 organizational AI appliance — combining a **3-minute single-host local setup** with a **separated control plane and pluggable sandbox pools**. Crews orchestrate delegate-first multi-depth agent fleets (`Lead → Managers → Specialists → Verifiers`), write and run their own deterministic code (`scripts/`, `skills/`, `routines/`, `evals/`), share a typed **Global Event Bus** and git-versioned **Org LLM Wiki**, coordinate safely through a human Inbox, and continuously optimize themselves via replay-gated **Meta-Loops**.

![Horizon Workbench — Live Horizontal Delegation Flow & Filtered Execution Traces](./docs/assets/workbench-delegation-flow.png)

---

## Quickstart

```bash
make doctor   # Verify Node 22+, npm, git
make setup    # Install workspace dependencies
make build    # Build all packages and the Workbench UI

# Single-command local appliance (API + Workbench UI on http://127.0.0.1:4310)
node packages/cli/dist/cli.js start --port 4310

# Or launch the native Electron desktop app (auto-manages the local daemon)
make desktop

# Or run frontend hot-reload dev server on http://localhost:5173
make dev

# Create & simulate any crew from plain English (auto-world + closed Meta-Loop)
node packages/cli/dist/cli.js create "Triage enterprise P1 issues across Slack and GitHub within 48h, never closing a P1 without VP Product sign-off." --days 14

# Run the live dynamic-fleet engineering crew demo locally
node packages/cli/dist/cli.js demo --local

# Full CI verification (Biome lint + strict tsc + Vitest + production build)
make check
```

---

## System Architecture

```mermaid
flowchart TD
    subgraph Surfaces["Org Multiplayer Surfaces (Role-Aware)"]
        Web["Horizon Workbench (Web & Desktop)"]
        Chat["Slack / MS Teams / Email"]
        CLI["Horizon CLI (doctor, start, create, demo)"]
    end

    subgraph ControlPlane["Horizon Control Plane (Single Host Appliance)"]
        Bus["Global Event Bus (Typed, Replayable, ACL-Enforced)"]
        Orch["Durable Crew Orchestrator & FleetKernel"]
        Proxy["Fail-Closed RPC & LLM Proxy (Host Secret Vault + TraceEvent Recorder)"]
        Inbox["Human-Directed Inbox (Approvals, Questions, Meta Patches)"]
        Wiki["Git-Versioned Org LLM Wiki (Frontmatter RBAC)"]
    end

    subgraph Meta["Replay Simulation & Meta-Loops (ADR 0004)"]
        World["CounterfactualWorld (4-Tier Per-Tool Mock + Separate WorldScheduler)"]
        Gate["Control-Arm N-Trial Promotion Gate & Mock Holdout Calibration"]
        Watchdog["Post-Promote Reality Watchdog (Auto-Revert + Golden Pinning)"]
    end

    subgraph Sandboxes["Plug-and-Play Sandbox Providers"]
        LocalSB["Local Host Container (Apple Container / Podman / Docker)"]
        CloudSB["Cloud MicroVMs (E2B / Daytona / Modal / Custom HTTP MicroVM API)"]
        RemoteSB["Private Remote Runner (Outbound-Only, Zero Inbound Ports)"]
    end

    Surfaces <--> Orch
    Surfaces <--> Inbox
    Orch <--> Proxy
    Orch <--> Wiki
    Orch <--> Bus
    Proxy <--> Sandboxes
    Proxy --> World
    World --> Gate
    Gate -- "Safe Patch" --> Orch
    Gate -- "Hard Policy / Low Confidence" --> Inbox
    Watchdog --> Orch
```

---

## Key Capabilities

- **Self-Authoring Hybrid Crews:** Every crew combines `$0` deterministic `scripts/` and `routines/` with bounded AI agent fleets (`FleetKernel` enforcing max depth, concurrency, tool attenuation, and atomic budget carving).
- **Replay-Based Simulation & Control-Arm Promotion Gate:** Every tool call and inbound event flows through one recordable `TraceEvent` layer. Background Meta-Agents propose versioned patches, mine target + guard cases from service-scope history, replay candidate vs. unpatched control arm across `N` trials in a lazily built 4-tier mock world, and block any real guard regression or anti-gaming spike before promotion.
- **Zero-Secret Plug-and-Play Sandboxes:** Sandboxes receive zero host secrets and zero unrestricted internet, communicating strictly over short-lived Ed25519 capability JWTs. Add new cloud or on-prem sandbox providers in one small plugin file ([Sandbox Plugin Guide](./docs/SANDBOX_PLUGINS.md)).
- **Multiplayer-First Isolation:** Org **Service Accounts** run shared background work while **Per-User Personal Connectors** stay scoped to private sub-sessions and are excluded from background replay corpora by default.

---

## Documentation

- [System Architecture & Core Primitives](./docs/ARCHITECTURE.md)
- [Architecture Decision Records (`docs/adr/`)](./docs/adr/README.md)
- [Deployment & Onboarding Guide](./docs/DEPLOYMENT.md)
- [Writing a Sandbox Provider Plugin](./docs/SANDBOX_PLUGINS.md)
- [Security Policy](./SECURITY.md)
- [Engineering & Agent Contract (`AGENTS.md`)](./AGENTS.md)
- [Contributing Guide](./CONTRIBUTING.md)

## License

Licensed under the [Apache License 2.0](./LICENSE).
