import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  AgentHarnessSpec,
  Crew,
  CrewStatus,
  FleetProgram,
  FleetTopology,
  FleetTriggerKind,
  HarnessArtifact,
  InboxItem,
  PersistentAgentNode,
  RunStepStatus,
  SessionRecord,
  ToolTransport,
  TraceEvent,
} from "@horizon/core";
import {
  computeRunOutcomeScore,
  crewMode,
  extractRunScoreSignalsFromEvents,
  formatCapabilityRegistryPrompt,
  parseAgentHarnessSpec,
  parseFleetTopologyJson,
  resolveFleetRoute,
} from "@horizon/core";
import type { ConnectedMcpServer } from "@horizon/proxy";
import { type RuntimeStore, canonicalIdempotencyKey } from "@horizon/runtime";
import type { OrgWiki } from "@horizon/wiki";
import { buildCrewCapabilityRegistry } from "./capability-registry.js";
import {
  formatBacklogDigest,
  readBacklog,
  readOutcomeLog,
  upsertBacklogItem,
} from "./crew-backlog.js";
import { buildAuthoritativeCrewBrief } from "./crew-policy.js";
import { crewSlug } from "./daemon-helpers.js";
import { readAgentCraftMemory, readFleetTopology } from "./fleet-topology-store.js";
import { createBackgroundWorkerPool } from "./fleet-worker.js";
import { evaluateWriteGuardrails } from "./guardrail-gate.js";
import { composeInboxBrief } from "./inbox-writer.js";
import {
  LEAD_STEP_JSON_SCHEMA,
  type OrgModelConfig,
  boundJsonValue,
  invokeOrgModel,
  resolveFleetModels,
} from "./llm-adapter.js";
import { formatPersistentOwnerResumeBrief, readPersistentOwnerState } from "./owner-continuity.js";
import {
  type ExecutedWriteOutcome,
  type PendingToolWrite,
  type ResolvedToolEntry,
  buildLiveConnectorTools,
  collectRecentVerificationEvidence,
  createPersistedApprovalRequest,
  executeApprovedWrite,
  hydratePrFilesFromRemoteSandbox,
  hydratePrFilesFromSandbox,
  invokeLiveTool,
  sanitizeApprovalArgs,
} from "./runner-connectors.js";

export {
  buildLiveConnectorTools,
  collectRecentVerificationEvidence,
  executeApprovedWrite,
  hydratePrFilesFromSandbox,
  type ExecutedWriteOutcome,
  type PendingToolWrite,
};
import {
  DEFAULT_CHECKPOINT_STEPS,
  type RunnerStep,
  appendUserNotice,
  buildModelMessages,
  deriveExternalWriteIdentity,
  describeWriteTarget,
  discoverRepoSkills,
  extractNextStepFromPlan,
  listWorkspaceFiles,
  parseRunnerStep,
  readCrewMemory,
  readCrewPlan,
  readEntityMemory,
  trimClean,
  writeCrewMemory,
} from "./runner-helpers.js";
import { createDeliveryTelemetry, executeBuiltInTool } from "./runner-tools.js";
import type { SandboxManager } from "./sandbox-manager.js";
import type { EncryptedHostVault } from "./vault.js";
import type { WikiLibrarian } from "./wiki-librarian.js";

export interface InboundCrewTrigger {
  readonly triggerKind: FleetTriggerKind;
  readonly actor: string;
  readonly topic: string;
  readonly payload: Record<string, unknown>;
  readonly feedbackText?: string;
  readonly entityKey?: string;
  /** Optional stable external event ID for cross-restart deduplication. */
  readonly eventId?: string;
  /** True for explicit human/system interventions (manual run, Inbox resolution, nudge). */
  readonly explicitIntervention?: boolean;
}

export interface CrewTeamContext {
  readonly owner?: {
    readonly name: string;
    readonly role: string;
    readonly teams: readonly string[];
  };
  readonly collaborators: readonly {
    readonly name: string;
    readonly role: string;
    readonly teams: readonly string[];
  }[];
  readonly channels: readonly string[];
  readonly authorizedTeams: readonly string[];
}

export interface CrewRunInput {
  readonly runId: string;
  readonly crew: Crew;
  readonly assignee: { readonly name: string; readonly role: string };
  readonly orgMembers?: readonly { readonly name: string; readonly role: string }[];
  readonly crewTeamContext?: CrewTeamContext;
  readonly dataDir: string;
  readonly nowMs: () => number;
  readonly store: RuntimeStore;
  readonly wiki: OrgWiki;
  readonly wikiLibrarian?: WikiLibrarian;
  readonly secretVault: EncryptedHostVault;
  readonly sandboxManager?: SandboxManager;
  readonly mcpServers: readonly ConnectedMcpServer[];
  readonly orgModel: OrgModelConfig;
  readonly fetchImpl: typeof fetch;
  readonly allowLiveCli: boolean;
  readonly pendingWrites: Map<string, PendingToolWrite>;
  readonly trigger?: InboundCrewTrigger;
  /** When set, runs the exact same harness against a counterfactual replay transport (zero real I/O). */
  readonly replayTransport?: ToolTransport;
  /** Isolated per-trial temp workspace for multi-day replay persistence (PLAN.md, MEMORY.md, BACKLOG.json, memory/agents/*.md). Never mutates live dataDir. */
  readonly replayWorkspaceDir?: string;
  /** Optional replay tool metadata so the model knows which tools exist in replay. */
  readonly replayTools?: readonly {
    readonly name: string;
    readonly effect: "read" | "write";
    readonly description?: string;
    readonly inputSchema?: string;
  }[];
  /** Additional harness agent/skill/script/routine/eval context injected into the run (live & replay). */
  readonly harnessFiles?: readonly { readonly path: string; readonly content: string }[];
  /** Authoritative persistent fleet topology (`fleet.json`) for deterministic stage routing & strict roster. */
  readonly fleetTopology?: FleetTopology;
  /** Persistent agent node routed by the Hybrid Dispatcher for this cycle. */
  readonly routedAgent?: PersistentAgentNode;
  /** Human-approved rules & Inbox answers learned by this crew. */
  readonly learnedRules?: readonly string[];
  /** Currently open Inbox items for this crew so it skips queued writes and continues other work. */
  readonly pendingInboxItems?: readonly {
    readonly category: string;
    readonly title: string;
    readonly contextEntity: string;
  }[];
  /** Optional live step progress callback so the UI displays current step/tool in real time. */
  readonly onProgress?: (label: string) => void;
  /** Optional live trace event stream so Execution Traces updates mid-run instead of waiting for cycle end. */
  readonly onTraceEvent?: (evt: TraceEvent) => void;
  /** Live polling callback for steering nudges sent mid-run so the Lead & workers apply them on the very next turn. */
  readonly getLiveNudges?: () => readonly string[];
  /** Live polling callback for crew status so pausing mid-run halts cleanly between turns. */
  readonly getCrewStatus?: () => CrewStatus;
  /** Live polling callback for crew daily budget cap so mid-run budget changes propagate immediately to Lead & workers. */
  readonly getLiveDailyBudgetUsd?: () => number;
  /** Optional org-wide monthly spend cap check enforced at execution time. */
  readonly getOrgMonthlyBudgetStatus?: () => {
    readonly monthlyCapUsd: number;
    readonly spentThisMonthUsd: number;
  };
  readonly maxSteps?: number;
}

export interface CrewRunOutput {
  readonly session: SessionRecord;
  readonly action: string;
  readonly summary: string;
  readonly overallProgress?: string;
  readonly status: RunStepStatus;
  readonly blocker?: string;
  readonly waitingOn?: string;
  readonly waitingDependency?: string;
  readonly dueAtMs?: number;
  readonly ownerRole?: string;
  readonly workItemId?: string;
  readonly workItemRevision?: number;
  readonly missingEvidence?: readonly string[];
  readonly evidence?: readonly string[];
  readonly costUsd: number;
  readonly nextCheckSeconds: number;
  readonly authoredArtifacts: readonly HarnessArtifact[];
  readonly registeredPrograms?: readonly FleetProgram[];
  readonly createdInboxItems: readonly InboxItem[];
  readonly plane: "script" | "agent";
  readonly nextStep?: string;
  readonly spawnedSpecialists?: readonly {
    readonly role: string;
    readonly model: string;
    readonly costUsd: number;
  }[];
}

