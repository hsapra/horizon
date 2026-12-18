# AGENTS.md — Horizon Engineering Contract

This repository is **Horizon**, an open-source, multiplayer harness for persistent, self-improving crews with replay-gated Meta-Loops and pluggable sandboxes.

Every AI coding agent and human contributor working in this repository MUST follow these architectural boundaries, code quality standards, and verification gates.

---

## 1. Repository Map & Package Boundaries

```text
horizon/
├── packages/
│   ├── core/          # Pure TypeScript domain models, replay contracts, control-arm gate & state transitions (ZERO React or Node-only runtime side effects)
│   ├── proxy/         # Fail-closed RPC & LLM proxy, Ed25519 capability JWTs, host secret vault, TraceEvent recorder, GitHub/Slack connectors
│   ├── runtime/       # Measured goal owner, SQLite journal, scheduler and gateway. Legacy checkpoints and mailbox
│   ├── sandbox/       # Apple Container / OCI drivers, plug-and-play SandboxProviderRegistry (E2B, Daytona, HTTP MicroVM, Remote Runner), Python Code-Mode SDK
│   ├── bus/           # Monotonic replayable Global Event Bus & Two-Layer Inter-Crew NL Delegation
│   ├── wiki/          # Git-versioned Markdown Org LLM Wiki with deterministic frontmatter RBAC
│   ├── meta/          # CounterfactualWorld (4-tier mock + separate WorldScheduler), control-arm replay and case mining
│   └── cli/           # Horizon CLI (doctor, start, create, goals, goal)
├── apps/
│   ├── server/        # Headless local Control Plane HTTP + SSE server, persistence, Bearer auth, static Workbench serving
│   ├── desktop/       # Thin native desktop IPC bridge contract
│   └── workbench/     # Horizon Workbench UI (React + Vite + Tailwind v4). Consumes @horizon/core; never duplicates core domain types
└── docs/              # System architecture, ADRs, deployment & sandbox plugin guides
```

### Strict Dependency Rules
1. `packages/core` MUST remain runtime-agnostic (no `react`, no DOM globals, no direct network I/O). It is the single source of truth for Crew, Responsibility, Metric, TraceEvent, SessionRecord, ReplayCase, ReplayVerdict, PromotionGateDecision, HarnessPatch, SandboxPool, Policy, and Inbox contracts.
2. `apps/workbench` imports domain types and fixtures from `@horizon/core` — never re-declare core entity interfaces inside UI components.
3. No circular imports between packages or feature modules.

---

## 2. Non-Negotiable Architectural Invariants

[ADR 0008](docs/adr/0008-measured-goals.md) applies to measured goals. Keep personal source receipts and approvals in the owner-scoped SQLite journal. Never export them to shared wiki, crew state or replay by default. CLI, Workbench and simulations use the same goal runtime. Maintain the [invariant tests](INVARIANTS.md) and require owner review before changing protected semantics. The existing general crew rules follow.

1. **Recordable, Auditable Execution First:** Every tool call, inbound trigger, human Inbox resolution, and cross-crew delegation MUST flow through the recordable boundary (`TraceEvent` / `SessionRecord` + Global Event Bus) and persist durable institutional knowledge in the git-versioned Org Wiki (`org-wiki/`), so every decision is auditable and replayable.
2. **Dual-Plane Hybrid Execution:** Crews combine deterministic code (`scripts/`, `routines/`) with bounded AI skills (`skills/`). Deterministic scripts execute inside isolated, pluggable sandboxes (`SandboxProviderPlugin`) with zero raw credentials or unrestricted internet — all tool and LLM calls route through the fail-closed host proxy (`@horizon/proxy`) using short-lived Ed25519 capability JWTs.
3. **Multiplayer & Privilege Isolation:**
   - Org **Service Accounts** run shared background work.
   - Per-user **Personal Connectors** execute strictly inside that user's scoped sub-session.
   - Context promotion from `personal` → `shared` domains MUST pass an explicit boundary policy (`deny` | `redact-and-confirm` | `allow-classified`). Background Meta-Loops exclude `scope: "personal"` recordings by default.
   - Inter-crew communication MUST traverse the monitored **Global Event Bus** and obey explicit peer contracts.
