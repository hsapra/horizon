import type { FleetTopology } from "./fleet-topology.js";
import type {
  PatchTargetKind,
  PromotionGateDecision,
  ReplayCase,
  ReplayVerdict,
  SessionRecord,
} from "./replay.js";
import type { WorkItemStatus } from "./work-items.js";

export type AutonomyTier = "shadow" | "propose" | "guarded" | "autonomous";

export type CrewDomain = "revenue" | "account-management" | "recruiting" | "procurement" | "risk";

export type MetricStatus =
  | "on_track"
  | "watch"
  | "exceeding"
  | "missed"
  | "unknown"
  | "stale"
  | "breached";

export type MetricDirection = "lower_is_better" | "higher_is_better";

export type MetricNextAction =
  | "sustain_check"
  | "change_intervention"
  | "pause_risky_action"
  | "collect_evidence";

export interface MetricGuardrail {
  readonly id: string;
  readonly label: string;
  readonly metricId?: string;
  readonly direction: MetricDirection;
  readonly threshold: number;
  readonly unit?: string;
}

export interface MetricEvaluationSnapshot {
  readonly measuredValue?: number;
  readonly unit?: string;
  readonly targetValue?: number;
  readonly baselineValue?: number;
  readonly progress: number;
  readonly status: MetricStatus;
  readonly coverage?: number;
  readonly sampleSize?: number;
  readonly populationSize?: number;
  readonly measuredAtMs?: number;
  readonly freshnessOk?: boolean;
  readonly sourceRevision?: string;
  readonly evidence?: string;
  readonly owner?: string;
  readonly blocker?: string;
  readonly guardrailBreached?: {
    readonly guardrailId: string;
    readonly label: string;
    readonly observedValue: number;
    readonly threshold: number;
    readonly unit?: string;
  };
  readonly nextAction: MetricNextAction;
  readonly reason: string;
}

export interface MetricDistributionBucket {
  readonly label: string;
  readonly percent: number;
}

export interface ResponsibilityMetric {
  readonly id: string;
  readonly label: string;
  /** Explicit association back to the owning responsibility ID. */
  readonly responsibilityId?: string;
  readonly current: string;
  readonly target: string;
  readonly delta: string;
  readonly status: MetricStatus;
  readonly direction?: MetricDirection;
  readonly targetValue?: number;
  readonly unit?: string;
  readonly baselineValue?: number;
  readonly source?: string;
  readonly sourceRevision?: string;
  readonly population?: string;
  readonly window?: string;
  /** Minimum fraction (0..1) of population coverage required before a reading is treated as measured. */
  readonly minCoverage?: number;
  /** Maximum age in ms before a reading is classified as stale. */
  readonly maxAgeMs?: number;
  readonly guardrails?: readonly MetricGuardrail[];
  readonly evaluation?: MetricEvaluationSnapshot;
  readonly distribution?: readonly MetricDistributionBucket[];
  readonly series?: readonly number[];
  readonly seriesStart?: string;
  readonly seriesEnd?: string;
  readonly seriesNotes?: readonly string[];
  readonly seriesSessionIds?: readonly string[];
}

export interface ResponsibilityUpdate {
  readonly headline: string;
  readonly at: string;
}

export interface Responsibility {
  readonly id: string;
  readonly title: string;
  readonly outcome: string;
  readonly deterministicRatio: number; // 0..100 (% executed by crew-written scripts vs LLM)
  readonly metrics: readonly ResponsibilityMetric[];
  readonly latest?: ResponsibilityUpdate;
}

export interface CrewAccessConfig {
  readonly owner: string;
  readonly sharedTeams: readonly string[];
  readonly activeUsers: number;
  readonly surfaces: readonly ("Web" | "Slack" | "Teams" | "Email")[];
  readonly serviceConnectors: readonly string[];
  readonly personalConnectors: readonly string[];
  readonly personalToSharedPolicy: "deny" | "redact-and-confirm" | "allow-classified";
}

export interface CrewCollaborationContract {
  readonly peerCrewId: string;
  readonly peerCrewName: string;
  readonly direction: "outbound" | "inbound" | "bidirectional";
  readonly contractSchema: string;
  readonly allowedTopics: readonly string[];
  readonly status: "monitored" | "restricted";
}

