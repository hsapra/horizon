# ADR 0004: Replay-Based Counterfactual Simulation, Control-Arm Promotion Gate & Reality Watchdog

- **Status:** Accepted (Amended)
- **Scope:** `@horizon/core`, `@horizon/meta`, `@horizon/proxy`, `@horizon/runtime`, `@horizon/workbench`

## Context
Codebases can be rewound deterministically (`git checkout`), whereas company state is spread across SaaS systems and human actors with no restorable snapshots. Handwritten stateful fakes for dozens of SaaS connectors rot quickly and fail to cover custom MCP tools. At the same time, stochastic LLM mocks introduce run-to-run noise: a naive "zero failures across N runs" gate falsely rejects good patches whenever mock noise hits a guard case, while uncalibrated mocks can silently drift from real company behavior.

## Decision

1. **Unified Recording Layer & Shared Log Format (`TraceEvent` + `SessionRecord`):**
   - Every crew interaction with the outside world — outbound tool calls (with `effect: "read" | "write"` and `scope: "service" | "personal"`), inbound triggers/webhooks/messages, and simulated clock advances — flows through a single recordable `ToolTransport` boundary behind `@horizon/proxy` and `@horizon/runtime`.
   - Production sessions and counterfactual replay runs share one append-only `SessionRecord` log format (`TraceEvent[]`). Every event carries `atMs` (no noisy `clock_read` events; simulated jumps emit `clock_advance`).
   - Every replay `SessionRecord` carries explicit `ReplayForkMetadata`: `{ forkedFromSessionId, forkEventSeq, configVersion, proposalId, caseId, runIndex }`.
   - **Personal-Scope Privacy Rule (Hard Boundary):** Background Meta-Loops may ONLY index, mine, or replay `scope: "service"` recordings by default. Recordings tagged `scope: "personal"` are excluded unless the crew's `personalToSharedPolicy` explicitly permits promotion and sensitive fields are redacted.

2. **Three-Layer Lazy World, 4-Tier Per-Tool Mock & Per-Field Provenance:**
   - Replays execute inside a lazily constructed `CounterfactualWorld` with three read layers, top-down: (1) ephemeral copy-on-write **Run Overlay**, (2) **Model Inference** for gaps, and (3) read-only **Recorded History**.
   - Outbound tool calls resolve through a dedicated **Per-Tool Mock** in strict order:
     1. Exact recorded match (for unchanged prefix/arguments)
     2. Run overlay (prior writes or resolved answers from this run)
     3. Evidence search across recorded service-scope history
     4. Inference model fallback
   - Every resolved answer is written back to the run overlay so subsequent reads agree with earlier ones, and every field carries recursive `FieldProvenanceEntry` (`recorded` | `overlay` | `inferred`). Writes never touch real external APIs.

3. **Separate Inbound World-Scheduler & Event-Loop Simulated Clock:**
   - Inbound events (human replies, webhooks, autonomous system actions) are produced by a separate **World-Scheduler** (`WorldScheduler`), decoupled from the per-tool mock, grounded in behavioral patterns from recorded sessions.
   - One simulated clock drives each replay: time advances ONLY when the simulation event loop explicitly advances it (thinking latency or idle jump to next scheduled `WorldEvent`). Mock lookups, evidence search, scheduler calls, and graders never call `advance`, so simulated time naturally stands still while simulation machinery works.
   - **JWT Isolation Invariant:** Proxy capability JWT expiration (`15m`, ADR 0002) MUST stay pinned to real wall-clock time — never the simulated clock — so multi-day replays do not expire active sandbox tokens.

4. **History-Mined Target + Guard Cases, Control-Arm N-Trial Gate & Mock Holdout Test:**
   - Feedback (human Inbox resolutions, Refining corrections) and outcome anomalies match against production `SessionRecord`s to mine **Target Cases** (failing sessions the patch must fix) and **Guard Cases** (passing historical sessions touching overlapping tools/entities that the patch must not break).
   - Each case runs **N times** for BOTH the **candidate (patched) config** AND a **control arm (unpatched baseline config)** through the same simulator:
     - Target cases must clear the required pass threshold on the candidate.
     - Guard cases are judged **relative to the control arm**: if a guard case drops for both control and candidate, it is simulator noise; if it holds on control and regresses only on candidate, it is a real regression and blocks promotion.
   - **Mock Holdout Accuracy Check:** Periodically split real production sessions in half, seed the mock with the first half, and score its predictions against the held-out second half (`MockHoldoutReport`), surfacing accuracy and inferred-field share alongside every `ReplayVerdict`.

5. **Specialized Meta-Agent Fleet, Safety Floor & Post-Promote Reality Watchdog:**
   - **Cost & Script Compressor:** Compiles repeated deterministic AI steps into `$0` scripts in `scripts/`.
   - **Multi-Armed Bandit (UCB1) Explorer:** Balances exploration vs. exploitation across candidate strategies.
   - **Anti-Gaming & Hard-Policy Safety Floor:** Vetoes patches whose counter-metrics exceed ceiling. Changes to `hard_policy`, `budget_cap`, or `connector_scope` NEVER auto-promote — they always route to People Inbox (`route_to_inbox`) with full replay evidence and diff preview.
   - **Direct Promote + Post-Promote Reality Watchdog:** Safe patches clearing the control-arm gate promote directly. If live post-promote metrics diverge from simulation (Sim-to-Real gap), the Reality Watchdog reverts `harnessVersion` immediately and pins the failing production `SessionRecord` as a new `watchdog_rollback` target case.

## Consequences
- Eliminates per-vendor handwritten fakes while grounding replays in real recorded company history.
- Prevents stochastic mock flakiness from blocking valid upgrades via paired control-arm guard checks.
- Prevents personal connector data from leaking across users through background replay corpora.
- Closes the Sim-to-Real loop continuously via both proactive mock holdout calibration and reactive Watchdog rollbacks.
