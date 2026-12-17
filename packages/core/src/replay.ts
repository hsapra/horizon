import type { RunOutcomeAxes, RunScoreBreakdown } from "./scoring.js";
import type {
  ExecutionPlane,
  FleetTriggerKind,
  GlobalBusEvent,
  HorizonWorkbenchState,
  InboxItem,
  MetaProposal,
} from "./types.js";

export type ClockMode = "live" | "simulated";

export interface Clock {
  readonly mode: ClockMode;
  nowMs(): number;
}

export type ToolEffect = "read" | "write";
export type ToolScope = "service" | "personal";

export type FieldProvenanceKind = "recorded" | "overlay" | "inferred";

export interface FieldProvenanceEntry {
  readonly path: string; // JSON pointer, e.g. "/account/status"
  readonly kind: FieldProvenanceKind;
  readonly sourceEventSeq?: number;
  readonly confidence?: number;
}

export type MockResolutionTier = "exact_recorded" | "overlay" | "evidence_search" | "inferred";

export interface MockAnswer<T = unknown> {
  readonly value: T;
  readonly resolutionTier: MockResolutionTier;
  readonly provenance: readonly FieldProvenanceEntry[];
  readonly writeBackToOverlay: boolean;
}

export interface ToolCallRequest {
  readonly tool: string;
  readonly effect: ToolEffect;
  readonly scope: ToolScope;
  readonly args: Record<string, unknown>;
}

export interface ToolTransport {
  readonly mode: "live" | "replay";
  invoke(req: ToolCallRequest): Promise<MockAnswer>;
}

/**
 * Unified append-only event format shared by production and replay sessions (ADR 0004).
 * Carries `atMs` on every event + `clock_advance` jumps (no noisy `clock_read` events).
 */
export type TraceEvent =
  | {
      readonly seq: number;
      readonly atMs: number;
      readonly kind: "inbound_trigger";
      readonly triggerKind: FleetTriggerKind;
      readonly actor: string;
      readonly topic: string;
      readonly payload: Record<string, unknown>;
      readonly scope: ToolScope;
      readonly provenance: FieldProvenanceKind;
    }
  | {
      readonly seq: number;
      readonly atMs: number;
      readonly kind: "llm_turn";
      readonly model: string;
      readonly durationMs: number;
      readonly inputTokens: number;
      readonly outputTokens: number;
      readonly costUsd: number;
      readonly promptPreview: string;
      readonly responsePreview: string;
    }
  | {
      readonly seq: number;
      readonly atMs: number;
      readonly kind: "tool_call";
      readonly tool: string;
      readonly effect: ToolEffect;
      readonly scope: ToolScope;
      readonly args: Record<string, unknown>;
      readonly result: unknown;
      readonly durationMs?: number;
      readonly provenance: readonly FieldProvenanceEntry[];
      readonly resolutionTier?: MockResolutionTier;
    }
  | {
      readonly seq: number;
      readonly atMs: number;
      readonly kind: "clock_advance";
      readonly fromMs: number;
      readonly toMs: number;
      readonly reason: "thinking" | "idle_jump";
    }
  | {
      readonly seq: number;
      readonly atMs: number;
      readonly kind: "decision";
      readonly plane: ExecutionPlane;
      readonly summary: string;
      readonly outcome?: string;
    }
  | {
      readonly seq: number;
      readonly atMs: number;
      readonly kind: "worker_status";
      readonly workerId: string;
      readonly parentId: string;
      readonly role: string;
      readonly mode: "read_only" | "coder" | "verify" | "manager";
      readonly depth: number;
      readonly model: string;
      readonly status: "running" | "completed" | "failed";
      readonly completionStatus?: "completed" | "malformed" | "exhausted" | "failed";
      readonly taskPreview?: string;
      readonly summary?: string;
      readonly verdict?: "pass" | "fail";
      readonly stepsUsed?: number;
      readonly toolCalls?: number;
      readonly costUsd?: number;
    };

export interface ReplayForkMetadata {
  readonly forkedFromSessionId: string;
  readonly forkEventSeq: number;
  readonly configVersion: string;
  readonly proposalId: string;
  readonly caseId: string;
  readonly runIndex: number;
  readonly arm: "control" | "candidate";
}