export type CrewStatus = "active" | "dry_run" | "paused";

export type CrewMode = "dry_run" | "guarded" | "full_auto";

export type FleetTriggerKind = "webhook" | "schedule" | "slack" | "event";

export interface FleetTrigger {
  readonly id: string;
  readonly kind: FleetTriggerKind;
  readonly label: string;
}

export type FleetProgramTrigger =
  | { readonly kind: "schedule"; readonly intervalSec: number }
  | { readonly kind: "event"; readonly topic: string }
  | { readonly kind: "work_item_stage"; readonly stage: WorkItemStatus }
  | { readonly kind: "manual" };

export interface FleetProgramHealth {
  readonly lastRunAtMs?: number;
  readonly lastStatus?: "ok" | "needs_judgment" | "error";
  readonly consecutiveFailures: number;
  readonly totalRuns: number;
  readonly totalEscalations: number;
  readonly lastDurationMs?: number;
  readonly lastError?: string;
}

export interface FleetScript {
  readonly id: string;
  readonly path: string;
  readonly runsLast7d: number;
  /** Distinguishes independently executable FleetPrograms from legacy ad-hoc scripts. */
  readonly kind?: "script" | "program";
  readonly description?: string;
  /** SHA-256 content digest tying pinnedAllowedTools to an exact audited code revision. */
  readonly versionHash?: string;
  /** Explicit allowlist of proxy tools this program revision may invoke via horizon_rpc. */
  readonly pinnedAllowedTools?: readonly string[];
  /** Autonomous dispatch triggers (schedule, bus event, work-item stage, or manual). */
  readonly triggers?: readonly FleetProgramTrigger[];
  readonly inputsSchema?: string;
  readonly outputsSchema?: string;
  readonly health?: FleetProgramHealth;
}

export type FleetProgram = FleetScript;

export interface FleetAgent {
  readonly id: string;
  readonly name: string;
  readonly role: string;
  readonly model: string;
  readonly costPerRunUsd: number;
}

export interface FleetAction {
  readonly id: string;
  readonly kind: "connector" | "peer-crew";
  readonly label: string;
}

export interface CrewFleet {
  readonly triggers: readonly FleetTrigger[];
  readonly scripts: readonly FleetScript[];
  readonly agents: readonly FleetAgent[];
  readonly actions: readonly FleetAction[];
  /** Authoritative persistent fleet topology (`fleet.json`) evolved by Meta-Loops. */
  readonly topology?: FleetTopology;
}

export interface CanaryExperiment {
  readonly id: string;
  readonly label: string;
  readonly trafficPercent: number;
  readonly metric: string;
  readonly status: "running" | "healthy" | "rolled_back";
}

export interface CrewGoal {
  readonly headline: string;
  readonly kpiLabel: string;
  /** Explicit primary metric ID — never inferred from array position or session pass rate. */
  readonly primaryMetricId?: string;
  readonly currentLabel: string;
  readonly targetLabel: string;
  readonly progress: number; // 0..1, share of target reached
  readonly status?: MetricStatus;
  readonly coverage?: number;
  readonly freshnessOk?: boolean;
  readonly evidence?: string;
  readonly owner?: string;
  readonly blocker?: string;
  readonly nextAction?: MetricNextAction;
  readonly guardrailBreached?: boolean;
  readonly secondary?: string;
  readonly progressSummary?: string;
  readonly nextStep?: string;
}

export type CrewModelTier = "economy" | "balanced" | "frontier";

export interface DevServiceSpec {
  readonly id: string;
  readonly name: string;
  readonly command: string;
  readonly cwd?: string;
  readonly port?: number;
  readonly healthUrl?: string;
  readonly readinessTimeoutSec?: number;
}

export interface CrewDevEnvironment {
  readonly repoDir?: string;
  readonly setupCommand?: string;
  readonly seedCommand?: string;
  readonly testCommand?: string;
  readonly services?: readonly DevServiceSpec[];
  readonly previewCommand?: string;
  readonly previewUrlPattern?: string;
}

