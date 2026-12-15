# Horizon System Architecture

## 1. Architectural Philosophy: Two Planes, One Source of Truth

Horizon separates **Organizational State & Governance (Control Plane)** from **Code & Tool Execution (Sandbox Plane)**, connected by a **Global Event Bus**:

1. **Control Plane (Stateful, Durable, Single-Host Capable):**
   - Stores every canonical entity, decision trace, procedural playbook, org role, responsibility metric, and event in one durable Postgres (+ `pgvector`) Intelligence of Record.
   - Enforces the **Policy Firewall**, **Sub-Session RBAC**, and **Inter-Crew Boundary Monitor** synchronously before any side effect leaves the host.
   - Runs **Background Meta-Loops** that observe traces and metrics to propose versioned `HarnessPatch` upgrades.
2. **Sandbox Plane (Isolated, Swappable, Drag-and-Drop Assignable):**
   - Executes crew-authored deterministic `scripts/`, `routines/`, and tool commands inside isolated sandboxes.
   - Ships with a **Built-in Local Sandbox** on the host Mac mini / Linux box (Apple `container` / Docker with `--read-only` rootfs and dropped capabilities).
   - Supports **External Sandbox Pools** (E2B, Modal, Daytona, Kubernetes) and **Outbound Remote Machine Daemons (`horizond`, planned)** with zero inbound ports required.
3. **Global Event Bus:**
   - Typed, replayable, ACL-enforced pub/sub backbone connecting Systems of Record, Crews, Inbox, Metrics, and Meta-Agents.
   - Enables both reactive crew-to-crew workflows and deterministic time-range replay for simulations.

---

## 2. How Each Core Loop Works

### A. Two-Phase Onboarding: Bootstrapping & Refining
1. **Bootstrapping:** Builder declares **Responsibilities**, **Outcomes**, and **Target Metrics**. The crew scans connected context (past tickets, Slack threads, SOPs, CRM records) and emits an initial workspace draft plus a **Known Unknowns Register**.
2. **Refining:** Builder answers unwritten tacit questions, then reviews a **broad scenario matrix** spanning the crew's entire action space (e.g., in-app notifications, discounts, direct outreach). Builder corrects *both* the action selected and the exact execution phrasing — compiling directly into `skills/`, `policies/`, and `evals/`.

### B. Self-Authoring Workspace & Background Meta-Loops
Every crew owns a versioned workspace (`scripts/`, `skills/`, `routines/`, `evals/`, `traces/`):
- **Cost / Script Compressor:** Identifies repetitive cognitive trajectories in `traces/` and compiles them into deterministic scripts that run at \$0 token cost.
- **Model-Bias Skill Calibrator:** Detects model-specific tool call failure patterns and patches `skills/` to compensate.
- **Entropy & Exploration Optimizer:** Introduces controlled counterfactual trials in shadow/sim slices when responsibility metrics plateau.
- **Eval Synthesizer & Boundary Auditor:** Turns every resolved Inbox correction into a regression test and audits cross-crew context flows.

### C. Multiplayer Isolation & Cross-Crew Trust Boundaries
- **One Canonical Crew, Many Scoped Sub-Sessions:** Each user interacts with the shared crew in a sub-session scoped to `Crew Privileges ∩ User Role + User Personal Connectors`.
- **Context Promotion Policy:** Personal connector data cannot leak into shared org memory unless allowed by policy (`deny` | `redact-and-confirm` | `allow-classified`).
- **Crew-to-Crew Contracts:** Crews are distinct principals. Cross-crew communication passes through the Global Event Bus Boundary Monitor, which enforces explicit contracts, blocks context extraction attempts, and logs every interaction.
