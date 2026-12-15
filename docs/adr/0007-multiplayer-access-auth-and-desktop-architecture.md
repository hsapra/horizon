# ADR 0007: Self-Hosted Multiplayer Access, Auth & Decoupled Desktop/Web Architecture

- **Status:** Accepted
- **Scope:** `@horizon/server`, `@horizon/desktop`, `@horizon/workbench`, `@horizon/auth` (planned; package not yet created)

## Context
Horizon runs primarily on a single self-hosted Mac mini (or Linux server) behind an office NAT/router with no static public IP and no dedicated DevOps team. Teammates working remotely or in-office need a dead-simple, secure way to log in, join teams, connect personal connectors, and collaborate from both desktop/browser and Slack/Teams.

## Decision

1. **Zero-Port-Forwarding Org Access (Built Into Onboarding):**
   - During onboarding, the appliance establishes an outbound encrypted ingress tunnel — supporting **Tailscale Serve / Funnel** (private Tailnet or public HTTPS) and **Cloudflare Tunnel** (custom domain HTTPS with zero inbound firewall ports).
   - The Admin receives a canonical org URL (e.g., `https://horizon.company.com`) and can generate **signed, expiring invite links** (`/join/<one-time-token>`) scoped to a role and team.

2. **Frictionless Multiplayer Authentication (Slack-First + Standard SSO/Magic Link):**
   - **Sign in with Slack / MS Teams (Primary Zero-Friction Path):** Because the org binds Slack/Teams during onboarding, teammates can sign into the Workbench with 1 click via Slack OAuth — or click *"Open in Workbench"* directly from any Slack approval card/DM. Horizon links their Slack user ID, email, name, and team groups automatically into their own scoped sub-session.
   - **Additional Auth Providers:** Support Google/Microsoft OIDC, Tailscale identity headers (zero-login on private Tailnet), and passwordless magic links/passkeys.
   - **Role Model:** `Org Admin` (sets up appliance, sandboxes, LLM Proxy, teams) → `Crew Builder` (creates, bootstraps, refines, and shares crews) → `Member` (uses shared crews, clears Inbox items, optionally binds Per-User Personal Connectors strictly inside their own private sub-session).

3. **Decoupled Local Server + Thin Client (Web & Native Desktop Share One UI):**
   - All runtime execution, sandbox orchestration, proxy auth, and provider processes live inside a **headless local server (`apps/server`)** exposing strictly typed Zod HTTP/WebSocket contracts (planned `packages/contracts`; not yet created).
   - **One UI Everywhere:** The exact same React Workbench (`apps/workbench`) runs both inside a **thin native macOS Desktop wrapper (`apps/desktop`)** for the Mac mini admin (powering the guided 5-step onboarding wizard and local hardware/container auto-detection) AND directly in any teammate's browser over HTTPS.
   - **Isolated Provider Adapters:** Model providers and optional local CLI tool adapters live behind isolated planned `packages/provider-*` interfaces (not yet created) so neither the core orchestrator nor the UI ever hardcodes provider quirks.

## Consequences
- Non-technical teammates onboard in seconds via Slack or a single HTTPS invite link without touching routers, VPN configs, or local installs.
- Desktop and Web stay 100% feature-identical with zero duplicated frontend code.
- All code and abstractions are built cleanly from first principles with zero copied third-party code.