export interface Crew {
  readonly id: string;
  readonly name: string;
  readonly domain: CrewDomain;
  readonly summary: string;
  readonly autonomy: AutonomyTier;
  readonly sandboxPoolId: string;
  readonly harnessVersion: string;
  readonly monthlySavingsUsd: number;
  readonly evalPassRate: number; // 0..100
  readonly responsibilities: readonly Responsibility[];
  readonly access: CrewAccessConfig;
  readonly collaborations: readonly CrewCollaborationContract[];
  readonly ownerId?: string;
  readonly collaboratorIds?: readonly string[];
  readonly channels?: readonly string[];
  readonly status?: CrewStatus;
  readonly fleet?: CrewFleet;
  readonly codeShareHistory?: readonly number[];
  readonly codeShareTimestamps?: readonly number[];
  readonly canaries?: readonly CanaryExperiment[];
  readonly goal?: CrewGoal;
  readonly guardrails?: readonly string[];
  readonly pausedGuardrails?: readonly string[];
  readonly nudges?: readonly string[];
  readonly modelTier?: CrewModelTier;
  readonly dailyBudgetUsd?: number;
  readonly spentTodayUsd?: number;
  /** UTC date (YYYY-MM-DD) when `spentTodayUsd` was last recorded so daily spend resets cleanly across restarts. */
  readonly spentDate?: string;
  readonly devEnvironment?: CrewDevEnvironment;
}

export type ArtifactKind = "agent" | "script" | "skill" | "routine" | "eval" | "trace";

export interface HarnessArtifact {
  readonly id: string;
  readonly crewId: string;
  readonly kind: ArtifactKind;
  readonly path: string;
  readonly authoredBy: "crew" | "meta-agent" | "builder";
  readonly updatedAt: string;
  readonly runsLast7d: number;
  readonly tokenCostUsd: number;
  readonly summary: string;
  readonly content: string;
  readonly sessionId?: string;
}

export type MetaAgentKind =
  | "cost-compressor"
  | "model-bias-calibrator"
  | "entropy-explorer"
  | "eval-synthesizer"
  | "boundary-auditor";

export interface MetaProposal {
  readonly id: string;
  readonly crewId: string;
  readonly metaAgentName: string;
  readonly metaAgentKind: MetaAgentKind;
  readonly title: string;
  readonly rationale: string;
  readonly targetPath: string;
  readonly simPassRate: number;
  readonly costDeltaMonthlyUsd: number;
  readonly metricImpact: string;
  readonly diffPreview: string;
  readonly status: "ready_to_promote" | "needs_review" | "promoted" | "dismissed" | "rolled_back";
  readonly targetKind?: PatchTargetKind;
  readonly proposedContent?: string;
  /** Exact prior content on disk before promotion (`null` if newly created) for true disk rollback. */
  readonly previousContent?: string | null;
  /** Companion files applied atomically with this patch (e.g. `agents/<id>.md` alongside `fleet.json`). */
  readonly companionFiles?: readonly {
    readonly path: string;
    readonly content: string;
    readonly previousContent?: string | null;
  }[];
  /** Autonomous dispatch triggers when graduating a script into a $0 FleetProgram. */
  readonly programTriggers?: readonly FleetProgramTrigger[];
  /** Explicit read-only tool allowlist pinned to a graduated $0 FleetProgram's SHA-256 versionHash. */
  readonly pinnedAllowedTools?: readonly string[];
  /** True when the candidate adds external write tools, elevates permissions, or widens scope. */
  readonly expandsWritePermissions?: boolean;
  /** True when the candidate edits budget caps or spend limits (always requires human review). */
  readonly modifiesBudget?: boolean;
  /** SHA-256 hex digest of `proposedContent` frozen at replay time and rechecked at activation. */
  readonly proposedContentHash?: string;
  /** SHA-256 hex digest of disk target before promotion (`null` if file did not exist), rechecked at activation. */
  readonly baseContentHash?: string | null;
  /** SHA-256 hex digests of companion files before promotion (`null` if new), rechecked at activation. */
  readonly companionBaseHashes?: Readonly<Record<string, string | null>>;
  /** Digest of crew autonomy, guardrails, and daily budget cap pinned during paired replay. */
  readonly policyPin?: string;
  /** Exact model identifier pinned across both control and candidate replay arms. */
  readonly modelPin?: string;
  /** Daily budget cap pinned across both control and candidate replay arms. */
  readonly budgetPinUsd?: number;
  /** Snapshot of prior `FleetProgram` registration on `targetPath` for exact rollback restoration. */
  readonly previousProgramSnapshot?: {
    readonly path: string;
    readonly versionHash?: string;
    readonly triggers?: readonly FleetProgramTrigger[];
    readonly pinnedAllowedTools?: readonly string[];
    readonly description?: string;
  } | null;
  readonly promotedAtMs?: number;
  /** Realized post-promotion live business impact, kept strictly distinct from offline replay estimates. */
  readonly realizedImpact?: {
    readonly verifiedLiveSessions: number;
    readonly realizedMonthlySavingsUsd?: number;
    readonly measuredOutcomeDelta?: string;
    readonly updatedAtMs: number;
  };
  readonly baseVersion?: string;
  readonly candidateVersion?: string;
  readonly replayVerdict?: ReplayVerdict;
  readonly gateDecision?: PromotionGateDecision;
}