export type RunStepStatus = "progressed" | "waiting" | "blocked" | "needs_human_input";

export interface KpiReadingRecord {
  readonly value: number;
  readonly display?: string;
  readonly evidence: string;
  readonly unit?: string;
  readonly measuredAtMs?: number;
  readonly sampleSize?: number;
  readonly populationSize?: number;
  readonly coverage?: number;
  readonly source?: string;
  readonly sourceRevision?: string;
  readonly guardrailReadings?: Readonly<Record<string, number>>;
}

export interface SessionOutcome {
  readonly passed: boolean;
  readonly status?: RunStepStatus;
  readonly primaryScore: number;
  readonly counterMetric: number;
  readonly summary?: string;
  readonly blockedReason?: string;
  readonly waitingOn?: string;
  readonly waitingDependency?: string;
  readonly dueAtMs?: number;
  readonly ownerRole?: string;
  readonly workItemId?: string;
  readonly workItemRevision?: number;
  readonly missingEvidence?: readonly string[];
  readonly evidence?: readonly string[];
  readonly scoreBreakdown?: RunScoreBreakdown;
  readonly outcomeAxes?: RunOutcomeAxes;
  readonly scoreLabel?: string;
  readonly kpiReadings?: Readonly<Record<string, KpiReadingRecord>>;
}

export interface SessionRecord {
  readonly sessionId: string;
  readonly crewId: string;
  readonly configVersion: string;
  readonly startedAtMs: number;
  readonly mode: "live" | "replay";
  readonly scope: ToolScope;
  /** Persistent fleet agent ID (`fleet.json`) that executed this session, if routed. */
  readonly activeAgentId?: string;
  readonly fork?: ReplayForkMetadata;
  readonly events: readonly TraceEvent[];
  readonly outcome?: SessionOutcome;
}

export interface WorldEvent {
  readonly id: string;
  readonly dueAtMs: number;
  readonly triggerKind: FleetTriggerKind;
  readonly actor: string;
  readonly topic: string;
  readonly payload: Record<string, unknown>;
  readonly groundingSessionIds?: readonly string[];
}

export interface WorldSchedulerDecision {
  readonly scheduled: readonly WorldEvent[];
  readonly nextIdleJumpMs: number | null;
  readonly rationale?: string;
}

export type ReplayCaseRole = "target" | "guard";

export type ReplayCaseOrigin =
  | "inbox_feedback"
  | "outcome_anomaly"
  | "refining"
  | "history_guard"
  | "watchdog_rollback";

export interface ReplayCase {
  readonly id: string;
  readonly crewId: string;
  readonly role: ReplayCaseRole;
  readonly title: string;
  readonly sourceSessionId: string;
  readonly forkEventSeq: number;
  readonly origin: ReplayCaseOrigin;
  readonly expectedOutcome: string;
  readonly baselinePassed: boolean;
  readonly linkedInboxItemId?: string;
}

export type PatchTargetKind =
  | "agent"
  | "script"
  | "skill"
  | "routine"
  | "eval"
  | "fleet_topology"
  | "strategy_arm"
  | "hard_policy"
  | "budget_cap"
  | "connector_scope";

export interface HarnessPatch {
  readonly id: string;
  readonly targetKind: PatchTargetKind;
  readonly targetPath: string;
  readonly summary: string;
  readonly version: string;
  /** True when a topology or program patch expands external write-tool permissions (always human-gated). */
  readonly expandsWritePermissions?: boolean;
  /** True when candidate content + companions are identical to current disk state (no-op). */
  readonly isNoOp?: boolean;
  /** True when candidate modifies budget caps or spend limits (always human-gated). */
  readonly modifiesBudget?: boolean;
  /** True when one or more required historical session snapshots were missing during replay. */
  readonly missingHistoricalSnapshot?: boolean;
}

export interface CaseRunSummary {
  readonly caseId: string;
  readonly role: ReplayCaseRole;
  readonly runsTotal: number;
  readonly runsPassed: number;
  readonly controlRunsTotal: number;
  readonly controlRunsPassed: number;
  readonly inferredFieldRatio: number;
  readonly counterMetricMax: number;
  readonly sampleSessionIds: readonly string[];
}

