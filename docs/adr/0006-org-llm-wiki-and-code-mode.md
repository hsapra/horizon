# ADR 0006: Organizational LLM Wiki & Code-Mode Hybrid Execution

- **Status:** Accepted
- **Scope:** `@horizon/wiki`, `@horizon/runtime`, `@horizon/sandbox`

## Context
Persistent org-wide crews need shared institutional memory that both humans and AI agents can trust, inspect, and update — without the opacity of pure vector-store RAG or the operational weight of an external graph database. At the same time, passing dozens of raw tool JSON schemas into LLM contexts wastes tokens and causes multi-step tool loops to degrade.

## Decision

1. **Git-Versioned Organizational LLM Wiki (`org-wiki/`):**
   - Host Horizon's organizational memory as a structured, human-readable **Markdown LLM Wiki** stored on the appliance and indexed in Postgres (full-text search + `pgvector`) for fast retrieval:
     ```text
     org-wiki/
     ├── index.md          # Maintained table of contents & domain map
     ├── company/          # Priorities, ICP, pricing, glossary, org-chart.md
     ├── playbooks/        # Canonical SOPs & rules compiled from Refining & Inbox
     ├── entities/         # Living summary pages per key Account, Vendor, Partner
     └── log.md            # Append-only chronological log of wiki updates & sources
     ```
   - Every wiki file carries YAML frontmatter declaring `visibility: org-shared | team:<id> | personal:<userId>`, `ownerCrew`, and `lastVerifiedAt` — letting the Control Plane enforce multiplayer RBAC deterministically before injecting pages into an agent context.
   - Both humans (in Workbench) and crews (via audited patch commits) maintain the wiki continuously; every edit is git-versioned and reversible.

2. **Deterministic Spine + Bounded Agent Nodes + Code Mode:**
   - Every crew responsibility runs on a **Deterministic Spine** (triggers, durable checkpoints, validation, hard policy gates) invoking **Bounded Agent Nodes** (Routing, Parallel Specialists, Orchestrator-Workers with step/dollar caps, Evaluator-Optimizer).
   - **Code Mode Inside Sandboxes:** Rather than exposing dozens of raw JSON tool schemas to the LLM, Horizon exposes a compact typed SDK (`horizon.<connector>.*`, `horizon.wiki.*`) inside the sandbox. Agents write short Python/TypeScript scripts to fetch, filter, join, and transform data locally in one turn — cutting token overhead dramatically and producing ready-to-promote deterministic scripts for `scripts/`.

## Consequences
- Every piece of institutional memory is transparent, editable by humans, diffable in git, and access-controlled by frontmatter scope.
- Code Mode naturally bridges AI reasoning and `$0` deterministic scripts since successful scripts can be promoted straight into `scripts/`.