export type SandboxProvider =
  | "mac-mini-local"
  | "e2b"
  | "modal"
  | "daytona"
  | "http-microvm"
  | "horizond-remote";

export interface SandboxPool {
  readonly id: string;
  readonly name: string;
  readonly provider: SandboxProvider;
  /** Registry plugin ID (e.g. "modal", "e2b", "daytona", "http-microvm", "local-container"). */
  readonly providerId?: string;
  readonly location: string;
  readonly isolation: string;
  readonly latencyLabel: string;
  readonly status: "online" | "standby";
  readonly capacityUsed: number;
  readonly capacityMax: number;
  readonly outboundOnly: boolean;
  readonly connectSnippet?: string;
}

export type InboxCategory = "known_unknown" | "approval" | "meta_proposal" | "concern";

export interface InboxItem {
  readonly id: string;
  readonly crewId: string;
  readonly crewName: string;
  readonly category: InboxCategory;
  readonly assignedTo: string;
  readonly assignedRole: string;
  readonly title: string;
  readonly summary: string;
  readonly contextEntity: string;
  readonly proposedAction: string;
  readonly confidence: number;
  readonly createdAt: string;
  readonly status: "open" | "resolved";
  readonly resolutionNote?: string;
  readonly crystallizedRule?: string;
  readonly pausedBy?: string;
  readonly proposalId?: string;
  readonly sourceSessionId?: string;
  readonly sourceEventSeq?: number;
  readonly previewDiff?: {
    readonly title: string;
    readonly content: string;
  };
  readonly slackChannelId?: string;
  readonly slackMessageTs?: string;
}

export interface BootstrappingSource {
  readonly id: string;
  readonly crewId?: string;
  readonly system: string;
  readonly itemsIndexed: number;
  readonly extractedArtifacts: number;
  readonly status: "indexed" | "scanning";
  readonly highlights: string;
}

export interface KnownUnknown {
  readonly id: string;
  readonly crewId: string;
  readonly topic: string;
  readonly question: string;
  readonly evidenceGap: string;
  readonly status: "open" | "answered";
  readonly answer?: string;
}

export type AccountActionType =
  | "in_product_notification"
  | "offer_discount"
  | "direct_customer_outreach"
  | "escalate_csm";

export interface RefiningScenario {
  readonly id: string;
  readonly crewId: string;
  readonly title: string;
  readonly customerContext: string;
  readonly triggerSignal: string;
  readonly proposedActionType: AccountActionType;
  readonly proposedExecution: string;
  readonly policyCheck: string;
  readonly status: "needs_review" | "verified" | "corrected";
  readonly correctionNote?: string;
  readonly replayCase?: ReplayCase;
}

export interface GlobalBusEvent {
  readonly id: string;
  readonly timestamp: string;
  readonly topic: string;
  readonly sourcePrincipal: string;
  readonly targetScope: string;
  readonly boundaryStatus: "allowed" | "redacted" | "blocked";
  readonly summary: string;
  readonly payloadPreview: string;
}

export interface BoundaryAuditEntry {
  readonly id: string;
  readonly timestamp: string;
  readonly fromCrew: string;
  readonly toCrew: string;
  readonly topic: string;
  readonly verdict: "allowed" | "blocked_context_extraction";
  readonly detail: string;
}