4. **Safe Self-Improvement (Meta-Loops):** Neither a crew nor a background Meta-Agent may mutate live production `scripts/`, `skills/`, or `policies/` directly. Every change MUST be proposed as a versioned `HarnessPatch`, verified via paired control-arm replay (target + guard cases over `N` trials, with JWT expiry kept on real wall-clock time), and promoted according to policy or routed to the human Inbox. Hard-policy, budget-cap, and connector-scope edits NEVER auto-promote.
5. **Action Firewall:** All external side effects pass synchronous deterministic policy checks and respect autonomy tiers (`shadow` → `propose` → `guarded` → `autonomous`).

---

## 3. Code Quality & Static Verification Gates

Before finishing any task or opening a PR, you MUST run:

```bash
make check
```

Which enforces:
1. `make lint` — Biome static analysis (zero errors, zero warnings on unused imports/vars, strict hooks/a11y/correctness rules).
2. `make typecheck` — `tsc --noEmit` across all workspaces with `strict: true`, `noUncheckedIndexedAccess: true`, and `noImplicitOverride: true`.
3. `make test` — Vitest unit & contract tests across `@horizon/core` and app logic.
4. `make build` — Full production bundle build.

### Coding Standards
- **TypeScript:** Prefer explicit discriminated unions over loose `string` flags. Never use `any` or `@ts-ignore` (use `unknown` + narrowing).
- **No Heuristic NLP / Keyword-List Hardcoding:** Never parse, classify, reconcile, or route natural-language prose (user prompts, chat refinements, steering nudges, run summaries, guardrails, `PLAN.md`/`MEMORY.md`, or trigger labels) using stop-word lists (`STOP_WORDS`), bag-of-words overlap, multi-term English intent/negation regexes, or `.includes("<english phrase>")` checks on display strings:
  - For deterministic system state (budget caps, connector routing, PR URLs, backlog IDs, tool outcomes), check the **typed structured field** directly — never parse a human-readable string.
  - For tasks that genuinely require understanding natural language (reconciling steering, compacting memory, refining a crew charter, evaluating guardrails), **route through the org's LLM** with typed JSON output validated against real domain state (e.g., org member rosters, enums).
- **No Destructive Deterministic Fallbacks:** Never ship a crude regex or markdown bullet-scraper fallback that overwrites canonical state (`PLAN.md`, `MEMORY.md`, charters, policies) or stamps reconciliation markers when an LLM is unavailable or errors out. Leave canonical state intact so the next live run retries cleanly, and test LLM-backed paths with a mocked `fetchImpl` rather than inventing fake offline NLP heuristics.
- **Small, composable modules:** Keep components and domain modules focused and readable. Avoid monolithic files where sub-views or pure helpers can be cleanly separated.
- **Immutability & Pure Transforms:** State transitions (Inbox resolution, Refining scenario edits, Sandbox reassignment, Meta-Patch promotion) must be pure, predictable functions that emit typed Global Event Bus entries.
- **Original First-Principles Engineering:** Never copy code from external repositories and never label Horizon architecture, comments, or UI copy with third-party product comparisons. Describe all mechanisms cleanly from first principles.

---

## 4. UI & Design System Rules (`apps/workbench`)

