# ADR 0002: Polyglot Sandboxes (Apple Container + OCI), Capability RPC Proxy & LLM Proxy

- **Status:** Accepted
- **Scope:** `@horizon/sandbox`, `@horizon/policy` (planned; not yet created), `@horizon/runtime`

## Context
Horizon crews author and execute their own deterministic `scripts/` and `routines/` in **any language** (especially **Python**, TypeScript, and Bash). Running crew-authored code directly on the host Mac mini or giving sandboxes direct internet access and raw API keys would allow buggy or prompt-injected scripts to bypass Horizon's Action Firewall, pollute host dependencies, exceed spend budgets, or leak credentials.

## Decision

1. **Unified `SandboxDriver` Interface with Dual Local Defaults:**
   - Define one minimal driver interface (`start`, `exec`, `stop`) consuming standard OCI Linux images (preloaded with Python 3.12 + `uv`, Node 22, and `git`).
   - **Auto-detection priority on Mac mini:**
     1. **Apple Native Linux Containers (`Virtualization.framework`)** when available on Apple Silicon macOS — dedicated hardware microVM per sandbox (~80MB RAM, zero Docker daemon bloat).
     2. **Standard OCI Containers (Colima / Podman / OrbStack / Docker)** with `--network=none --read-only --cap-drop=ALL` and memory/CPU cgroup limits — works identically across macOS and Linux.
   - **External Scale-Out Pools:** Pluggable cloud microVMs (**E2B**, **Modal**, **Daytona**) and outbound-only private runners (`horizond`, planned, over mTLS/WebSocket with zero inbound ports).
   - Configured once at **Org Workspace Setup / Settings** so every crew inherits the org default automatically (with optional per-crew override under advanced crew settings).

2. **Host-Level Fail-Closed RPC & Credential Proxy (Zero Secrets / Zero Direct Network in Sandbox):**
   - Sandboxes receive **zero static API keys, OAuth tokens, or `.env` secrets** and **zero unrestricted outbound internet**.
   - The Control Plane exposes a single host-side proxy over a mounted Unix domain socket (or local mTLS endpoint).
   - **Fail-Closed Egress:** If a tool, domain, or credential lookup is not explicitly permitted for the calling run, the proxy rejects the request immediately — never falling back to open egress.
   - **Host-Side Credential Injection:** Upstream `Authorization` headers and provider keys are injected strictly on the host immediately before forwarding upstream; responses are sanitized before returning to the sandbox.
   - **Streaming Binary Transfer:** Dedicated streaming upload/download endpoints (with size and MIME caps) handle PDFs, CSVs, and attachments without forcing binary payloads through JSON-RPC or handing raw object-store keys to the sandbox.

3. **Short-Lived Signed Capability Tokens, Single-Flight Refresh & Dual Auth Modes:**
   - Each sandbox run receives a **short-lived (15-minute) signed capability JWT** plus a revocable refresh handle.
   - Immutable signed claims include `{ crewId, responsibilityId, runId, authMode, userId?, allowedTools, budgetCapUsd }`. The host proxy **never trusts caller-supplied attribution headers** — it reads identity and limits strictly from the verified JWT.
   - The in-sandbox thin client (Python / TypeScript / CLI) implements **single-flight token refresh** on `401` so concurrent requests during long-running turns coalesce into a single refresh without dropping work, while revoking `runId` on the host terminates access immediately on cancellation or policy breach.
   - **Dual Auth Modes:**
     - `service-only` (autonomous background runs): proxy may only inject Org Service Account credentials.
     - `user-scoped` (interactive sub-session with `userId`): proxy may also inject that specific user's Personal Connector credentials and tags outputs as user-scoped for privacy boundary enforcement.

4. **Control-Plane LLM Proxy with Mid-Turn Hard Budgets:**
   - Every LLM call — from orchestrator loops, sub-agents, or scripts running inside a sandbox — routes through the host **LLM Proxy** using the same capability JWT.
   - Tracks cumulative token and dollar spend per `runId` and `crewId` in real time, **hard-stopping runaway loops mid-turn** if `budgetCapUsd` is exceeded.
   - Records structured `(model, tool, latency, tokenCost, errorType)` telemetry to feed background Meta-Loops (Cost Compressor, Model-Bias Calibrator, Multi-Armed Bandit Explorer).

## Consequences
- Crews can safely author and run Python, TypeScript, or Bash with zero risk of credential exfiltration or policy bypass.
- Long-running multi-step turns remain reliable past access-token expiry while still supporting instant host-side kill switches.
- Exact per-crew and per-responsibility cost attribution is guaranteed at the infrastructure layer, not estimated after the fact.