export interface IoREntity {
  readonly id: string;
  readonly type: string;
  readonly name: string;
  readonly linkedSources: readonly string[];
  readonly ownerCrew: string;
  readonly lastDecision: string;
  readonly updatedAt: string;
}

export interface DecisionRecord {
  readonly id: string;
  readonly timestamp: string;
  readonly crewName: string;
  readonly entityName: string;
  readonly actor: string;
  readonly executionPlane: "deterministic-script" | "cognitive-skill" | "human-inbox";
  readonly decision: string;
  readonly rationale: string;
  readonly outcome: string;
}

export interface ProceduralRule {
  readonly id: string;
  readonly crewName: string;
  readonly scope: "shared-org" | "role-scoped";
  readonly rule: string;
  readonly source: string;
  readonly evalLinked: boolean;
}

export interface OrgMember {
  readonly id: string;
  readonly name: string;
  readonly role: string;
  readonly team: string;
  readonly teams?: readonly string[];
  readonly email?: string;
  readonly slackUserId?: string;
  readonly personalConnectors: readonly string[];
  readonly subSessionPolicy: string;
}

export function memberTeams(member: Pick<OrgMember, "team" | "teams">): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of [member.team, ...(member.teams ?? [])]) {
    const clean = raw.trim();
    if (!clean) {
      continue;
    }
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(clean);
    }
  }
  return out;
}

export type WorkingNowKind = "crew-task" | "meta-agent" | "thread";

export type ExecutionPlane = "script" | "agent";

export interface WorkingNowItem {
  readonly id: string;
  readonly crewId: string;
  readonly kind: WorkingNowKind;
  readonly label: string;
  readonly startedSecondsAgo: number;
  readonly startedAtMs?: number;
  readonly threadId?: string;
  readonly plane?: ExecutionPlane;
}

export type UpcomingKind = "routine" | "meta-loop" | "review";

export interface UpcomingRoutine {
  readonly id: string;
  readonly crewId: string;
  readonly kind: UpcomingKind;
  readonly label: string;
  readonly scheduledFor: string;
  readonly cadence: string;
}

export type ThreadScope = "personal" | "shared";

export interface ThreadMessage {
  readonly id: string;
  readonly author: "user" | "crew";
  readonly authorName: string;
  readonly text: string;
  readonly at: string;
}

export interface SessionThread {
  readonly id: string;
  readonly crewId: string;
  readonly title: string;
  readonly scope: ThreadScope;
  readonly ownerId: string;
  readonly updatedAt: string;
  readonly messages: readonly ThreadMessage[];
}

export interface ModelRoute {
  readonly id: string;
  readonly provider: string;
  readonly model: string;
  readonly usage: string;
  readonly status: "active" | "fallback";
  readonly monthlySpendUsd: number;
}

export interface HorizonWorkbenchState {
  readonly orgName: string;
  readonly hostAppliance: {
    readonly name: string;
    readonly hardware: string;
    readonly daemonStatus: "healthy" | "degraded";
    readonly uptime: string;
    readonly idlePowerWatts: number;
    readonly tailscaleUrl: string;
  };
  readonly crews: readonly Crew[];
  readonly artifacts: readonly HarnessArtifact[];
  readonly metaProposals: readonly MetaProposal[];
  readonly sandboxPools: readonly SandboxPool[];
  readonly inbox: readonly InboxItem[];
  readonly bootstrappingSources: readonly BootstrappingSource[];
  readonly knownUnknowns: readonly KnownUnknown[];
  readonly refiningScenarios: readonly RefiningScenario[];
  readonly busEvents: readonly GlobalBusEvent[];
  readonly boundaryAudits: readonly BoundaryAuditEntry[];
  readonly iorEntities: readonly IoREntity[];
  readonly decisionLedger: readonly DecisionRecord[];
  readonly proceduralMemory: readonly ProceduralRule[];
  readonly orgMembers: readonly OrgMember[];
  readonly workingNow: readonly WorkingNowItem[];
  readonly upcoming: readonly UpcomingRoutine[];
  readonly threads: readonly SessionThread[];
  readonly modelRoutes: readonly ModelRoute[];
  readonly defaultSandboxPoolId: string;
  readonly sessions?: readonly SessionRecord[];
  readonly replayCases?: readonly ReplayCase[];
}