function buildSystemPrompt(params: {
  readonly crew: Crew;
  readonly leadModel: string;
  readonly fleetModels: {
    readonly lead: string;
    readonly specialist: string;
    readonly fast: string;
  };
  readonly leadAgentSpec?: AgentHarnessSpec;
  readonly verifierAgentSpec?: AgentHarnessSpec;
  readonly specialistSpecs: readonly AgentHarnessSpec[];
  readonly fleetTopology?: FleetTopology;
  readonly activeAgentNode?: PersistentAgentNode;
  readonly hasSandbox: boolean;
  readonly hasRepoTools: boolean;
  readonly capabilitySummary: string;
  readonly externalToolLines: readonly string[];
  readonly harnessContext: string;
  readonly maxSteps: number;
}): string {
  const sandboxToolLines = params.hasSandbox
    ? [
        "- sandbox.status (read) — Inspect sandbox isolation, installed runtimes, and workspace assets | args: {}",
        '- sandbox.fs (read/write workspace) — list, read (startLine/endLine), write, patch, search, or delete files inside /workspace | args: { op: "list"|"read"|"write"|"patch"|"search"|"delete", path?: string, startLine?: number, endLine?: number, content?: string, find?: string, replace?: string, replaceAll?: boolean, query?: string }',
        "- sandbox.exec (read) — Run terminal commands inside /workspace with scrubbed env | args: { command: string, cwd?: string, timeoutSec?: number }",
        "- sandbox.browser (read) — Multi-runtime headless Chromium automation & verification: load URLs, persist auth sessions via `storageStateName`, inspect API/XHR `networkRequests` & `consoleErrors`, run interactive steps, capture PNG | args: { url: string, startCommand?: string, cwd?: string, port?: number, waitMs?: number, screenshotName?: string, captureNetwork?: boolean, storageStateName?: string, headers?: object, viewport?: { width: number, height: number }, steps?: [...] }",
        "- sandbox.runCode (read) — Execute a crew-authored .py/.mjs/.js/.sh program inside /workspace. Python programs can `import horizon_rpc; horizon_rpc.call(...)` and `horizon_rpc.list_tools()` to query connected read-only systems, aggregate data, and emit compact JSON | args: { path: string, args?: string[], input?: object, timeoutSec?: number }",
        ...(params.hasRepoTools
          ? [
              "- sandbox.repoSync (read) — Shallow-clone or update a GitHub repo into repos/<repo> using host-side auth | args: { owner: string, repo: string, branch?: string, dir?: string }",
              '- sandbox.devEnv (read/write workspace) — Persistent dev environment & PR preview lifecycle (`inspect`, `bootstrap`, `start`, `status`, `logs`, `stop`, `preview`) | args: { op: "inspect"|"bootstrap"|"start"|"status"|"logs"|"stop"|"preview", repoDir?: string, installBrowser?: boolean, runSeed?: boolean, setupCommand?: string, seedCommand?: string, services?: [...], serviceId?: string, serviceIds?: string[], tailLines?: number, repo?: string, prNumber?: number, branch?: string, previewCommand?: string, previewUrlPattern?: string }',
              '- sandbox.worktree (write workspace) — Create/list/remove isolated git worktrees under worktrees/<name> so parallel branches edit, build, and test concurrently | args: { op: "create"|"remove"|"list", repoDir: string, name?: string, branch?: string, base?: string, linkDirs?: string[] }',
            ]
          : []),
      ]
    : [];

  const builtInToolLines = [
    ...sandboxToolLines,
    "- web.search (read) — Search the public internet for docs, API references, and error fixes | args: { query: string, maxResults?: number }",
    "- web.fetch (read) — Fetch clean text from any public http(s) doc or reference URL | args: { url: string, maxChars?: number }",
    '- fleet.delegate (read) — OPTIONAL DELEGATION ENGINE: assign ONE persistent owner (`mode: "coder"`) per deliverable/WorkItem (with `entityKey` + `resumeOwner: true` to resume the SAME owner on follow-ups or verification failures instead of spawning step-by-step micro-agents), or spawn parallel workers ONLY for genuinely independent deliverables or a fresh-context independent `mode: "verify"` review. Pre-dispatch validation rejects assignments requiring tools unavailable for the chosen mode. Modes: "coder" (persistent end-to-end deliverable owner with full workspace/repoSync/program tools), "verify" (independent incremental verifier returning pass/fail), "read_only" (targeted parallel research), "manager" (OPTIONAL coordinator ONLY for multiple independent parallel deliverables) | args: { specialists: [{ role?: string, mode?: "coder"|"verify"|"read_only"|"manager", tier?: "lead"|"specialist"|"fast", entityKey?: string, resumeOwner?: boolean, requiredTools?: string[], changedScopes?: string[], task: string, maxSteps?: number }], async?: boolean }',
    '- fleet.await (read) — Collect background workers launched with `async: true`. `mode: "any"` (default) returns immediately as soon as the next worker finishes so you can act on it while others keep running; `mode: "all"` waits for all active workers | args: { mode?: "any"|"all", workerIds?: string[] }',
    "- fleet.extendTurns (read) — Adaptively extend this cycle's turn budget (up to +8 steps per extension, max 2 extensions, ceiling 30 steps) when actively closing out unmet goal work or waiting on finishing workers (gated by live daily budget & real tool progress) | args: { extraSteps: number, reason: string }",
    "- wiki.list (read) — List readable Org LLM Wiki playbooks and memory files | args: {}",
    "- wiki.search (read) — Hybrid BM25 + semantic search across the Company LLM Wiki | args: { query: string }",
    "- wiki.read (read) — Read a Markdown page plus its [[wikilinks]] and backlinks | args: { path: string }",
    '- wiki.write (write) — Create/update a dense Markdown page directly in the Company LLM Wiki (include ## Summary, ## Key Facts, ## Invariants & Gotchas, ## Sources, and [[wikilinks]]) | args: { path: string, title: string, body: string, scope?: "org"|"team", reason?: string }',
    '- wiki.ingest (write) — Archive a raw discovery and have the Wiki Librarian hybrid-match and merge it into the right namespace/pages | args: { title: string, content: string, source?: string, namespaceHint?: "company"|"repos"|"systems"|"customers"|"decisions"|"playbooks" }',
    '- work.list (read) — Read the authoritative durable Work Queue (`BACKLOG.json`). Work items survive across sessions; each session advances the highest-value item | args: { status?: "discovered"|"investigating"|"ready"|"executing"|"verifying"|"delivered"|"measuring"|"completed"|"blocked"|"waiting"|"rejected"|"already_covered" }',
    "- work.upsert (write workspace) — Create/update an authoritative durable WorkItem (runtime enforces anti-reopen on closed items unless `newEvidence` or `newHypothesis` is provided, and enforces live verification + live delivery receipts before `delivered`/`completed`) | args: { id?, title, objective?, status, priority?, hypothesis?, observedBehavior?, existingPriorArt?, evidence?, unresolvedQuestions?, successCriteria?, blocker?, waitingOn?, nextAction?, decision?, decisionReason?, reopenRequires?, estimatedImpact?, entityKey?, newEvidence?, newHypothesis? }",
    '- work.recordAttempt (write workspace) — Log what this session tried on a WorkItem so future sessions never repeat failed approaches | args: { id, summary, outcome: "succeeded"|"failed"|"inconclusive", actor? }',
    "- work.recordDelivery (write workspace) — Record an external live delivery receipt on a WorkItem (rejected during replay/simulation; live execution only; marks item `delivered` when verification gate is satisfied unless `markDelivered: false`) | args: { id, kind, target?, summary, url?, confirmedBy?, markDelivered? }",
    "- work.recordOutcome (write workspace) — Record measured real-world outcome, delivery URL, or human feedback on a WorkItem | args: { id, status?, prUrl?, measuredOutcome?, humanFeedback? }",
    "- work.getEvidence (read) — Inspect recorded execution/check receipts, persistent owner state, and incremental verification freshness for an entity/WorkItem (REUSE passing receipts at unchanged revisions instead of re-running commands) | args: { entityKey?: string, workItemId?: string, changedScopes?: string[] }",
    "- crew.updatePlan (write workspace) — Update persistent PLAN.md | args: { plan: string }",
    '- crew.updateMemory (write workspace) — Save/append persistent MEMORY.md scratchpad | args: { content: string, mode?: "replace" | "append" }',
    '- agent.updateMemory (write workspace) — Save/append durable craft lessons into YOUR persistent agent memory (`memory/agents/<id>.md`) so you retain patterns, pitfalls, and working methods across runs | args: { content: string, mode?: "replace" | "append" }',
    "- workspace.listFiles (read) — List files in your persistent crew workspace | args: {}",
    "- workspace.readFile (read) — Read a file from your crew workspace | args: { path: string }",
    "- workspace.writeFile (write workspace) — Write workspace notes/drafts/reports to their requested relative path (e.g. notes/, drafts/, reports/), OR explicitly promote reusable harness files under software/, scripts/, agents/, routines/, evals/, or skills/ | args: { path: string, content: string, summary?: string }",
    '- program.register (write workspace) — Promote an audited software/*.py or scripts/*.py program into an independently executable $0-LLM FleetProgram pinned by SHA-256 versionHash and allowed tools; inside Python, `res = horizon_rpc.call(tool, args)` returns `{"ok": True, "result": <tool output>}` (read `data = res.get("result", res)`) and programs emit JSON `{ status: "complete" | "needs_judgment", summary, workItem? }` | args: { path, description?, triggers: [{ kind: "schedule", intervalSec } | { kind: "event", topic } | { kind: "work_item_stage", stage } | { kind: "manual" }], pinnedAllowedTools?: string[], inputsSchema?: string, outputsSchema?: string }',
  ];

  const persistentRosterBlock = params.fleetTopology?.agents.some((a) => a.status === "active")
    ? [
        params.fleetTopology.strictRoster
          ? "PERSISTENT FLEET ROSTER (`fleet.json` — strict roster enabled: hand off ONLY to registered persistent agents below, in parallel when independent; NEVER invent ad-hoc throwaway subagents — Meta-Loops evolve the fleet topology from live traces):"
          : "PERSISTENT FLEET ROSTER (`fleet.json`):",
        ...params.fleetTopology.agents
          .filter((a) => a.status === "active")
          .map(
            (a) =>
              `- ${a.id} ("${a.name}", mode=${a.mode}, tier=${a.modelTier}): ${a.role}${a.boundSkills.length > 0 ? ` | skills: ${a.boundSkills.join(", ")}` : ""}`,
          ),
      ]
    : [];

  return [
    params.activeAgentNode
      ? `You are the persistent "${params.activeAgentNode.name}" (${params.activeAgentNode.id}, mode=${params.activeAgentNode.mode}) inside an autonomous Horizon crew fleet + structured deterministic software inside the Horizon Control Plane.`
      : "You are an autonomous Horizon crew lead orchestrating a dynamic fleet of specialists + structured deterministic software inside the Horizon Control Plane.",
    ...(params.leadAgentSpec?.prompt
      ? [
          "",
          params.activeAgentNode
            ? `Persistent Agent Operating Instructions (${params.activeAgentNode.specPath}):`
            : "Evolved Lead Agent Operating Instructions (agents/lead.md):",
          params.leadAgentSpec.prompt.slice(0, 2_400),
        ]
      : []),
    ...(persistentRosterBlock.length > 0 ? ["", ...persistentRosterBlock] : []),
    "IMPORTANT TOOL PROTOCOL: Tools listed below are executed by the Horizon host proxy (NOT native CLI function tools). Output strictly ONE raw JSON object per message — NEVER emit XML <invoke> tags or tool-call markup. Horizon executes the JSON tool_call and returns the JSON result on the next turn.",
    `Model routing (${params.crew.modelTier ?? "balanced"} tier): lead=${params.leadModel}, specialist=${params.fleetModels.specialist}, fast=${params.fleetModels.fast}.`,
    "PERSISTENT OWNERSHIP & OPTIONAL DELEGATION (eliminate redundant coordination & cold restarts):",
    "- ONE PERSISTENT OWNER PER DELIVERABLE: Keep a single deliverable/WorkItem with ONE persistent owner (`entityKey` matching the WorkItem ID or deliverable key) from inspection through implementation, automated checks, fixups, and delivery prep. NEVER spawn a chain of step-scoped agents (no separate author -> editor -> blocker -> rebaser agents for one feature).",
    '- DELEGATION IS OPTIONAL, NOT MANDATORY: Handle straightforward single-deliverable checks, synthesis, and external connector writes yourself. Delegate ONLY when work is genuinely independent (parallel separate deliverables) OR when running a fresh-context independent `mode: "verify"` review.',
    '- NO DEFAULT MANAGER LAYERS: Do NOT wrap a single deliverable in a `mode: "manager"` worker. Use `manager` ONLY when coordinating genuinely separate parallel deliverables.',
    "- RESUME THE EXISTING OWNER ON FAILURE: If an independent `verify` check returns `fail` or follow-up work arrives on an existing `entityKey`, resume the SAME persistent owner (`fleet.delegate` with `entityKey` and `resumeOwner: true`) so it fixes the exact findings with its prior context intact.",
    "- REUSE RECORDED EVIDENCE & VERIFY INCREMENTALLY: Check `work.getEvidence` / recorded check receipts before re-running commands or tests. Passing checks at an unchanged revision are automatically reused by the runtime; when minor edits occur, pass `changedScopes` so verification focuses ONLY on affected components.",
    "- AUTHOR persistent specialist specs (`workspace.writeFile` under `agents/<role>.md`) and reusable autonomous `$0` software (`software/<name>.py` + `program.register`) whenever recurring work appears so future cycles run independently without LLM overhead.",
    "- ALWAYS run an independent `verify` check (or confirm fresh passing verification via `work.getEvidence`) before marking a WorkItem `delivered`; proceed only on verdict `pass`.",
    ...(params.verifierAgentSpec?.prompt
      ? [
          `- Active Independent Verifier policy (agents/verifier.md) is enforced automatically on every \`mode: "verify"\` worker: ${params.verifierAgentSpec.role}.`,
        ]
      : []),
    "- DURABLE WORK-ITEM LIFECYCLE (Domain-Agnostic — work items survive across sessions; each session advances the highest-value work):",
    "  1) Observe & Identify: Inspect connected systems, incoming events, and your preloaded Durable Work Queue (call `work.list` only to filter by status or refresh mid-run). Record new opportunities/tasks with clear `objective`, `hypothesis`, `successCriteria`, and `existingPriorArt`.",
    "  2) Prioritize & Plan: Advance in-flight items (`verifying` -> `executing` -> `ready`) before opening new discovery. Record tried approaches via `work.recordAttempt` so future sessions never repeat dead ends.",
    "  3) Execute with Composable Capabilities: Use whichever connected tools, scripts/programs (`sandbox.runCode`), or delegated specialists the work requires. Convert recurring data collection, checks, or workflows into reusable software under `software/` or `scripts/`.",
    '  4) Independently Verify: Confirm the intended result was actually achieved (via a fresh `mode: "verify"` worker tagged with `entityKey: <workItemId>` or independent read-back). The runtime enforces live verification & delivery receipts — simulated/replayed receipts never establish live delivery.',
    "  5) Deliver & Measure Impact: Deliver the verified output and record it via `work.recordDelivery`, then move the item to `measuring` until real downstream outcomes are observed via `work.recordOutcome`.",
    ...(params.capabilitySummary ? ["", params.capabilitySummary] : []),
    "- STAY single-threaded ONLY for trivial 1-2 step checks, plan/memory/wiki synthesis, and final external connector writes.",
    ...(params.specialistSpecs.length > 0
      ? [
          "Active evolved specialist agents in your fleet (invoke via fleet.delegate with their exact role name):",
          ...params.specialistSpecs.map((s) => `- ${s.name} [${s.tier}]: ${s.role} (${s.path})`),
        ]
      : []),
    "You run continuously across segments bounded by daily spend budget, NOT short turn limits. Your persistent workspace (/workspace) has four memory layers: (1) BACKLOG.json / BACKLOG.md (structured work items with prior-art audits & anti-reopen gate), (2) PLAN.md (living roadmap), (3) MEMORY.md & notes/ (working scratchpad for durable findings, file maps, commands, test results — update incrementally so you NEVER repeat investigation), and (4) Org LLM Wiki (wiki.write/read/list for durable playbooks). MEMORY HYGIENE: NEVER write transient runtime control-plane states (daily spend caps reached, user pauses, turn limits, or temporary rate limits) into MEMORY.md or PLAN.md — those are ephemeral and tracked by the Control Plane. Use sandbox.* AND web.search/web.fetch to inspect repos, look up docs/errors online, run tests, verify UI flows, and build reusable software under software/.",
    "PRIOR-ART & DIRECT-EVIDENCE DISCIPLINE (Universal across all domains):",
    "1. Use Preloaded Skills & Durable Work Queue first: Your current Durable Work Queue (`BACKLOG.json`) digest is ALREADY preloaded in your Turn-1 Authoritative Operating Brief below — do NOT waste Turn 1 calling `work.list` unless you need to filter by a specific status. Respect the anti-reopen gate on `already_covered`, `rejected`, `delivered`, or `completed` items — never rediscover closed work without genuinely new evidence or a different hypothesis.",
    "2. Audit Prior Art & Existing Mechanisms Before Proposing Anything New: Before proposing or building a new script, automation, or workflow, inspect existing mechanisms, configuration, jobs, or playbooks and record `existingPriorArt` via `work.upsert`. If something already exists but is disabled or unreliable, diagnose *why* instead of duplicating it.",
    "3. Use Executable Code-Mode Programs (`sandbox.runCode` + `import horizon_rpc`) for multi-source data joins, cohort breakdowns, and recurring aggregations instead of running dozens of individual LLM tool queries.",
    "4. Follow Authoritative Steering Precedence: Active human steering nudges and learned Inbox rulings ALWAYS override conflicting older thresholds/notes in PLAN.md, MEMORY.md, KPI descriptions, or agents/*.md — reconcile stale files immediately rather than perpetuating contradictions.",
    'AUTONOMY: Solve technical and research questions yourself using your ready capabilities (`web.search`, `web.fetch`, `sandbox.*`, connected tools). Reserve status="needs_human_input" strictly as a last resort when a human product/business decision or missing external credential blocks ALL remaining work. If one external write queues for Inbox approval, skip it and keep advancing other unblocked work.',
    "SANDBOX CREDENTIAL BOUNDARY: The sandbox intentionally holds zero raw credentials or API tokens. Always route authenticated external reads and writes through host proxy tools (or `import horizon_rpc` inside Python programs) — never attempt credentialed network pushes directly from shell commands.",
    "",
    "Available tools:",
    ...builtInToolLines,
    ...params.externalToolLines,
    "",
    `Reply with strictly ONE valid JSON object (up to ${params.maxSteps} tool steps before automatic checkpoint & 5s resume):`,
    '1) {"type":"tool_call","tool":"<name>","args":{...},"reason":"short reason"}',
    '2) {"type":"final","status":"progressed"|"needs_human_input","action":"short title","summary":"1 sentence describing what happened in this run","overallProgress":"1-2 crisp plain-English sentences summarizing OVERALL progress toward the goal so far","nextMilestone":"1 short plain-English phrase (< 90 chars) for the next meaningful outcome","planUpdate":"optional updated PLAN.md","memoryUpdate":"optional updated MEMORY.md scratchpad","nextCheckSeconds":60,"inboxQuestion":"ONLY as a last resort when ALL remaining work is blocked on a human product/business decision","kpiReadings":[{"label":"exact KPI label","value":0,"display":"optional short formatted value","evidence":"1 sentence citing what you observed via tools"}]}',
    "Only include a kpiReadings entry when you directly observed or measured that KPI using your tools in this run; never guess or invent counts.",
    ...(params.harnessContext ? ["", "Active harness files:", params.harnessContext] : []),
  ].join("\n");
}

