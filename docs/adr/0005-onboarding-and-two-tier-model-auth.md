# ADR 0005: Appliance Onboarding, Two-Tier Model Auth & Deferred Full IoR Entity Graph

- **Status:** Accepted
- **Scope:** `@horizon/cli`, `@horizon/runtime`, `@horizon/workbench`

## Context
Teams adopting an open-source org harness need a sub-5-minute Mac mini setup, clear compliance around LLM provider authentication, and a sharp v0.1 scope that ships rock-solid fundamentals before adding complex multi-SoR graph synchronization.

## Decision

1. **5-Step Appliance Onboarding (planned; `npx horizon onboard --install-daemon` is not yet implemented):**
   - Step 1: Detect Mac mini/Linux hardware, select local `SandboxDriver` (Apple Container → OCI Container), boot embedded Postgres, install `launchd`/`systemd` background service, expose Workbench over LAN/Tailscale.
   - Step 2: Configure **LLM Proxy** model pools and monthly org spend caps.
   - Step 3: Bind Slack/Teams + Org Service Accounts; allow teammates to link Per-User Personal Connectors strictly inside their own scoped sub-sessions.
   - Step 4: Configure first Crew (Responsibilities + Metrics → Bootstrapping Known Unknowns → Refining broad action-space simulation).
   - Step 5: Launch in `shadow`/`propose` → graduate autonomy with live A/B Meta-Loops.

2. **Two-Tier Model Authentication (ToS-Compliant by Design):**
   - **Org Model Pool (24/7 Background Crews & Meta-Loops):** Uses metered API keys (Anthropic, OpenAI, Gemini, OpenRouter, Bedrock/Vertex) and/or **local Apple Silicon Ollama/MLX**. Never routes 24/7 org automation through consumer subscriptions that prohibit third-party automated token drain.
   - **Personal Interactive Auth (Optional, User Sub-Sessions Only):** Supports per-user personal API keys or provider-sanctioned OAuth flows *only* where explicitly permitted by the provider's Terms of Service, clearly badged in UI.

3. **Pragmatic v0.1 Persistence Scope (Defer Full Cross-SoR IoR Entity Graph to Phase 2):**
   - **v0.1 Ships:** Step checkpoints, Transactional Outbox, Global Event Bus log, Crew Workspaces (`scripts/`, `skills/`, `routines/`, `evals/`, `traces/`), Responsibility Metrics, Inbox, and Procedural Memory in Postgres.
   - **Phase 2 Adds:** Full bi-directional Canonical Entity Graph ("Intelligence of Record") projecting and reconciling cross-SoR entities.

## Consequences
- Protects open-source users from account bans and ToS violations while keeping local Apple Silicon models zero-cost.
- Keeps v0.1 focused, shippable, and rock-solid on execution durability, sandboxing, meta-loops, and multiplayer collaboration.