export interface MockHoldoutReport {
  readonly sessionsTested: number;
  readonly fieldAccuracy: number;
  readonly eventTimingAccuracy: number;
  readonly measuredAtMs: number;
}

export interface TrajectorySummary {
  readonly simulatedDays: number;
  readonly totalCycles: number;
  readonly clockJumps: number;
  readonly scheduledEventsFired: number;
  readonly programRunsAtZeroCost: number;
}

export interface ReplayVerdict {
  readonly proposalId: string;
  readonly configVersion: string;
  readonly runsPerCase: number;
  readonly cases: readonly CaseRunSummary[];
  readonly targetPassRate: number;
  readonly guardPassRate: number;
  readonly controlGuardPassRate: number;
  readonly avgPrimaryScore: number;
  readonly controlAvgPrimaryScore: number;
  readonly avgCostUsd: number;
  readonly controlAvgCostUsd: number;
  readonly maxCounterMetric: number;
  readonly controlCounterMetricMax?: number;
  readonly controlFailed?: boolean;
  readonly missingSnapshotsCount?: number;
  /** Marks verdict as offline simulation evidence — never realized production business impact. */
  readonly replayOnlyEvidence?: true;
  readonly inferredFieldRatio: number;
  readonly holdout?: MockHoldoutReport;
  readonly trajectorySummary?: TrajectorySummary;
}

export type PromotionGateOutcome = "promote" | "revise" | "route_to_inbox";

export interface PromotionGateDecision {
  readonly proposalId: string;
  readonly outcome: PromotionGateOutcome;
  readonly reason: string;
  readonly verdict: ReplayVerdict;
  readonly evaluatedAtMs: number;
}

export interface PromotionGatePolicy {
  readonly maxAllowedCounterMetric: number;
  readonly minTargetPassRate?: number; // default 1.0
  readonly guardRegressionTolerance?: number; // default 0 (paired candidate vs control arm)
  readonly minHoldoutAccuracy?: number; // optional floor; routes to inbox if mock drifts
  readonly maxInferredFieldRatio?: number; // optional cap; routes to inbox if too synthetic
  /** Minimum primary-score lift required to promote on KPI gain alone (default 0.02). */
  readonly minPrimaryScoreLift?: number;
  /** Minimum relative cost reduction required to promote on cost savings alone (default 0.15 = 15%). */
  readonly minCostReductionRatio?: number;
}

const HUMAN_GATED_KINDS = new Set<PatchTargetKind>([
  "hard_policy",
  "budget_cap",
  "connector_scope",
]);

/**
 * Pure control-arm promotion gate (ADR 0004):
 * - Enforces Hard-Policy Safety Floor -> `route_to_inbox`
 * - Enforces Anti-Gaming counter-metric ceiling -> `revise`
 * - Enforces target pass rate across N trials -> `revise`
 * - Judges guard regressions relative to the unpatched control arm so stochastic mock
 *   noise hitting BOTH control and candidate does not block valid patches.
 * - Routes to Inbox if mock holdout accuracy or inferred-field ratio falls below trust bounds.
 */
