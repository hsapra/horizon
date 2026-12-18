# Security Policy

## Architectural Security Model

Horizon is designed around a strict separation between the **Host Control Plane** and **Isolated Execution Sandboxes** (see [ADR 0002](./docs/adr/0002-sandbox-drivers-rpc-and-llm-proxy.md)):

- **Zero Secrets in Sandboxes:** Crew-authored scripts never receive raw API keys, OAuth tokens, or `.env` files. Upstream credentials remain strictly in the host vault inside `@horizon/proxy` and are injected only on the host immediately prior to approved outbound requests.
- **Zero Direct Internet in Local Sandboxes:** Local Apple Container / OCI sandboxes run with `--network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges` and communicate solely through the host-mounted Unix domain socket proxy using short-lived (15-minute) Ed25519 capability JWTs.
- **Personal vs. Service Isolation:** Background crews run in `service-only` mode and cannot access personal user connectors. Background replay & Meta-Loops exclude `scope: "personal"` recordings by default (see [ADR 0004](./docs/adr/0004-meta-loops-bandit-and-canary-rollback.md)).
- **Hard-Policy Safety Floor:** Automated Meta-Agents may never auto-promote edits to hard firewall policies, spend caps, or connector scopes — those always route to human Inbox approval.
- **Exposing Horizon Beyond Localhost:** Always pass `--require-auth` when exposing `horizon start` over a Tailscale Serve or Cloudflare Tunnel endpoint. The CLI does not expose `allowedOrigins`; it is a programmatic `@horizon/server` option. Without it, the server only sends `access-control-allow-origin` for `localhost` and `127.0.0.1` browser origins (and `*` for requests with no `Origin` header). To allow other browser origins, embed `@horizon/server` and set `allowedOrigins`.

## Reporting a Vulnerability

Please do **not** open a public GitHub issue for security vulnerabilities (especially sandbox escapes, credential leaks, JWT bypasses, or cross-user context leaks).

Instead, report vulnerabilities privately to the repository maintainers via GitHub Security Advisories (**Security → Advisories → Report a vulnerability**). Include:
1. Affected package and version/commit
2. Steps to reproduce or minimal proof-of-concept
3. Potential impact

We aim to acknowledge reports within 48 hours and provide a fix or mitigation plan promptly.