- **Information architecture:** Three layers. *Org* (Inbox, Activity), *Crews* as the hero objects, and *Workspace settings* (sandboxes, models, connectors, team) at the bottom. Home is the Crews board: one card per crew with its goal/KPI progress, what it is executing now, and its guardrails; a guardrail-paused item links straight to that Inbox message. The Inbox is an email-style split pane (filters, unread dots, `j`/`k`, reply composer that auto-advances). New crew starts with a measurable objective. General crew setup uses the existing chat. Every crew has one reversible status in its header (`Active` / `Dry run` / `Paused`) and exactly three tabs: **Live** (nudge bar, waiting on you, goals & KPIs, working now, up next), **Guardrails & Controls** (autonomy mode, guardrails + rule tests, budget & access, collapsed Advanced), and **How it runs** (execution strip, self-improvement with rollback, collapsed harness files). No internal schema IDs or enum names in the main UI.
- **Palette (calm neutrals, one accent):** Pure white canvas, whisper-cool neutrals matching the sidebar (`--sidebar`, `--surface-*`, `--border*`, `--ink*`, `--muted`, `--faint`), near-black `--primary` buttons. Hierarchy comes from type weight, gray steps, and hairlines, not hue. Color is a rare signal, never decoration: `--accent` (warm orange) for data visualization (chart and sparkline lines with a soft fill), unread/needs-you dots, and focus rings; `--live` only for the single running status dot; `--danger` only for blocked/error. Code diffs always use the red/green convention (`--diff-add`, `--diff-del` + `-ink`). Interactive state uses the accent: selected rows and tabs (`--accent-soft` fill / `--accent` underline), on-toggles, checkboxes, and counts; running spinners use `--live`. Static content and callouts stay neutral. No tinted callout boxes, no colored progress bars. Code vs AI agent is icon + type (`script · $0` vs `agent`). Crew emblems are monochrome tiles. Tokens live in `apps/workbench/src/styles/tokens.css`, OKLCH only, no raw hex in components.
- **Layout:** Sticky sidebar, breadcrumb top bar (`⌘K`, active user), hairline-divided lists over boxed cards, card radius ≤ 12px, shadows only on overlays. First-run appliance onboarding (`#setup`: Org creation + plug-and-play sandboxes, CLI/API models, Slack/GitHub connectors, first crew chat) and teammate invite join (`#join`) run in a calm sidebar-free single-column shell. Shared primitives in `apps/workbench/src/components/`: `Button`, `Tabs`, `PageHeader`, `StatusDot`, `LiveSpinner`, `Sparkline`, `LineChart`, `Switch`, `DiffReview`, `Count`, `CopyField`, `CrewEmblem`, `ProviderLogo`, `Choice`, `SettingRow`.
- **Product Register:** Dense, calm, high-contrast operational clarity. Tabular numerals (`tabular-nums`) for all metrics, latencies, costs, and IDs.
- **Accessibility:** Full keyboard operability for every interactive control, including non-drag fallbacks for sandbox assignment, semantic landmarks, and ≥ 4.5:1 text contrast.
- **Motion:** Subtle, interruptible transitions (150–220ms) on specific properties only — never `transition: all`. Respect `prefers-reduced-motion`. Animate only things that are actually changing (running-work spinners, progress resolving); no pulsing dots, no entrance animations on in-page content (fades are for overlays like menus and toasts only).
- **Anti-patterns (do not ship):** all-caps eyebrow labels above headings; badges or dots that carry no information (e.g. a "Live" dot on every card); monospace for anything other than code, paths, IDs, and copyable commands; boxes nested inside bordered boxes (group with spacing and hairlines instead); colored side-stripes as decoration; placeholder avatars or initials circles; numbers written as words in UI copy; gradients, glow, glassmorphism on static cards; light-gray (`--faint`) text for anything a person needs to read; matching shadows on every element (shadows are for overlays only).
---

## 5. Common Commands

| Command | Purpose |
| :--- | :--- |
| `make setup` | Install workspace dependencies |
| `make dev` | Start Horizon Workbench on `http://localhost:5173` |
| `make check` | Run lint + typecheck + test + build (full CI parity) |
| `make lint-fix` | Auto-fix safe Biome lint & formatting issues |
| `make doctor` | Verify local Node/npm toolchain & workspace health |
| `node packages/cli/dist/cli.js start --port 4310` | Start local Control Plane + built Workbench UI on one port |
| `node packages/cli/dist/cli.js create "<brief>"` | Request a read-only measurement proposal through the server |