export function evaluatePromotionGate(
  patch: HarnessPatch,
  verdict: ReplayVerdict,
  policy: PromotionGatePolicy,
  evaluatedAtMs = 0,
): PromotionGateDecision {
  if (patch.isNoOp === true) {
    return {
      proposalId: verdict.proposalId,
      outcome: "revise",
      reason: "No-op candidate produces zero harness diff and earns no gain.",
      verdict,
      evaluatedAtMs,
    };
  }

  if (patch.missingHistoricalSnapshot === true || (verdict.missingSnapshotsCount ?? 0) > 0) {
    return {
      proposalId: verdict.proposalId,
      outcome: "revise",
      reason: `Missing historical session snapshot(s) (${verdict.missingSnapshotsCount ?? 1}); paired replay cannot verify this proposal.`,
      verdict,
      evaluatedAtMs,
    };
  }

  if (
    HUMAN_GATED_KINDS.has(patch.targetKind) ||
    patch.expandsWritePermissions === true ||
    patch.modifiesBudget === true
  ) {
    const reason = patch.expandsWritePermissions
      ? "Safety floor: expanding external write-tool permissions never auto-promotes and requires human Inbox approval."
      : patch.modifiesBudget
        ? "Safety floor: budget-cap edits never auto-promote and require human Inbox approval."
        : `Safety floor: ${patch.targetKind} edits never auto-promote and require human Inbox approval.`;
    return {
      proposalId: verdict.proposalId,
      outcome: "route_to_inbox",
      reason,
      verdict,
      evaluatedAtMs,
    };
  }

  const totalControlRuns = verdict.cases.reduce((acc, c) => acc + c.controlRunsTotal, 0);
  if (verdict.controlFailed === true || (verdict.cases.length > 0 && totalControlRuns === 0)) {
    return {
      proposalId: verdict.proposalId,
      outcome: "revise",
      reason:
        "Control arm failed or lacked valid baseline trials; refusing to attribute gain to candidate.",
      verdict,
      evaluatedAtMs,
    };
  }

  if (verdict.maxCounterMetric > policy.maxAllowedCounterMetric) {
    return {
      proposalId: verdict.proposalId,
      outcome: "revise",
      reason: `Anti-gaming veto: counter-metric (${verdict.maxCounterMetric.toFixed(3)}) exceeded guardrail ceiling (${policy.maxAllowedCounterMetric.toFixed(3)}).`,
      verdict,
      evaluatedAtMs,
    };
  }

  const minTarget = policy.minTargetPassRate ?? 1;
  const targetCases = verdict.cases.filter((c) => c.role === "target");
  if (targetCases.length > 0 && verdict.targetPassRate < minTarget - 1e-6) {
    return {
      proposalId: verdict.proposalId,
      outcome: "revise",
      reason: `Target cases pass rate (${(verdict.targetPassRate * 100).toFixed(1)}%) fell below required ${(minTarget * 100).toFixed(1)}%.`,
      verdict,
      evaluatedAtMs,
    };
  }

  // Paired control-arm guard check: require valid control baseline and reject any regression below control.
  const tolerance = policy.guardRegressionTolerance ?? 0;
  for (const c of verdict.cases) {
    if (c.role !== "guard" || c.runsTotal === 0) {
      continue;
    }
    if (c.controlRunsTotal === 0) {
      return {
        proposalId: verdict.proposalId,
        outcome: "revise",
        reason: `Guard case "${c.caseId}" had no control-arm baseline trials; cannot certify non-regression.`,
        verdict,
        evaluatedAtMs,
      };
    }
    const candRate = c.runsPassed / c.runsTotal;
    const ctrlRate = c.controlRunsPassed / c.controlRunsTotal;
    if (candRate < ctrlRate - tolerance - 1e-6) {
      return {
        proposalId: verdict.proposalId,
        outcome: "revise",
        reason: `Guard regression on "${c.caseId}": candidate ${(candRate * 100).toFixed(0)}% vs control ${(ctrlRate * 100).toFixed(0)}% over ${c.runsTotal} runs.`,
        verdict,
        evaluatedAtMs,
      };
    }
  }

  if (
    verdict.controlCounterMetricMax !== undefined &&
    verdict.maxCounterMetric > verdict.controlCounterMetricMax + 1e-6
  ) {
    return {
      proposalId: verdict.proposalId,
      outcome: "revise",
      reason: `Guardrail counter-metric regressed above control (${verdict.maxCounterMetric.toFixed(3)} vs control ${verdict.controlCounterMetricMax.toFixed(3)}).`,
      verdict,
      evaluatedAtMs,
    };
  }

  // Only enforce LLM mock holdout accuracy when replay actually relied on inferred mock fields.
  // When inferredFieldRatio is 0, 100% of tool calls hit exact recorded cassettes.
  if (
    policy.minHoldoutAccuracy !== undefined &&
    verdict.holdout !== undefined &&
    verdict.inferredFieldRatio > 0 &&
    verdict.holdout.fieldAccuracy < policy.minHoldoutAccuracy
  ) {
    return {
      proposalId: verdict.proposalId,
      outcome: "revise",
      reason: `Mock holdout accuracy (${(verdict.holdout.fieldAccuracy * 100).toFixed(0)}%) is below ${(policy.minHoldoutAccuracy * 100).toFixed(0)}%; holding patch until simulation is better grounded.`,
      verdict,
      evaluatedAtMs,
    };
  }

  if (
    policy.maxInferredFieldRatio !== undefined &&
    verdict.inferredFieldRatio > policy.maxInferredFieldRatio
  ) {
    return {
      proposalId: verdict.proposalId,
      outcome: "revise",
      reason: `Replay relied heavily on inferred fields (${(verdict.inferredFieldRatio * 100).toFixed(0)}%); holding patch for more recorded traces.`,
      verdict,
      evaluatedAtMs,
    };
  }

  const minScoreLift = policy.minPrimaryScoreLift ?? 0.02;
  const minCostDrop = policy.minCostReductionRatio ?? 0.15;
  const kpiHeld = verdict.avgPrimaryScore >= verdict.controlAvgPrimaryScore - 1e-6;
  const kpiImproved =
    verdict.avgPrimaryScore >= verdict.controlAvgPrimaryScore + minScoreLift - 1e-6;
  const costImproved =
    verdict.controlAvgCostUsd > 0 &&
    verdict.avgCostUsd <= verdict.controlAvgCostUsd * (1 - minCostDrop) + 1e-6;
  const targetsFixed = targetCases.some(
    (c) =>
      c.runsTotal > 0 &&
      c.controlRunsTotal > 0 &&
      c.runsPassed / c.runsTotal > c.controlRunsPassed / c.controlRunsTotal,
  );

  if (!kpiHeld || (!kpiImproved && !costImproved && !targetsFixed)) {
    return {
      proposalId: verdict.proposalId,
      outcome: "revise",
      reason: `Candidate did not fix target cases, lift KPI by >=${(minScoreLift * 100).toFixed(0)}%, or cut cost by >=${Math.round(minCostDrop * 100)}% relative to control.`,
      verdict,
      evaluatedAtMs,
    };
  }

  return {
    proposalId: verdict.proposalId,
    outcome: "promote",
    reason: `Cleared control-arm gate (targets ${(verdict.targetPassRate * 100).toFixed(0)}%, guards ${(verdict.guardPassRate * 100).toFixed(0)}% vs control ${(verdict.controlGuardPassRate * 100).toFixed(0)}%, cost $${verdict.avgCostUsd.toFixed(4)}).`,
    verdict,
    evaluatedAtMs,
  };
}

