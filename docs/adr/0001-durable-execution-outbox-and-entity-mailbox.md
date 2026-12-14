# ADR 0001: Durable Step Persistence, Transactional Outbox & Per-Entity Mailbox

- **Status:** Accepted
- **Scope:** `@horizon/runtime`, `@horizon/bus`

## Context
Horizon crews run multi-day and multi-week workflows (e.g. inbound follow-up sequences, renewal monitoring, approval pauses) on a single Mac mini or Linux host. Reboots, process crashes, duplicate webhooks, and simultaneous events targeting the same customer/account are normal operational events — not edge cases.

## Decision

1. **Pluggable Durable Execution (`ExecutionEngine`):**
   - **Default (Zero-Infra Local/Appliance):** Persist every step checkpoint and timer in PostgreSQL (`run_id`, `step_index`, `step_key`, `status`, `serialized_output`, `lease_expires_at`). On restart, the worker resumes strictly from the last uncommitted step without re-running completed steps.
   - **Enterprise Scale Adapter:** Support a **Temporal** adapter implementing the same `ExecutionEngine` contract for distributed high-volume clusters.

2. **Transactional Outbox & Deterministic Idempotency Keys:**
   - No crew step directly mutates an external API during an in-flight transaction.
   - Every external side effect is first committed to an `action_outbox` table in Postgres with a deterministic `idempotency_key = sha256(crewId + runId + stepKey + actionType + canonicalArgs)`.
   - A dedicated outbox dispatcher delivers pending actions to external connectors (passing the idempotency key whenever supported).
   - For non-idempotent external APIs (e.g. raw email/Slack post) where a crash happens mid-HTTP call before response receipt, mark the outbox item `uncertain_reconcile` and route to reconciliation/Inbox rather than blindly double-sending.

3. **Per-Entity Serialized Mailbox:**
   - Events targeting the same canonical entity key (e.g. `account:acme.com`) are queued onto a serialized per-entity mailbox lock so two concurrent triggers (e.g. webhook + Slack mention) never race or produce contradictory actions on the same account.

4. **Always-On Goal/KPI Reconciliation Loop (Proactive Persistence):**
   - Crews do not merely sit idle waiting for inbound webhooks. Every active crew runs a continuous **Goal/KPI Reconciliation Loop** (a durable control loop inspired by desired-state reconcilers):
     - **Observe:** Compute current KPI progress against each Responsibility's target metrics (e.g. weekly sourced volume, stale leads past SLA, upcoming renewals).
     - **Diff:** Detect concrete goal gaps (e.g. *140 accounts below weekly target*, *3 enterprise leads untouched for 18h*).
     - **Act:** Proactively enqueue prioritized deterministic scripts and bounded AI agent runs to close the gap — strictly bounded by the crew's hourly/daily **LLM Proxy spend ceiling**, rate limits, and Action Firewall policies so continuous operation never causes runaway token spend.

## Consequences
- Surviving Mac mini reboots requires zero external services beyond Postgres.
- Double-emailing or duplicate CRM writes under webhook retries are structurally prevented.
- Slightly higher write latency per step (~2–5ms Postgres commit), which is negligible compared to network/LLM calls.
