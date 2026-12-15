# ADR 0003: Open-Ended Inter-Crew Delegation with Boundary Monitor & Least-Privilege Caps

- **Status:** Accepted
- **Scope:** `@horizon/bus`, `@horizon/policy` (planned; not yet created), `@horizon/runtime`

## Context
Strict static schemas between crews limit adaptability when handling novel, cross-functional company tasks. Allowing crews to delegate open-ended natural-language tasks to peer crews dramatically increases intelligence and scalability — but introduces **confused-deputy** and **context-extraction** risks if an attacker injects malicious instructions into an untrusted input (e.g., an inbound web form).

## Decision

1. **Open-Ended Natural-Language Delegation Over the Global Event Bus:**
   - Crews listed in an explicit peer collaboration graph may delegate open-ended natural-language tasks to peer crews over the Global Event Bus, with every message and response immutably logged.

2. **Two-Layer Defense (Active Boundary Monitor + Deterministic Least-Privilege Cap):**
   - **Layer 1 — Active Boundary Monitor:** Inspects cross-crew prompts and responses for prompt-injection indicators, unauthorized cross-domain data requests, and PII/sensitive field extraction. Suspicious traffic is blocked and alerted to the Trust Inbox.
   - **Layer 2 — Deterministic Least-Privilege Execution Cap:** Even if a delegated NL prompt passes the Boundary Monitor, the callee crew executes that delegated sub-task under a **deterministic delegation capability cap** (no access to private user sub-session data, explicit deny-list on sensitive fields such as comp bands or personal notes, and no autonomous high-impact writes without Inbox approval).

## Consequences
- Preserves full flexibility and composability of natural-language multi-crew reasoning.
- Guarantees that even if both a caller crew and the Boundary Monitor are bypassed by a novel prompt injection, the deterministic capability cap still prevents sensitive data exfiltration or unauthorized writes.