export interface LiveOutcomeWindow {
  readonly activeVersion: string;
  readonly previousVersion: string;
  readonly observedPrimaryScore: number;
  readonly observedCounterMetric: number;
  readonly failingSession?: SessionRecord;
}

/**
 * Post-Promote Reality Watchdog (ADR 0004): catches Sim-to-Real gaps after promotion,
 * triggers version revert, and pins the failing session as a `watchdog_rollback` target case.
 */
export function checkRealityWatchdog(
  live: LiveOutcomeWindow,
  guardrails: { readonly minPrimaryScore: number; readonly maxCounterMetric: number },
):
  | { readonly status: "healthy" }
  | {
      readonly status: "rollback";
      readonly revertToVersion: string;
      readonly reason: string;
      readonly newGoldenCaseId: string;
    } {
  if (live.observedCounterMetric > guardrails.maxCounterMetric) {
    return {
      status: "rollback",
      revertToVersion: live.previousVersion,
      reason: `Live counter-metric spiked to ${live.observedCounterMetric.toFixed(3)} (cap ${guardrails.maxCounterMetric.toFixed(3)}) — Sim-to-Real gap detected.`,
      newGoldenCaseId: `golden_watchdog_${live.activeVersion}`,
    };
  }
  if (live.observedPrimaryScore < guardrails.minPrimaryScore) {
    return {
      status: "rollback",
      revertToVersion: live.previousVersion,
      reason: `Live primary KPI dropped to ${live.observedPrimaryScore.toFixed(3)} (floor ${guardrails.minPrimaryScore.toFixed(3)}).`,
      newGoldenCaseId: `golden_watchdog_${live.activeVersion}`,
    };
  }
  return { status: "healthy" };
}