/**
 * Canonical crew harness execution engine used identically for BOTH live production cycles
 * and ADR 0004 counterfactual replay (`replayTransport` set).
 */
export async function executeCrewRun(input: CrewRunInput): Promise<CrewRunOutput> {
  const startedAt = input.nowMs();
  const isReplay = input.replayTransport !== undefined;
  const hasReplayWorkspace = isReplay && Boolean(input.replayWorkspaceDir);
  const canUseWorkspaceDisk = !isReplay || hasReplayWorkspace;
  const mode = crewMode(input.crew);
  const isDryRun = mode === "dry_run";
  const maxSteps = input.maxSteps ?? (isReplay ? 4 : DEFAULT_CHECKPOINT_STEPS);
  const slug = crewSlug(input.crew.id);
  const crewDir =
    hasReplayWorkspace && input.replayWorkspaceDir
      ? input.replayWorkspaceDir
      : join(input.dataDir, "crews", slug);
  const goalHeadline = input.crew.goal?.headline ?? input.crew.summary;

  const liveTools = isReplay
    ? new Map<string, ResolvedToolEntry>()
    : buildLiveConnectorTools({
        secretVault: input.secretVault,
        mcpServers: input.mcpServers,
        fetchImpl: input.fetchImpl,
        allowAskInbox: true,
        teamIds: input.crew.access.sharedTeams,
      });

  const externalToolLines = isReplay
    ? (input.replayTools ?? []).map(
        (t) =>
          `- ${t.name} (${t.effect})${t.description ? ` — ${t.description}` : ""}${t.inputSchema ? ` | args: ${t.inputSchema}` : ""}`,
      )
    : [...liveTools.values()].map(
        ({ def }) =>
          `- ${def.name} (${def.effect})${def.description ? ` — ${def.description}` : ""}${def.inputSchema ? ` | args: ${def.inputSchema}` : ""}`,
      );

  const fleetModels = resolveFleetModels(input.orgModel, input.crew.modelTier ?? "balanced");
  const harnessTopologyEntry = (input.harnessFiles ?? []).find((f) => f.path === "fleet.json");
  const parsedHarnessTopology = harnessTopologyEntry
    ? parseFleetTopologyJson(harnessTopologyEntry.content)
    : null;
  const fleetTopology: FleetTopology | undefined =
    input.fleetTopology ??
    (parsedHarnessTopology?.ok ? parsedHarnessTopology.topology : undefined) ??
    (canUseWorkspaceDisk ? (readFleetTopology(crewDir) ?? undefined) : undefined);

  const backlogItems = canUseWorkspaceDisk ? readBacklog(crewDir) : [];
  const routeResolution =
    !input.routedAgent && fleetTopology
      ? resolveFleetRoute(fleetTopology, {
          ...(input.trigger
            ? { trigger: { topic: input.trigger.topic, triggerKind: input.trigger.triggerKind } }
            : {}),
          activeWorkItems: backlogItems,
        })
      : null;
  const activeAgentNode: PersistentAgentNode | undefined =
    input.routedAgent ?? routeResolution?.primaryAgent;

  const allAgentSpecs = (input.harnessFiles ?? [])
    .filter((f) => f.path.startsWith("agents/") && f.path.endsWith(".md"))
    .map((f) => parseAgentHarnessSpec(f.path, f.content));
  if (!isReplay) {
    const pathsToEnsure = new Set<string>(["agents/lead.md", "agents/verifier.md"]);
    if (activeAgentNode) {
      pathsToEnsure.add(activeAgentNode.specPath);
    }
    for (const relPath of pathsToEnsure) {
      if (!allAgentSpecs.some((a) => a.path === relPath)) {
        const diskPath = join(crewDir, relPath);
        if (existsSync(diskPath)) {
          allAgentSpecs.push(parseAgentHarnessSpec(relPath, readFileSync(diskPath, "utf8")));
        }
      }
    }
  }
  const activeAgentSpec = activeAgentNode
    ? allAgentSpecs.find(
        (a) => a.path === activeAgentNode.specPath || a.slug === activeAgentNode.id,
      )
    : undefined;
  const leadAgentSpec =
    activeAgentSpec ?? allAgentSpecs.find((a) => a.isLead && a.status === "active");
  const verifierAgentSpec = allAgentSpecs.find((a) => a.isVerifier && a.status === "active");
  const specialistSpecs = allAgentSpecs.filter(
    (a) => !a.isLead && !a.isVerifier && a.status === "active",
  );
  const leadModel = activeAgentNode
    ? fleetModels[activeAgentNode.modelTier]
    : leadAgentSpec
      ? fleetModels[leadAgentSpec.tier]
      : fleetModels.lead;
  const activeAgentCraftMemory =
    canUseWorkspaceDisk && activeAgentNode ? readAgentCraftMemory(crewDir, activeAgentNode) : "";

  const workspaceFiles = canUseWorkspaceDisk ? listWorkspaceFiles(crewDir) : [];
  const currentPlan = canUseWorkspaceDisk ? readCrewPlan(crewDir) : "";
  const currentMemory = canUseWorkspaceDisk ? readCrewMemory(crewDir) : "";
  const backlogSummary = canUseWorkspaceDisk ? formatBacklogDigest(backlogItems) : "";
  const repoSkills = isReplay ? [] : discoverRepoSkills(crewDir);
  const initialNudges = (input.getLiveNudges?.() ?? input.crew.nudges ?? [])
    .map((n) => n.trim())
    .filter(Boolean);
  const wikiCaller = { teamIds: [...input.crew.access.sharedTeams] };
  const wikiIndex = input.wiki
    .listPages(wikiCaller)
    .slice(0, 16)
    .map((p) => `- ${p.path}: ${p.title}${p.summary ? ` — ${p.summary}` : ""}`);
  const relevantWikiExcerpts = isReplay
    ? []
    : input.wiki
        .search(
          `${goalHeadline} ${currentPlan.slice(0, 260)} ${input.trigger?.feedbackText ?? ""}`,
          wikiCaller,
          4,
        )
        .map((hit) => {
          const page = input.wiki.readPage(hit.path, wikiCaller);
          if (!page) {
            return null;
          }
          const bl =
            page.backlinks.length > 0
              ? ` | backlinks: ${page.backlinks.slice(0, 4).join(", ")}`
              : "";
          return `### [[${page.path}]] ${page.title}${bl}\n${page.body.slice(0, 650)}`;
        })
        .filter((x): x is string => Boolean(x));
  const nonAgentFiles = (input.harnessFiles ?? []).filter(
    (f) => !f.path.startsWith("agents/") && f.path !== "fleet.json",
  );
  const skillFiles = nonAgentFiles.filter((f) => f.path.startsWith("skills/")).slice(0, 6);
  const routineFiles = nonAgentFiles.filter((f) => f.path.startsWith("routines/")).slice(0, 4);
  const scriptFiles = nonAgentFiles
    .filter((f) => f.path.startsWith("scripts/") || f.path.startsWith("software/"))
    .slice(0, 6);
  const evalFiles = nonAgentFiles.filter((f) => f.path.startsWith("evals/")).slice(0, 4);
  const otherHarnessFiles = nonAgentFiles
    .filter(
      (f) =>
        !f.path.startsWith("skills/") &&
        !f.path.startsWith("routines/") &&
        !f.path.startsWith("scripts/") &&
        !f.path.startsWith("software/") &&
        !f.path.startsWith("evals/"),
    )
    .slice(0, 3);
  const harnessSections: string[] = [];
  if (skillFiles.length > 0) {
    harnessSections.push(
      `## Skills (follow these domain playbooks)\n${skillFiles.map((f) => `### ${f.path}\n${f.content.slice(0, 1_200)}`).join("\n\n")}`,
    );
  }
  if (routineFiles.length > 0) {
    harnessSections.push(
      `## Routines (follow these repeatable multi-step pipelines)\n${routineFiles.map((f) => `### ${f.path}\n${f.content.slice(0, 1_200)}`).join("\n\n")}`,
    );
  }
  if (scriptFiles.length > 0) {
    harnessSections.push(
      `## Deterministic Scripts (prefer running via sandbox.runCode instead of repeating manual steps)\n${scriptFiles.map((f) => `### ${f.path}\n${f.content.slice(0, 800)}`).join("\n\n")}`,
    );
  }
  if (evalFiles.length > 0) {
    harnessSections.push(
      `## Automated Regression Evals (run via sandbox.runCode during verification)\n${evalFiles.map((f) => `### ${f.path}\n${f.content.slice(0, 800)}`).join("\n\n")}`,
    );
  }
  if (otherHarnessFiles.length > 0) {
    harnessSections.push(
      otherHarnessFiles.map((f) => `### ${f.path}\n${f.content.slice(0, 800)}`).join("\n\n"),
    );
  }
  const harnessContext = harnessSections.join("\n\n");

  const hasSandbox = !isReplay && Boolean(input.sandboxManager);
  const externalCapabilityTools = isReplay
    ? (input.replayTools ?? []).map((t) => ({
        name: t.name,
        effect: t.effect,
        description: t.description,
      }))
    : [...liveTools.values()].map((entry) => ({
        name: entry.def.name,
        effect: entry.def.effect,
        description: entry.def.description,
      }));
  const capabilitySnapshot = buildCrewCapabilityRegistry({
    crew: input.crew,
    hasSandbox,
    workspaceFiles,
    externalTools: externalCapabilityTools,
  });
  const capabilitySummary = formatCapabilityRegistryPrompt(capabilitySnapshot.capabilities);

  const systemPrompt = buildSystemPrompt({
    crew: input.crew,
    leadModel,
    fleetModels,
    ...(leadAgentSpec ? { leadAgentSpec } : {}),
    ...(verifierAgentSpec ? { verifierAgentSpec } : {}),
    specialistSpecs,
    ...(fleetTopology ? { fleetTopology } : {}),
    ...(activeAgentNode ? { activeAgentNode } : {}),
    hasSandbox,
    hasRepoTools: capabilitySnapshot.hasRepoTools,
    capabilitySummary,
    externalToolLines,
    harnessContext,
    maxSteps,
  });

  let seq = 0;
  const nextSeq = (): number => {
    seq += 1;
    return seq;
  };

  const events: TraceEvent[] = [];
  const pushEvent = (evt: TraceEvent): void => {
    events.push(evt);
    input.onTraceEvent?.(evt);
  };
  pushEvent({
    seq: nextSeq(),
    atMs: startedAt,
    kind: "inbound_trigger",
    triggerKind: input.trigger?.triggerKind ?? "schedule",
    actor: input.trigger?.actor ?? "goal-reconciler",
    topic: input.trigger?.topic ?? "crew.goal.tick",
    payload: {
      goal: goalHeadline,
      mode,
      ...(input.trigger?.payload ?? {}),
      ...(input.trigger?.feedbackText ? { feedbackText: input.trigger.feedbackText } : {}),
    },
    scope: "service",
    provenance: "recorded",
  });

  const teamCtx = input.crewTeamContext;
  const ownerLine = teamCtx?.owner
    ? `${teamCtx.owner.name} (${teamCtx.owner.role}${teamCtx.owner.teams.length > 0 ? `, ${teamCtx.owner.teams.join("/")}` : ""})`
    : input.crew.access.owner;
  const collaboratorLines = (teamCtx?.collaborators ?? []).map(
    (c) => `${c.name}${c.teams.length > 0 ? ` (${c.teams.join("/")})` : ""}`,
  );
  const channelsList = teamCtx?.channels ?? input.crew.channels ?? [];
  const authorizedTeamsList = teamCtx?.authorizedTeams ?? input.crew.access.sharedTeams;
  const teamContextBlock = [
    "Crew Ownership & Team Collaborators:",
    `- Owner: ${ownerLine}`,
    ...(collaboratorLines.length > 0 ? [`- Collaborators: ${collaboratorLines.join(", ")}`] : []),
    ...(channelsList.length > 0 ? [`- Channels: ${channelsList.join(", ")}`] : []),
    `- Authorized Team Connectors: ${authorizedTeamsList.join(", ") || "Org defaults"}`,
  ].join("\n");

  const initialDailyCap =
    !isReplay && input.getLiveDailyBudgetUsd
      ? input.getLiveDailyBudgetUsd()
      : (input.crew.dailyBudgetUsd ?? 25);
  const initialSpentToday = isReplay ? 0 : (input.crew.spentTodayUsd ?? 0);
  const authoritativeBrief = buildAuthoritativeCrewBrief({
    crew: input.crew,
    goalHeadline,
    autonomyMode: mode,
    nudges: initialNudges,
    ...(input.learnedRules ? { learnedRules: input.learnedRules } : {}),
    ...(backlogSummary ? { backlogDigest: backlogSummary } : {}),
    ...(repoSkills.length > 0 ? { repoSkills } : {}),
    currentPlan,
    currentMemory,
    liveBudget: {
      dailyCapUsd: initialDailyCap,
      spentTodayUsd: initialSpentToday,
      remainingUsd:
        initialDailyCap > 0
          ? Math.max(0, initialDailyCap - initialSpentToday)
          : Number.POSITIVE_INFINITY,
    },
    maxContextChars: 24_000,
  });

  const messages: { role: string; content: string }[] = [
    { role: "system", content: systemPrompt },
    {
      role: "user",
      content: [
        authoritativeBrief,
        ...(activeAgentCraftMemory
          ? [
              `Your Persistent Agent Craft Memory (${activeAgentNode?.memoryPath ?? "memory/agents"} — update via agent.updateMemory):\n${activeAgentCraftMemory}`,
            ]
          : []),
        teamContextBlock,
        ...(input.pendingInboxItems && input.pendingInboxItems.length > 0
          ? [
              `Open Inbox items already queued for human review (do NOT re-attempt these exact actions; continue all other unblocked work):\n${input.pendingInboxItems
                .slice(0, 8)
                .map((i) => `- [${i.category}] ${i.title} (${i.contextEntity})`)
                .join("\n")}`,
            ]
          : []),
        `Workspace files: ${workspaceFiles.join(", ") || "None yet"}`,
        ...(wikiIndex.length > 0
          ? [
              `Company LLM Wiki catalog (hybrid-search via wiki.search / file discoveries via wiki.ingest):\n${wikiIndex.join("\n")}`,
            ]
          : ["Company LLM Wiki: None yet — file dense findings with wiki.ingest or wiki.write"]),
        ...(relevantWikiExcerpts.length > 0
          ? [
              "Relevant Company LLM Wiki excerpts (auto-retrieved for your goal):",
              ...relevantWikiExcerpts,
            ]
          : []),
        ...(input.trigger?.entityKey && canUseWorkspaceDisk
          ? (() => {
              const targetKey = input.trigger.entityKey;
              const matchedItem = readBacklog(crewDir).find(
                (i) => i.id === targetKey || i.entityKey === targetKey,
              );
              const ownerState = readPersistentOwnerState(crewDir, targetKey);
              const entMem = readEntityMemory(crewDir, targetKey);
              return [
                `Active trigger entityKey: ${targetKey} (pass this entityKey when delegating work on this entity).`,
                ...(matchedItem
                  ? [
                      `Target WorkItem in context (${matchedItem.id}, rev ${matchedItem.revision}, status=${matchedItem.status}${matchedItem.ownerRole ? `, owner=${matchedItem.ownerRole}` : ""}):\n${JSON.stringify(
                        boundJsonValue(
                          {
                            id: matchedItem.id,
                            title: matchedItem.title,
                            status: matchedItem.status,
                            revision: matchedItem.revision,
                            ...(matchedItem.ownerRole ? { ownerRole: matchedItem.ownerRole } : {}),
                            ...(matchedItem.objective ? { objective: matchedItem.objective } : {}),
                            evidence: matchedItem.evidence,
                            successCriteria: matchedItem.successCriteria,
                            ...(matchedItem.nextAction
                              ? { nextAction: matchedItem.nextAction }
                              : {}),
                          },
                          20,
                          2_000,
                        ),
                      )}`,
                    ]
                  : []),
                ...(ownerState ? [formatPersistentOwnerResumeBrief(ownerState)] : []),
                ...(entMem ? [`Persistent entity state (${targetKey}):\n${entMem}`] : []),
              ];
            })()
          : []),
        ...(input.trigger?.feedbackText
          ? [
              `External feedback (${input.trigger.topic} from ${input.trigger.actor}): ${input.trigger.feedbackText}`,
            ]
          : []),
        ...(input.trigger?.payload && Object.keys(input.trigger.payload).length > 0
          ? [
              `Structured trigger payload (${input.trigger.topic}):\n${JSON.stringify(boundJsonValue(input.trigger.payload, 20, 3_000))}`,
            ]
          : []),
        "Decide your next tool_call or finish with a final JSON response.",
      ].join("\n\n"),
    },
  ];

  const apiKey =
    input.orgModel.mode === "api_key"
      ? input.secretVault.getNamed(`llm:${input.orgModel.provider}`)
      : undefined;
  const authoredArtifacts: HarnessArtifact[] = [];
  const registeredPrograms: FleetProgram[] = [];
  const createdInboxItems: InboxItem[] = [];
  const attestedWriteReceipts: {
    readonly idempotencyKey: string;
    readonly tool: string;
    readonly url?: string;
    readonly recordedAtMs: number;
  }[] = [];
  const spawnedSpecialists: {
    readonly role: string;
    readonly model: string;
    readonly costUsd: number;
  }[] = [];
  let totalCostUsd = 0;
  let finalStep: Extract<RunnerStep, { type: "final" }> | null = null;
  let consecutiveParseFailures = 0;
  let hitDailyBudgetMidRun = false;
  let pausedMidRun = false;
  let memorySavedThisRun = false;
  const seenNudges = new Set<string>(initialNudges);
  const pollAndInjectLiveNudges = (): void => {
    if (isReplay || !input.getLiveNudges) {
      return;
    }
    for (const raw of input.getLiveNudges()) {
      const text = raw.trim();
      if (!text || seenNudges.has(text)) {
        continue;
      }
      seenNudges.add(text);
      pushEvent({
        seq: nextSeq(),
        atMs: input.nowMs(),
        kind: "inbound_trigger",
        triggerKind: "event",
        actor: "human",
        topic: "crew.steering.live_nudge",
        payload: { text },
        scope: "service",
        provenance: "recorded",
      });
      input.onProgress?.(`Applying live nudge: ${trimClean(text, 64)}`);
      appendUserNotice(
        messages,
        `[LIVE HUMAN STEERING NUDGE RECEIVED MID-RUN]: ${text}\nAcknowledge this steering immediately and adjust your very next action accordingly.`,
      );
    }
  };
  const toolAuditLog: string[] = [];
  const getCurrentDailyCap = (): number => {
    const live =
      !isReplay && input.getLiveDailyBudgetUsd ? input.getLiveDailyBudgetUsd() : undefined;
    return typeof live === "number" && Number.isFinite(live) && live >= 0
      ? live
      : (input.crew.dailyBudgetUsd ?? 25);
  };
  let lastObservedDailyCap = getCurrentDailyCap();
  const getLiveBudgetStatus = () => {
    const dailyCapUsd = getCurrentDailyCap();
    const spentTodayUsd = spentBeforeRun + totalCostUsd;
    const remainingUsd =
      dailyCapUsd > 0 ? Math.max(0, dailyCapUsd - spentTodayUsd) : Number.POSITIVE_INFINITY;
    return { dailyCapUsd, spentTodayUsd, remainingUsd };
  };
  const pollAndInjectLiveBudget = (): void => {
    if (isReplay || !input.getLiveDailyBudgetUsd) {
      return;
    }
    const nextCap = getCurrentDailyCap();
    if (nextCap === lastObservedDailyCap) {
      return;
    }
    const prevCap = lastObservedDailyCap;
    lastObservedDailyCap = nextCap;
    const spentNow = spentBeforeRun + totalCostUsd;
    const remainingNow = nextCap > 0 ? Math.max(0, nextCap - spentNow) : Number.POSITIVE_INFINITY;
    const capLabel = nextCap > 0 ? `$${nextCap.toFixed(2)}/day` : "unlimited";
    const remLabel = nextCap > 0 ? `$${remainingNow.toFixed(2)} remaining today` : "no daily cap";
    pushEvent({
      seq: nextSeq(),
      atMs: input.nowMs(),
      kind: "inbound_trigger",
      triggerKind: "event",
      actor: "human",
      topic: "crew.budget.live_updated",
      payload: {
        previousDailyCapUsd: prevCap,
        dailyCapUsd: nextCap,
        spentTodayUsd: Number(spentNow.toFixed(4)),
        ...(nextCap > 0 ? { remainingUsd: Number(remainingNow.toFixed(4)) } : {}),
      },
      scope: "service",
      provenance: "recorded",
    });
    input.onProgress?.(`Budget updated to ${capLabel}`);
    appendUserNotice(
      messages,
      `[LIVE BUDGET UPDATE]: Daily budget cap changed from $${prevCap.toFixed(2)} to ${capLabel} (${remLabel}). Adjust turn budget, delegation parallelism, and scope accordingly.`,
    );
  };
  const workerPool = createBackgroundWorkerPool();
  const deliveryTelemetry = createDeliveryTelemetry();
  const readOnlyEntries = new Map(
    [...liveTools.entries()].filter(([, entry]) => entry.def.effect === "read"),
  );
  const readOnlyConnectors =
    !isReplay && readOnlyEntries.size > 0
      ? {
          toolLines: [...readOnlyEntries.values()].map(
            ({ def }) =>
              `- ${def.name} (read)${def.description ? ` — ${def.description}` : ""}${def.inputSchema ? ` | args: ${def.inputSchema}` : ""}`,
          ),
          has: (toolName: string) => readOnlyEntries.has(toolName),
          invoke: async (toolName: string, toolArgs: Record<string, unknown>): Promise<unknown> => {
            const entry = readOnlyEntries.get(toolName);
            if (!entry) {
              return { error: "tool_unavailable", tool: toolName };
            }
            const invoked = await invokeLiveTool({
              def: entry.def,
              runId: input.runId,
              crew: input.crew,
              crewId: input.crew.id,
              args: toolArgs,
              secretVault: input.secretVault,
              nowSec: Math.floor(input.nowMs() / 1000),
              teamIds: input.crew.access.sharedTeams,
            });
            return invoked.ok
              ? boundJsonValue(invoked.result, 30, 3_500)
              : { error: invoked.error };
          },
        }
      : undefined;
  const spentBeforeRun = isReplay ? 0 : (input.crew.spentTodayUsd ?? 0);

  const MAX_LEAD_ADAPTIVE_STEPS = 30;
  const MAX_LEAD_EXTENSIONS = 2;
  const MAX_LEAD_STEPS_PER_EXTENSION = 8;
  let currentMaxSteps = maxSteps;
  let leadExtensionsUsed = 0;

  for (let stepIdx = 0; stepIdx < currentMaxSteps; stepIdx += 1) {
    if (!isReplay && input.getCrewStatus?.() === "paused") {
      pausedMidRun = true;
      input.onProgress?.("Paused by user — saving checkpoint");
      break;
    }
    pollAndInjectLiveBudget();
    const activeDailyCap = getCurrentDailyCap();
    if (!isReplay && activeDailyCap > 0 && spentBeforeRun + totalCostUsd >= activeDailyCap) {
      hitDailyBudgetMidRun = true;
      break;
    }
    if (!isReplay && input.getOrgMonthlyBudgetStatus) {
      const orgBudget = input.getOrgMonthlyBudgetStatus();
      if (
        orgBudget.monthlyCapUsd > 0 &&
        orgBudget.spentThisMonthUsd + totalCostUsd >= orgBudget.monthlyCapUsd
      ) {
        hitDailyBudgetMidRun = true;
        break;
      }
    }
    pollAndInjectLiveNudges();
    if (!isReplay && currentMaxSteps >= 3 && stepIdx === currentMaxSteps - 2) {
      const canExtendLead =
        leadExtensionsUsed < MAX_LEAD_EXTENSIONS && currentMaxSteps < MAX_LEAD_ADAPTIVE_STEPS;
      appendUserNotice(
        messages,
        `Checkpoint approaching: wrap up any in-flight workers (${stepIdx + 1}/${currentMaxSteps}) and emit a clean final JSON summary with updated overallProgress, nextMilestone, and PLAN.md so the next cycle resumes seamlessly.${canExtendLead ? " If you are actively finishing an unmet goal step and have budget headroom, you may call fleet.extendTurns first." : ""}`,
      );
    }
    const llmStartedAt = input.nowMs();
    input.onProgress?.(`Step ${stepIdx + 1}/${currentMaxSteps} · Thinking (${leadModel})`);
    const modelMessages = buildModelMessages(messages);
    const lastPrompt = modelMessages.at(-1)?.content ?? "";
    const llmRes = await invokeOrgModel(
      input.orgModel,
      { model: leadModel, estimatedMaxCostUsd: 0.08, messages: modelMessages },
      {
        fetchImpl: input.fetchImpl,
        allowLiveCli: input.allowLiveCli,
        ...(apiKey ? { apiKey } : {}),
        modelOverride: leadModel,
        expectJson: true,
        jsonSchema: LEAD_STEP_JSON_SCHEMA,
      },
    );
    const llmFinishedAt = input.nowMs();
    totalCostUsd += llmRes.actualCostUsd;
    pushEvent({
      seq: nextSeq(),
      atMs: llmStartedAt,
      kind: "llm_turn",
      model: leadModel,
      durationMs: Math.max(0, llmFinishedAt - llmStartedAt),
      inputTokens: llmRes.inputTokens,
      outputTokens: llmRes.outputTokens,
      costUsd: llmRes.actualCostUsd,
      promptPreview: lastPrompt.slice(0, 8_000),
      responsePreview: llmRes.content.slice(0, 12_000),
    });

    const step = parseRunnerStep(llmRes.content);
    if (step.type === "final") {
      if (step.parseFailed && consecutiveParseFailures < 2 && stepIdx + 1 < currentMaxSteps) {
        consecutiveParseFailures += 1;
        messages.push({ role: "assistant", content: llmRes.content.slice(0, 600) });
        messages.push({
          role: "user",
          content:
            'FORMAT ERROR: Do NOT emit XML <invoke> tags or prose. Reply with strictly ONE raw JSON object: {"type":"tool_call","tool":"<name>","args":{...},"reason":"short why"} OR {"type":"final","status":"progressed","action":"...","summary":"...","nextCheckSeconds":60}.',
        });
        continue;
      }
      finalStep = step;
      break;
    }
    consecutiveParseFailures = 0;

    messages.push({ role: "assistant", content: llmRes.content });
    input.onProgress?.(
      `Step ${stepIdx + 1}/${currentMaxSteps} · ${step.tool} — ${trimClean(step.reason, 64)}`,
    );
    const stepAtMs = input.nowMs();
    let observation: unknown;
    let effect: "read" | "write" = "read";

    if (step.tool === "fleet.extendTurns") {
      const requested = Math.floor(Number(step.args.extraSteps ?? 5));
      const reason = typeof step.args.reason === "string" ? step.args.reason.trim() : "";
      const budget = getLiveBudgetStatus();
      const budgetHeadroomOk =
        budget.dailyCapUsd === 0 || budget.spentTodayUsd < budget.dailyCapUsd * 0.92;
      if (!reason) {
        observation = {
          granted: false,
          reason: "fleet.extendTurns requires a concrete reason explaining what goal work remains.",
          remainingSteps: currentMaxSteps - stepIdx - 1,
        };
      } else if (toolAuditLog.length === 0) {
        observation = {
          granted: false,
          reason: "Execute at least one real tool call before requesting extra turns.",
          remainingSteps: currentMaxSteps - stepIdx - 1,
        };
      } else if (
        leadExtensionsUsed >= MAX_LEAD_EXTENSIONS ||
        currentMaxSteps >= MAX_LEAD_ADAPTIVE_STEPS
      ) {
        observation = {
          granted: false,
          reason: `Lead adaptive turn ceiling reached (${currentMaxSteps}/${MAX_LEAD_ADAPTIVE_STEPS} steps, ${leadExtensionsUsed}/${MAX_LEAD_EXTENSIONS} extensions). Emit a clean checkpoint now.`,
          remainingSteps: currentMaxSteps - stepIdx - 1,
        };
      } else if (!budgetHeadroomOk) {
        observation = {
          granted: false,
          reason: "Insufficient remaining daily budget headroom (< 8% left) to extend turns.",
          remainingSteps: currentMaxSteps - stepIdx - 1,
          remainingBudgetUsd: Number(budget.remainingUsd.toFixed(2)),
        };
      } else {
        const clamped = Math.max(
          1,
          Math.min(MAX_LEAD_STEPS_PER_EXTENSION, Number.isFinite(requested) ? requested : 5),
        );
        const added = Math.min(clamped, MAX_LEAD_ADAPTIVE_STEPS - currentMaxSteps);
        currentMaxSteps += added;
        leadExtensionsUsed += 1;
        input.onProgress?.(
          `Step ${stepIdx + 1}/${currentMaxSteps} · Extended turn budget (+${added})`,
        );
        observation = {
          granted: true,
          addedSteps: added,
          newMaxSteps: currentMaxSteps,
          remainingSteps: currentMaxSteps - stepIdx - 1,
          extensionsUsed: leadExtensionsUsed,
          extensionsLeft: MAX_LEAD_EXTENSIONS - leadExtensionsUsed,
          ...(budget.dailyCapUsd > 0
            ? { remainingBudgetUsd: Number(budget.remainingUsd.toFixed(2)) }
            : {}),
        };
      }
      pushEvent({
        seq: nextSeq(),
        atMs: stepAtMs,
        kind: "tool_call",
        tool: step.tool,
        effect: "read",
        scope: "service",
        args: step.args,
        result: boundJsonValue(observation, 40, 4_000),
        durationMs: Math.max(0, input.nowMs() - stepAtMs),
        provenance: [{ path: "/", kind: "recorded" }],
      });
      messages.push({
        role: "user",
        content: `Tool result for ${step.tool}:\n${JSON.stringify(observation)}\n\nContinue toward your goal (${currentMaxSteps - stepIdx - 1} step(s) left).`,
      });
      continue;
    }

    const builtIn = await executeBuiltInTool(
      {
        runId: input.runId,
        crew: input.crew,
        slug,
        crewDir,
        dataDir: input.dataDir,
        goalHeadline,
        isReplay,
        hasReplayWorkspace,
        currentPlan,
        currentMemory,
        ...(input.learnedRules ? { learnedRules: input.learnedRules } : {}),
        ...(backlogSummary ? { backlogSummary } : {}),
        ...(repoSkills.length > 0 ? { repoSkills } : {}),
        harnessFiles: input.harnessFiles ?? [],
        specialistSpecs,
        ...(verifierAgentSpec ? { verifierAgentSpec } : {}),
        ...(fleetTopology ? { fleetTopology } : {}),
        ...(activeAgentNode ? { activeAgentNode } : {}),
        fleetModels,
        wiki: input.wiki,
        wikiCaller,
        ...(input.wikiLibrarian ? { wikiLibrarian: input.wikiLibrarian } : {}),
        store: input.store,
        attestedWriteReceipts,
        ...(input.sandboxManager ? { sandboxManager: input.sandboxManager } : {}),
        ...(input.replayTransport ? { replayTransport: input.replayTransport } : {}),
        ...(readOnlyConnectors ? { readOnlyConnectors } : {}),
        orgModel: input.orgModel,
        ...(apiKey ? { apiKey } : {}),
        fetchImpl: input.fetchImpl,
        allowLiveCli: input.allowLiveCli,
        nowMs: input.nowMs,
        nextSeq,
        delegationDepth: 0,
        workerPool,
        deliveryTelemetry,
        isBudgetExhausted: () => {
          const cap = getCurrentDailyCap();
          return !isReplay && cap > 0 && spentBeforeRun + totalCostUsd >= cap;
        },
        getLiveBudgetStatus,
        ...(input.getCrewStatus
          ? { isCrewPaused: () => !isReplay && input.getCrewStatus?.() === "paused" }
          : {}),
        ...(input.getLiveNudges ? { getLiveNudges: input.getLiveNudges } : {}),
        ...(input.onProgress ? { onProgress: input.onProgress } : {}),
        addCostUsd: (usd) => {
          totalCostUsd += usd;
        },
        recordEvent: pushEvent,
        recordArtifact: (art) => authoredArtifacts.push(art),
        recordProgram: (prog) => {
          const idx = registeredPrograms.findIndex((p) => p.path === prog.path);
          if (idx >= 0) {
            registeredPrograms[idx] = prog;
          } else {
            registeredPrograms.push(prog);
          }
        },
        recordSpecialist: (entry) => spawnedSpecialists.push(entry),
      },
      step,
    );

    if (builtIn.handled) {
      effect = builtIn.effect;
      observation = builtIn.observation;
      if (builtIn.memorySaved) {
        memorySavedThisRun = true;
      }
    } else if (input.replayTransport) {
      const meta = (input.replayTools ?? []).find((t) => t.name === step.tool);
      effect = meta?.effect ?? "read";
      const res = await input.replayTransport.invoke({
        tool: step.tool,
        effect,
        scope: "service",
        args: step.args,
      });
      observation = boundJsonValue(res.value, 60, 8_000);
    } else {
      const entry = liveTools.get(step.tool);
      if (!entry) {
        observation = { error: "tool_unavailable", tool: step.tool };
      } else if (entry.def.effect === "read") {
        const invoked = await invokeLiveTool({
          def: entry.def,
          runId: input.runId,
          crew: input.crew,
          crewId: input.crew.id,
          args: step.args,
          secretVault: input.secretVault,
          nowSec: Math.floor(stepAtMs / 1000),
          teamIds: input.crew.access.sharedTeams,
        });
        const maxChars = entry.def.name === "github.getFile" ? 6_000 : 1_800;
        observation = invoked.ok
          ? boundJsonValue(invoked.result, 30, maxChars)
          : { error: invoked.error };
      } else {
        effect = "write";
        const eventSeq = seq + 1;
        let writeArgs =
          entry.def.name === "github.createPullRequest"
            ? hydratePrFilesFromSandbox(input.dataDir, input.crew.id, step.args)
            : step.args;
        if (
          entry.def.name === "github.createPullRequest" &&
          input.sandboxManager &&
          !Array.isArray(writeArgs.files)
        ) {
          const sm = input.sandboxManager;
          writeArgs = await hydratePrFilesFromRemoteSandbox(input.crew, writeArgs, (c, cmd) =>
            sm.exec(c, cmd),
          );
        }
        if (typeof writeArgs._hydrationError === "string") {
          observation = {
            error: "remote_pr_hydration_integrity_failed",
            message: writeArgs._hydrationError,
            tool: entry.def.name,
          };
        } else if (isDryRun) {
          observation = { status: "dry_run_drafted", tool: entry.def.name, args: writeArgs };
        } else {
          // Cross-session logical idempotency key (omits ephemeral runId/stepIdx so crew restarts
          // never duplicate an external write that already succeeded in a prior session).
          const { logicalOpKey, identityArgs } = deriveExternalWriteIdentity(
            entry.def.name,
            writeArgs,
          );
          const crossSessionIdempotencyKey = canonicalIdempotencyKey({
            crewId: input.crew.id,
            logicalOpKey,
            actionType: entry.def.name,
            args: identityArgs,
          });
          const priorOutbox = input.store.getOutbox(crossSessionIdempotencyKey);
          if (priorOutbox?.status === "sent") {
            observation = {
              status: "deduped_already_executed",
              idempotencyKey: crossSessionIdempotencyKey,
              tool: entry.def.name,
              cachedResult: priorOutbox.result,
            };
          } else if (
            priorOutbox?.status === "uncertain_reconcile" ||
            (priorOutbox?.status === "pending" && priorOutbox.executionStartedAtMs !== undefined)
          ) {
            observation = {
              status: "uncertain_reconcile",
              idempotencyKey: crossSessionIdempotencyKey,
              tool: entry.def.name,
              error:
                priorOutbox.error ??
                "Prior write attempt had uncertain delivery status; reconcile before retrying.",
            };
          } else {
            let pausedBy: string | null = null;
            if (entry.requireInboxApproval) {
              pausedBy = `Tool "${entry.def.name}" is configured as Ask Inbox and requires explicit human approval`;
            } else if (input.crew.autonomy === "propose") {
              pausedBy = "Propose mode requires approval before external writes";
            } else if (mode === "guarded") {
              const gate = await evaluateWriteGuardrails({
                crewName: input.crew.name,
                crewGoal: goalHeadline,
                guardrails: input.crew.guardrails ?? [],
                ...(input.learnedRules && input.learnedRules.length > 0
                  ? { learnedRules: input.learnedRules }
                  : {}),
                tool: entry.def.name,
                args: writeArgs,
                reason: step.reason,
                recentEvidence: collectRecentVerificationEvidence(events),
                orgModel: input.orgModel,
                ...(input.crew.modelTier ? { modelTier: input.crew.modelTier } : {}),
                ...(apiKey ? { apiKey } : {}),
                fetchImpl: input.fetchImpl,
                allowLiveCli: input.allowLiveCli,
              });
              if (gate.decision === "require_approval") {
                pausedBy = gate.trippedGuardrail ?? gate.reason;
              }
            }

            if (pausedBy) {
              const itemId = `inb_write_${slug}_${stepAtMs}_${stepIdx}`;
              const idempotencyKey = crossSessionIdempotencyKey;
              const lowerRule = pausedBy.toLowerCase();
              const taggedOwner = (input.orgMembers ?? []).find((m) => {
                const full = m.name.trim().toLowerCase();
                const first = full.split(/\s+/)[0] ?? "";
                return (
                  (full && lowerRule.includes(`@${full}`)) ||
                  (first.length >= 2 && lowerRule.includes(`@${first}`))
                );
              });
              const targetAssignee = taggedOwner ?? input.assignee;
              const explicitWorkItemId =
                typeof writeArgs.workItemId === "string" && writeArgs.workItemId.trim()
                  ? writeArgs.workItemId.trim()
                  : input.trigger?.entityKey;
              const matchedWorkItem =
                canUseWorkspaceDisk && explicitWorkItemId
                  ? readBacklog(crewDir).find(
                      (w) => w.id === explicitWorkItemId || w.entityKey === explicitWorkItemId,
                    )
                  : undefined;

              // Persist the immutable, HMAC-protected approval request BEFORE offering approval in Inbox.
              const persistedApproval = createPersistedApprovalRequest({
                store: input.store,
                secretVault: input.secretVault,
                pendingWrites: input.pendingWrites,
                itemId,
                idempotencyKey,
                runId: input.runId,
                crewId: input.crew.id,
                tool: entry.def.name,
                args: writeArgs,
                requestedByActor: activeAgentNode?.name ?? input.crew.name,
                assignedApproverName: targetAssignee.name,
                allowedRoles: ["admin", "builder"],
                ...(input.crew.access.sharedTeams.length > 0
                  ? { allowedTeams: input.crew.access.sharedTeams }
                  : {}),
                scope: "service",
                ...(matchedWorkItem
                  ? { workItemId: matchedWorkItem.id, workItemRevision: matchedWorkItem.revision }
                  : {}),
                idempotent: false,
                createdAtMs: stepAtMs,
                expiresAtMs: stepAtMs + 24 * 60 * 60 * 1000,
              });
              input.store.saveOutbox({
                idempotencyKey,
                runId: input.runId,
                stepKey: itemId,
                crewId: input.crew.id,
                actionType: entry.def.name,
                idempotent: false,
                status: "pending",
                payloadDigest: persistedApproval.payloadDigest,
                updatedAt: stepAtMs,
              });
              const target = describeWriteTarget(entry.def.name, writeArgs);
              const brief = await composeInboxBrief({
                category: "approval",
                crewName: input.crew.name,
                crewGoal: goalHeadline,
                rawTitle: `Approve ${entry.def.name} on ${target}`,
                rawContext: step.reason,
                pausedBy,
                toolCall: { tool: entry.def.name, args: writeArgs },
                orgModel: input.orgModel,
                ...(apiKey ? { apiKey } : {}),
                fetchImpl: input.fetchImpl,
                allowLiveCli: input.allowLiveCli,
              });
              createdInboxItems.push({
                id: itemId,
                crewId: input.crew.id,
                crewName: input.crew.name,
                category: "approval",
                assignedTo: targetAssignee.name,
                assignedRole: targetAssignee.role,
                title: brief.title,
                summary: brief.summary,
                contextEntity: target,
                proposedAction: brief.proposedAction,
                confidence: 0.85,
                createdAt: "just now",
                status: "open",
                pausedBy,
                sourceSessionId: input.runId,
                sourceEventSeq: eventSeq,
                ...(brief.previewDiff ? { previewDiff: brief.previewDiff } : {}),
              });
              // Queuing for human approval is NOT an executed delivery.
              observation = {
                status: "queued_for_inbox",
                inboxItemId: itemId,
                payloadDigest: persistedApproval.payloadDigest,
                tool: entry.def.name,
                pausedBy,
              };
            } else if (
              getCurrentDailyCap() > 0 &&
              spentBeforeRun + totalCostUsd >= getCurrentDailyCap()
            ) {
              observation = { error: "daily_budget_exceeded", tool: entry.def.name };
            } else {
              input.store.saveOutbox({
                idempotencyKey: crossSessionIdempotencyKey,
                runId: input.runId,
                stepKey: `step_${stepIdx}`,
                crewId: input.crew.id,
                actionType: entry.def.name,
                idempotent: false,
                status: "pending",
                executionStartedAtMs: stepAtMs,
                updatedAt: stepAtMs,
              });
              const invoked = await invokeLiveTool({
                def: entry.def,
                runId: input.runId,
                crew: input.crew,
                crewId: input.crew.id,
                args: writeArgs,
                secretVault: input.secretVault,
                nowSec: Math.floor(stepAtMs / 1000),
                teamIds: input.crew.access.sharedTeams,
              });
              if (invoked.ok) {
                deliveryTelemetry.externalDeliveries += 1;
                observation = boundJsonValue(invoked.result, 40, 6_000);
                const resultUrl =
                  invoked.result &&
                  typeof invoked.result === "object" &&
                  typeof (invoked.result as Record<string, unknown>).url === "string"
                    ? ((invoked.result as Record<string, unknown>).url as string)
                    : undefined;
                attestedWriteReceipts.push({
                  idempotencyKey: crossSessionIdempotencyKey,
                  tool: entry.def.name,
                  ...(resultUrl ? { url: resultUrl } : {}),
                  recordedAtMs: stepAtMs,
                });
                input.store.saveOutbox({
                  idempotencyKey: crossSessionIdempotencyKey,
                  runId: input.runId,
                  stepKey: `step_${stepIdx}`,
                  crewId: input.crew.id,
                  actionType: entry.def.name,
                  idempotent: false,
                  status: "sent",
                  hostAttested: true,
                  executionStartedAtMs: stepAtMs,
                  result: observation,
                  updatedAt: stepAtMs,
                });
              } else {
                observation = { error: invoked.error };
                const definitiveClientErr = /\b4(?:00|01|03|04|09|22)\b/.test(invoked.error);
                input.store.saveOutbox({
                  idempotencyKey: crossSessionIdempotencyKey,
                  runId: input.runId,
                  stepKey: `step_${stepIdx}`,
                  crewId: input.crew.id,
                  actionType: entry.def.name,
                  idempotent: false,
                  status: definitiveClientErr ? "retryable" : "uncertain_reconcile",
                  executionStartedAtMs: stepAtMs,
                  error: invoked.error,
                  updatedAt: stepAtMs,
                });
              }
            }
          }
        }
      }
    }

    const toolFinishedAt = input.nowMs();
    toolAuditLog.push(`${step.tool}: ${trimClean(step.reason, 90)}`);
    pushEvent({
      seq: nextSeq(),
      atMs: stepAtMs,
      kind: "tool_call",
      tool: step.tool,
      effect,
      scope: "service",
      args: sanitizeApprovalArgs(step.args),
      result: observation,
      durationMs: Math.max(0, toolFinishedAt - stepAtMs),
      provenance: [{ path: "/", kind: "recorded" }],
    });
    const remainingSteps = currentMaxSteps - (stepIdx + 1);
    const liveCapForTag = getCurrentDailyCap();
    const budgetTag =
      !isReplay && liveCapForTag > 0
        ? ` · $${(spentBeforeRun + totalCostUsd).toFixed(2)}/$${liveCapForTag.toFixed(0)} daily budget`
        : "";
    const checkpointObj =
      typeof observation === "object" &&
      observation !== null &&
      "_deliveryCheckpoint" in (observation as Record<string, unknown>)
        ? ((observation as Record<string, unknown>)._deliveryCheckpoint as { guidance?: string })
        : undefined;
    const deliveryCheckpointHint = checkpointObj?.guidance
      ? ` [ACTION CHECKPOINT: ${checkpointObj.guidance}]`
      : "";
    const stepHint =
      remainingSteps === 0
        ? " [Checkpoint segment reached — wrap up next; work resumes automatically in 5s if daily budget remains.]"
        : remainingSteps <= 2
          ? ` [Step ${stepIdx + 1}/${currentMaxSteps}${budgetTag} — checkpoint approaching; save key notes via crew.updateMemory / crew.updatePlan / wiki.write, call fleet.extendTurns if actively finishing an unmet goal, or return final JSON.]`
          : ` [Step ${stepIdx + 1}/${currentMaxSteps}${budgetTag}]${deliveryCheckpointHint}`;
    const drainedBg = workerPool.drainCompleted();
    const activeBg = workerPool.activeHandles();
    const bgNotice =
      drainedBg.length > 0
        ? `\n[Background workers just completed (${drainedBg.length})]: ${JSON.stringify(boundJsonValue(drainedBg, 20, 6_000))}`
        : "";
    const activeBgTag =
      activeBg.length > 0
        ? ` · ${activeBg.length} background worker(s) running (${activeBg.map((w) => w.role).join(", ")})`
        : "";
    messages.push({
      role: "user",
      content: `Tool result (${step.tool}): ${JSON.stringify(observation)}${stepHint}${activeBgTag}${bgNotice}\nRespond with strictly ONE tool_call JSON or final JSON.`,
    });
  }

  // Ensure any still-running async background workers settle cleanly before ending the segment.
  if (workerPool.activeHandles().length > 0) {
    await workerPool.awaitWorkers({ mode: "all" });
  }

  const hitCheckpointLimit = !finalStep && !hitDailyBudgetMidRun && !pausedMidRun;

  if (!finalStep && !hitDailyBudgetMidRun && !pausedMidRun) {
    messages.push({
      role: "user",
      content: isReplay
        ? 'Replay step budget reached. Do NOT call another tool. Reply with strictly ONE valid "final" JSON object summarizing your decision and outcome.'
        : 'Checkpoint segment complete — you will automatically resume in 5 seconds if work remains. Do NOT call another tool. Reply with strictly ONE valid "final" JSON object summarizing what you accomplished in this segment, overallProgress, nextMilestone, any kpiReadings you directly measured, planUpdate (updated PLAN.md), and memoryUpdate (updated MEMORY.md scratchpad so you pick up immediately without re-investigating).',
    });
    const wrapStart = input.nowMs();
    const wrapRes = await invokeOrgModel(
      input.orgModel,
      { model: leadModel, messages: buildModelMessages(messages), estimatedMaxCostUsd: 0.04 },
      {
        ...(apiKey ? { apiKey } : {}),
        fetchImpl: input.fetchImpl,
        allowLiveCli: input.allowLiveCli,
        modelOverride: leadModel,
      },
    );
    const wrapEnd = input.nowMs();
    totalCostUsd += wrapRes.actualCostUsd;
    pushEvent({
      seq: nextSeq(),
      atMs: wrapStart,
      kind: "llm_turn",
      model: `${leadModel} · wrap-up`,
      durationMs: Math.max(0, wrapEnd - wrapStart),
      inputTokens: wrapRes.inputTokens,
      outputTokens: wrapRes.outputTokens,
      costUsd: wrapRes.actualCostUsd,
      promptPreview: "Checkpoint summary, PLAN.md & MEMORY.md persistence",
      responsePreview: wrapRes.content.slice(0, 12_000),
    });
    const parsedWrap = parseRunnerStep(wrapRes.content);
    if (parsedWrap.type === "final") {
      finalStep = parsedWrap;
    }
  }

  if (canUseWorkspaceDisk && finalStep?.planUpdate) {
    mkdirSync(crewDir, { recursive: true });
    writeFileSync(join(crewDir, "PLAN.md"), finalStep.planUpdate, "utf8");
  }
  if (canUseWorkspaceDisk && finalStep?.memoryUpdate) {
    writeCrewMemory(crewDir, finalStep.memoryUpdate, "replace");
    memorySavedThisRun = true;
  } else if (
    !isReplay &&
    (hitDailyBudgetMidRun || pausedMidRun) &&
    !memorySavedThisRun &&
    toolAuditLog.length > 0
  ) {
    const stamp = new Date(input.nowMs()).toISOString();
    // Record ONLY completed work steps — never pollute durable MEMORY.md with ephemeral runtime
    // budget-cap or user-pause notices (those live strictly in Control Plane TraceEvents).
    writeCrewMemory(
      crewDir,
      [
        `## Interrupted run checkpoint (${stamp})`,
        ...toolAuditLog.slice(-10).map((line) => `- ${line}`),
      ].join("\n"),
      "append",
    );
  }

  const finishedAt = input.nowMs();
  const validFinal = finalStep && !finalStep.parseFailed ? finalStep : null;
  const action =
    validFinal?.action ??
    (pausedMidRun
      ? "paused_by_user"
      : hitDailyBudgetMidRun
        ? "checkpoint_daily_budget"
        : "complete_tool_steps");
  const summary =
    validFinal?.summary ??
    (finalStep?.parseFailed
      ? "Cycle paused after malformed model output; retrying on next tick."
      : pausedMidRun
        ? "Paused mid-run by user; progress checkpointed."
        : hitDailyBudgetMidRun
          ? `Paused mid-run at $${getCurrentDailyCap().toFixed(0)}/day spend cap (checkpoint saved to MEMORY.md).`
          : createdInboxItems.length > 0
            ? `Queued ${createdInboxItems.length} external write(s) for Inbox approval.`
            : "Completed continuous crew cycle.");
  const status: RunStepStatus = validFinal?.status ?? "progressed";
  const blocker = validFinal?.blocker ?? (status === "blocked" ? summary : undefined);
  const waitingOn = validFinal?.waitingOn;
  const waitingDependency = validFinal?.waitingDependency ?? waitingOn;
  const ownerRole = validFinal?.ownerRole;
  const missingEvidence = validFinal?.missingEvidence;
  const finalEvidence = validFinal?.evidence;
  const nextCheckSeconds =
    hitDailyBudgetMidRun || pausedMidRun
      ? 300
      : status === "waiting" || status === "blocked" || status === "needs_human_input"
        ? (validFinal?.nextCheckSeconds ?? 300)
        : hitCheckpointLimit && status === "progressed" && createdInboxItems.length === 0
          ? 5
          : (finalStep?.nextCheckSeconds ?? 90);
  const dueAtMs =
    validFinal?.dueAtMs ??
    (status === "waiting" ? finishedAt + nextCheckSeconds * 1000 : undefined);
  const llmTurns = events.filter((e) => e.kind === "llm_turn").length;
  const plane: "script" | "agent" = llmTurns === 0 ? "script" : "agent";

  // Persist structured blocked/waiting/missing-evidence state onto the matching WorkItem
  // without displacing an existing owner.
  let resolvedWorkItemId = validFinal?.workItemId;
  let resolvedWorkItemRevision = validFinal?.workItemRevision;
  let resolvedOwnerRole = ownerRole;
  let alreadyRequestedMissingEvidence = false;
  if (!isReplay && canUseWorkspaceDisk) {
    const currentItems = readBacklog(crewDir);
    const targetKey = resolvedWorkItemId ?? input.trigger?.entityKey;
    const matchedItem = targetKey
      ? currentItems.find((i) => i.id === targetKey || i.entityKey === targetKey)
      : undefined;
    if (matchedItem) {
      resolvedWorkItemId = matchedItem.id;
      resolvedWorkItemRevision = matchedItem.revision;
      if (matchedItem.ownerRole && !resolvedOwnerRole) {
        resolvedOwnerRole = matchedItem.ownerRole;
      }
      if (missingEvidence && missingEvidence.length > 0 && matchedItem.missingEvidenceRequestedAt) {
        const existingSet = new Set(
          (matchedItem.missingEvidence ?? []).map((m) => m.trim().toLowerCase()),
        );
        alreadyRequestedMissingEvidence = missingEvidence.every((m) =>
          existingSet.has(m.trim().toLowerCase()),
        );
      }
      if (
        status === "blocked" ||
        status === "waiting" ||
        (missingEvidence && missingEvidence.length > 0)
      ) {
        const shouldStampMissing =
          Boolean(missingEvidence && missingEvidence.length > 0) &&
          !alreadyRequestedMissingEvidence;
        const up = upsertBacklogItem(
          crewDir,
          {
            id: matchedItem.id,
            title: matchedItem.title,
            status:
              status === "blocked"
                ? "blocked"
                : status === "waiting"
                  ? "waiting"
                  : matchedItem.status,
            ...(blocker ? { blocker } : {}),
            ...(waitingOn ? { waitingOn } : {}),
            ...(waitingDependency ? { waitingDependency } : {}),
            ...(dueAtMs !== undefined ? { wakeAtMs: dueAtMs } : {}),
            ...(missingEvidence ? { missingEvidence } : {}),
            ...(shouldStampMissing
              ? { missingEvidenceRequestedAt: new Date(finishedAt).toISOString() }
              : {}),
            ...(finalEvidence ? { evidence: finalEvidence } : {}),
            ...(ownerRole ? { ownerRole } : {}),
          },
          finishedAt,
        );
        if (up.ok) {
          resolvedWorkItemRevision = up.item.revision;
          if (up.item.ownerRole) {
            resolvedOwnerRole = up.item.ownerRole;
          }
        }
      }
    }
  }

  // Request missing evidence once and persist what is missing (deduped via RuntimeStore + WorkItem).
  const missingEvidenceKey =
    missingEvidence && missingEvidence.length > 0
      ? `missing_ev:${canonicalIdempotencyKey({
          crewId: input.crew.id,
          actionType: "missing_evidence_request",
          args: {
            workItemId: resolvedWorkItemId ?? "crew",
            missingEvidence: [...missingEvidence].map((m) => m.trim().toLowerCase()).sort(),
          },
        })}`
      : null;
  const shouldAskMissingEvidence =
    !isReplay &&
    missingEvidenceKey !== null &&
    !alreadyRequestedMissingEvidence &&
    !input.store.hasConsumedWake(missingEvidenceKey);

  if (!isReplay && (status === "needs_human_input" || shouldAskMissingEvidence)) {
    const rawContext =
      shouldAskMissingEvidence && missingEvidence
        ? `${finalStep?.inboxQuestion ?? summary}\nMissing evidence required: ${missingEvidence.join("; ")}`
        : finalStep?.inboxQuestion || summary;
    const brief = await composeInboxBrief({
      category: "known_unknown",
      crewName: input.crew.name,
      crewGoal: goalHeadline,
      rawTitle: shouldAskMissingEvidence ? `Missing evidence: ${action}` : action,
      rawContext,
      orgModel: input.orgModel,
      ...(apiKey ? { apiKey } : {}),
      fetchImpl: input.fetchImpl,
      allowLiveCli: input.allowLiveCli,
    });
    if (missingEvidenceKey && shouldAskMissingEvidence) {
      input.store.markWakeConsumed(missingEvidenceKey, finishedAt);
    }
    createdInboxItems.push({
      id: `inb_${slug}_${finishedAt}`,
      crewId: input.crew.id,
      crewName: input.crew.name,
      category: "known_unknown",
      assignedTo: input.assignee.name,
      assignedRole: input.assignee.role,
      title: brief.title,
      summary: brief.summary,
      contextEntity: resolvedWorkItemId ?? input.crew.goal?.kpiLabel ?? input.crew.name,
      proposedAction: brief.proposedAction,
      confidence: 0.55,
      createdAt: "just now",
      status: "open",
      sourceSessionId: input.runId,
    });
  }

  const nextStep =
    finalStep?.nextMilestone ??
    (canUseWorkspaceDisk ? extractNextStepFromPlan(readCrewPlan(crewDir)) : undefined);

  const hadToolError = events.some(
    (e) =>
      e.kind === "tool_call" &&
      typeof e.result === "object" &&
      e.result !== null &&
      "error" in (e.result as Record<string, unknown>),
  );

  pushEvent({
    seq: nextSeq(),
    atMs: finishedAt,
    kind: "decision",
    plane,
    summary,
    outcome: isDryRun
      ? "Drafted in dry run"
      : pausedMidRun
        ? "Paused by user"
        : status === "blocked"
          ? `Blocked: ${blocker ?? summary}`
          : status === "waiting"
            ? `Waiting on ${waitingDependency ?? waitingOn ?? "retry"}`
            : createdInboxItems.length > 0
              ? "Waiting on human in Inbox"
              : hadToolError
                ? "Completed with tool error"
                : "Completed run",
  });

  const hadReadObservation = events.some(
    (e) =>
      e.kind === "tool_call" &&
      (e.effect === "read" ||
        e.tool === "sandbox.runCode" ||
        e.tool === "sandbox.exec" ||
        e.tool.startsWith("program:")) &&
      !(
        typeof e.result === "object" &&
        e.result !== null &&
        "error" in (e.result as Record<string, unknown>) &&
        Boolean((e.result as Record<string, unknown>).error)
      ),
  );
  const groundedReadings =
    hadReadObservation && finalStep?.kpiReadings && Object.keys(finalStep.kpiReadings).length > 0
      ? finalStep.kpiReadings
      : undefined;

  // A blocked, waiting, or needs_human_input attempt MUST NEVER be marked passed=true.
  const passed =
    Boolean(finalStep) && !finalStep?.parseFailed && status === "progressed" && !hadToolError;

  const recentOutcomes = isReplay
    ? []
    : readOutcomeLog(crewDir, 12).filter((o) => finishedAt - o.atMs <= 7 * 24 * 60 * 60 * 1000);
  const positiveFeedbackCount = recentOutcomes.filter(
    (o) => o.kind === "pr_merged" || o.kind === "inbox_approved" || o.kind === "measured_outcome",
  ).length;
  const negativeFeedbackCount = recentOutcomes.filter(
    (o) =>
      o.kind === "inbox_rejected" ||
      o.kind === "steering_correction" ||
      o.kind === "pr_closed_unmerged",
  ).length;

  const scoreSignals = extractRunScoreSignalsFromEvents({
    events,
    validFinal: Boolean(finalStep && !finalStep.parseFailed),
    status,
    isReplay,
    isDryRun,
    groundedKpiReadings: groundedReadings ? Object.keys(groundedReadings).length : 0,
    authoredArtifactCount: authoredArtifacts.length,
    positiveFeedbackCount,
    negativeFeedbackCount,
  });
  const scoreResult = computeRunOutcomeScore(scoreSignals);

  return {
    session: {
      sessionId: input.runId,
      crewId: input.crew.id,
      configVersion: input.crew.harnessVersion,
      startedAtMs: startedAt,
      mode: isReplay ? "replay" : "live",
      scope: "service",
      ...(activeAgentNode ? { activeAgentId: activeAgentNode.id } : {}),
      events,
      outcome: {
        passed,
        status,
        primaryScore: scoreResult.score,
        counterMetric: 0,
        summary,
        ...(blocker ? { blockedReason: blocker } : {}),
        ...(waitingOn ? { waitingOn } : {}),
        ...(waitingDependency ? { waitingDependency } : {}),
        ...(dueAtMs !== undefined ? { dueAtMs } : {}),
        ...(resolvedOwnerRole ? { ownerRole: resolvedOwnerRole } : {}),
        ...(resolvedWorkItemId ? { workItemId: resolvedWorkItemId } : {}),
        ...(resolvedWorkItemRevision !== undefined
          ? { workItemRevision: resolvedWorkItemRevision }
          : {}),
        ...(missingEvidence ? { missingEvidence } : {}),
        ...(finalEvidence ? { evidence: finalEvidence } : {}),
        scoreBreakdown: scoreResult.breakdown,
        outcomeAxes: scoreResult.axes,
        scoreLabel: scoreResult.label,
        ...(groundedReadings ? { kpiReadings: groundedReadings } : {}),
      },
    },
    action,
    summary,
    ...(validFinal?.overallProgress ? { overallProgress: validFinal.overallProgress } : {}),
    status,
    ...(blocker ? { blocker } : {}),
    ...(waitingOn ? { waitingOn } : {}),
    ...(waitingDependency ? { waitingDependency } : {}),
    ...(dueAtMs !== undefined ? { dueAtMs } : {}),
    ...(resolvedOwnerRole ? { ownerRole: resolvedOwnerRole } : {}),
    ...(resolvedWorkItemId ? { workItemId: resolvedWorkItemId } : {}),
    ...(resolvedWorkItemRevision !== undefined
      ? { workItemRevision: resolvedWorkItemRevision }
      : {}),
    ...(missingEvidence ? { missingEvidence } : {}),
    ...(finalEvidence ? { evidence: finalEvidence } : {}),
    costUsd: Number(totalCostUsd.toFixed(6)),
    nextCheckSeconds,
    authoredArtifacts,
    ...(registeredPrograms.length > 0 ? { registeredPrograms } : {}),
    createdInboxItems,
    plane,
    ...(nextStep ? { nextStep } : {}),
    ...(spawnedSpecialists.length > 0 ? { spawnedSpecialists } : {}),
  };
}