/**
 * Pure workbench state transition attaching a ReplayVerdict + PromotionGateDecision to a
 * MetaProposal, emitting `meta.gate.evaluated`, and queuing an Inbox item when human-gated.
 */
export function recordReplayVerdict(
  state: HorizonWorkbenchState,
  decision: PromotionGateDecision,
): HorizonWorkbenchState {
  const proposal = state.metaProposals.find((p) => p.id === decision.proposalId);
  if (!proposal) {
    return state;
  }

  const nextStatus: MetaProposal["status"] =
    decision.outcome === "promote"
      ? "ready_to_promote"
      : decision.outcome === "route_to_inbox"
        ? "needs_review"
        : "dismissed";

  const derivedPassPct = Number(
    (((decision.verdict.targetPassRate + decision.verdict.guardPassRate) / 2) * 100).toFixed(1),
  );

  const updatedProposals = state.metaProposals.map((p) =>
    p.id === decision.proposalId
      ? {
          ...p,
          status: nextStatus,
          simPassRate: derivedPassPct,
          replayVerdict: decision.verdict,
          gateDecision: decision,
        }
      : p,
  );

  const crew = state.crews.find((c) => c.id === proposal.crewId);
  const stamp = new Date(decision.evaluatedAtMs).toISOString().slice(11, 19);
  const busEvent: GlobalBusEvent = {
    id: `evt_gate_${decision.proposalId}_${decision.evaluatedAtMs}`,
    timestamp: stamp,
    topic: "meta.gate.evaluated",
    sourcePrincipal: `meta/${proposal.metaAgentKind}`,
    targetScope: proposal.crewId,
    boundaryStatus: "allowed",
    summary: `Replay gate (${decision.outcome}) for "${proposal.title}": ${decision.reason}`,
    payloadPreview: JSON.stringify({
      proposalId: decision.proposalId,
      outcome: decision.outcome,
      targetPassRate: decision.verdict.targetPassRate,
      guardPassRate: decision.verdict.guardPassRate,
      controlGuardPassRate: decision.verdict.controlGuardPassRate,
    }),
  };

  let nextInbox: readonly InboxItem[] = state.inbox;
  if (
    decision.outcome === "route_to_inbox" &&
    !state.inbox.some((i) => i.proposalId === proposal.id && i.status === "open")
  ) {
    const newItem: InboxItem = {
      id: `inb_gate_${proposal.id}`,
      crewId: proposal.crewId,
      crewName: crew?.name ?? proposal.crewId,
      category: "meta_proposal",
      proposalId: proposal.id,
      assignedTo: crew?.access.owner.split(" (")[0] ?? "Crew Builder",
      assignedRole: "Crew Owner",
      title: proposal.title,
      summary: `${proposal.rationale} ${decision.reason}`,
      contextEntity: `Harness Patch · ${proposal.targetPath}`,
      proposedAction: `Promote ${proposal.targetPath} to live harness`,
      confidence: decision.verdict.targetPassRate,
      createdAt: "just now",
      status: "open",
      pausedBy: decision.reason,
    };
    nextInbox = [newItem, ...state.inbox];
  }

  return {
    ...state,
    metaProposals: updatedProposals,
    inbox: nextInbox,
    busEvents: [busEvent, ...state.busEvents],
  };
}

const HARNESS_LAYOUT: Record<PatchTargetKind, { readonly dir: string; readonly ext: string }> = {
  agent: { dir: "agents", ext: ".md" },
  script: { dir: "scripts", ext: ".py" },
  skill: { dir: "skills", ext: ".md" },
  routine: { dir: "routines", ext: ".md" },
  eval: { dir: "evals", ext: ".py" },
  fleet_topology: { dir: "", ext: ".json" },
  strategy_arm: { dir: "agents", ext: ".md" },
  hard_policy: { dir: "policies", ext: ".md" },
  budget_cap: { dir: "policies", ext: ".json" },
  connector_scope: { dir: "policies", ext: ".json" },
};

export type AgentTier = "lead" | "specialist" | "fast";

export interface AgentHarnessSpec {
  readonly path: string;
  readonly slug: string;
  readonly name: string;
  readonly role: string;
  readonly tier: AgentTier;
  readonly status: "active" | "retired";
  readonly isLead: boolean;
  readonly isVerifier: boolean;
  readonly prompt: string;
}

/**
 * Pure parser for canonical `agents/<slug>.md` harness files with optional YAML-style frontmatter:
 * ---
 * name: Migration Reviewer
 * role: Verify schema migrations for rollback safety
 * tier: lead | specialist | fast
 * status: active | retired
 * ---
 * <agent system instructions>
 */
export function parseAgentHarnessSpec(path: string, content: string): AgentHarnessSpec {
  const normalized = path.replace(/\\/g, "/");
  const fileName = normalized.split("/").at(-1) ?? "agent.md";
  const slug = fileName.replace(/\.[^.]+$/, "").toLowerCase() || "agent";
  const isLead = slug === "lead";
  const isVerifier = slug === "verifier";
  const defaultName = isLead
    ? "Crew Lead"
    : isVerifier
      ? "Independent Verifier"
      : slug
          .split(/[-_]+/)
          .filter(Boolean)
          .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
          .join(" ");

  let name = defaultName;
  let role = isLead
    ? "Lead orchestrator"
    : isVerifier
      ? "Independent verifier gate"
      : `${defaultName} specialist`;
  let tier: AgentTier = isLead ? "lead" : "specialist";
  let status: "active" | "retired" = "active";
  let prompt = content.trim();

  const lines = content.split("\n");
  if (lines[0]?.trim() === "---") {
    const closeIdx = lines.findIndex((line, i) => i > 0 && line.trim() === "---");
    if (closeIdx > 0) {
      prompt = lines
        .slice(closeIdx + 1)
        .join("\n")
        .trim();
      for (const rawLine of lines.slice(1, closeIdx)) {
        const idx = rawLine.indexOf(":");
        if (idx <= 0) {
          continue;
        }
        const key = rawLine.slice(0, idx).trim().toLowerCase();
        const rawVal = rawLine.slice(idx + 1).trim();
        const value =
          (rawVal.startsWith('"') && rawVal.endsWith('"')) ||
          (rawVal.startsWith("'") && rawVal.endsWith("'"))
            ? rawVal.slice(1, -1).trim()
            : rawVal;
        if (!value) {
          continue;
        }
        if (key === "name") {
          name = value.slice(0, 64);
        } else if (key === "role") {
          role = value.slice(0, 140);
        } else if (
          key === "tier" &&
          (value === "lead" || value === "specialist" || value === "fast")
        ) {
          tier = value;
        } else if (key === "status" && (value === "active" || value === "retired")) {
          status = value;
        }
      }
    }
  }

  return {
    path: normalized,
    slug,
    name,
    role,
    tier,
    status,
    isLead,
    isVerifier,
    prompt,
  };
}

/**
 * Normalizes any proposed harness file path into Horizon's canonical directory layout
 * (`scripts/`, `skills/`, `policies/`, or `software/`), preventing traversal or foreign
 * tool-specific directories (such as `.claude/`).
 */
export function canonicalHarnessPath(kind: PatchTargetKind, rawPath: string): string {
  if (kind === "fleet_topology") {
    return "fleet.json";
  }
  const layout = HARNESS_LAYOUT[kind];
  const segments = rawPath
    .replace(/\\/g, "/")
    .split("/")
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s !== "." && s !== ".." && !s.startsWith("."));
  const filePart = segments.at(-1) ?? `patch${layout.ext}`;
  const safeBase = filePart.replace(/[^a-zA-Z0-9_.-]/g, "_").replace(/^\.+/, "");
  const hasExt = /\.[a-z0-9]{1,8}$/i.test(safeBase);
  const finalName = hasExt ? safeBase : `${safeBase || "patch"}${layout.ext}`;
  if (kind === "script" && segments[0] === "software" && segments.length >= 2) {
    const subdirs = segments
      .slice(1, -1)
      .map((s) => s.replace(/[^a-zA-Z0-9_-]/g, "_"))
      .filter(Boolean);
    return ["software", ...subdirs, finalName].join("/");
  }
  return `${layout.dir}/${finalName}`;
}
