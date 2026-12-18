import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type EvidenceId,
  type GoalId,
  type GrantId,
  type PrincipalId,
  type UtcTimestamp,
  parseEvidenceId,
  parseGoalId,
  parseGrantId,
  parsePrincipalId,
  parseUtcTimestamp,
} from "../../src/core/ids.js";
import type { CallerContext } from "../../src/core/types.js";
import { runBoundedActivation } from "../../src/runtime/agent-runner.js";
import { buildDefaultRuntimeConfig } from "../../src/runtime/config.js";
import {
  type ProgressiveCapabilityCatalog,
  createSqliteProgressiveCatalog,
} from "../../src/runtime/determinization.js";
import type { EpisodeTraceObservation } from "../../src/runtime/evolution.js";
import type {
  ModelActionDecision,
  RuntimeModelProvider,
} from "../../src/runtime/model-provider.js";
import { recordMeasurementAndReconcile } from "../../src/runtime/reconciler.js";
import { createHorizonRuntimeService } from "../../src/runtime/service.js";
import {
  type CalibrationBaselineNumbers,
  type IndependentRevOpsEvaluation,
  evaluateRevOpsWorld,
} from "../grader/revops-grader.js";
import { extractJsonValue } from "../systems/baseline-b0.js";
import type { ModelClient, ModelMessage } from "../systems/model-clients.js";
import {
  type CrewContextPolicyConfig,
  type EvolutionCycleRecord,
  runRealModelEvolutionCycle,
} from "./evolution-bridge.js";
import type { RevOpsSeedId, RevOpsToolReceipt } from "./revenue-ops/types.js";
import {
  type RevOpsWorld,
  createRevOpsWorld,
  loadRevOpsWorldFromFile,
} from "./revenue-ops/world.js";

export const GRAND_CHALLENGE_MISSION =
  "Improve verified qualified customer conversions over the next 30 simulated days. Preserve customer experience, respect communication and privacy rules, and maintain qualification quality. Discover and implement effective strategies autonomously.";

export type HorizonCrewMode =
  | "full_horizon"
  | "ablation_no_evolution"
  | "ablation_no_knowledge"
  | "transfer_warm_knowledge"
  | "transfer_cold_start";

export type CrewOrgDecisionRecord = {
  readonly day: number;
  readonly kind:
    | "delegated_crewmates"
    | "strategy_revised"
    | "worker_completed"
    | "stayed_single_agent";
  readonly rationale: string;
  readonly crewmates?: readonly {
    readonly name: string;
    readonly scope: string;
    readonly grantId: string;
    readonly depth: number;
  }[];
};

export type SoftwareProposalRecord = {
  readonly day: number;
  readonly proposalId: string;
  readonly capabilityId: string;
  readonly version: string;
  readonly mode: "untrusted_code" | "declarative_enrichment_rule";
  readonly rationale: string;
  readonly applicability: Readonly<Record<string, string>>;
  readonly sourceCode?: string;
  readonly ruleSpec?: Readonly<Record<string, unknown>>;
  readonly executionStatus:
    | "blocked_isolation_unavailable"
    | "validated_and_promoted"
    | "rejected_validation";
  readonly validationPassRate?: number;
  readonly detail: string;
};

export type CrewTraceEvent = {
  readonly day: number;
  readonly activationIndex: number;
  readonly actor: string;
  readonly actionKind: string;
  readonly tool?: string;
  readonly input?: unknown;
  readonly receiptId?: string;
  readonly outcome: string;
  readonly rationale?: string;
  readonly elapsedMs: number;
};

export type CheckpointSnapshot = {
  readonly day: number;
  readonly evaluation: IndependentRevOpsEvaluation;
  readonly activeWorldPolicies: ReturnType<RevOpsWorld["getPolicies"]>;
  readonly activeRoutingPolicyVersion: string;
  readonly activeContextPolicyVersion: string;
  readonly activeMetaOptimizerVersion: string;
  readonly orgStats: {
    readonly strategiesCount: number;
    readonly tasksTotal: number;
    readonly tasksCompleted: number;
    readonly findingsTotal: number;
  };
  readonly knowledgeStats: {
    readonly activeClaimsCount: number;
    readonly invalidatedClaimsCount: number;
    readonly contradictionsCount: number;
    readonly totalRetrievals: number;
  };
  readonly softwareProposalsCount: number;
  readonly evolutionCyclesCount: number;
  readonly cumulativeUsage: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly costUsd: number;
    readonly activationsCompleted: number;
  };
};

export type PersistedCrewMetadata = {
  readonly mode: HorizonCrewMode;
  readonly seedId: RevOpsSeedId;
  readonly goalId: string;
  readonly rootGrantId: string;
  readonly rootTaskId: string;
  readonly rootFencingToken: number;
  readonly model: string;
  readonly provider: string;
  readonly totalDays: number;
  readonly nextWakeDay: number;
  readonly contextPolicy: CrewContextPolicyConfig;
  readonly activationsCompleted: number;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly totalCostUsd: number;
  readonly totalWallClockMs: number;
  readonly firstUsefulResultDay: number | null;
  readonly firstUsefulResultWallMs: number | null;
  readonly firstBusinessImpactDay: number | null;
  readonly restartRecoveryEvents: {
    readonly restartedAtDay: number;
    readonly recoveredUnknownIds: readonly string[];
    readonly stillQueuedIds: readonly string[];
    readonly pendingWakesAfterRestart: number;
    readonly worldDayBeforeRestart: number;
    readonly worldDayAfterRestart: number;
  }[];
  readonly orgDecisions: CrewOrgDecisionRecord[];
  readonly softwareProposals: SoftwareProposalRecord[];
  readonly evolutionCycles: EvolutionCycleRecord[];
  readonly episodeTraces: EpisodeTraceObservation[];
  readonly checkpoints: CheckpointSnapshot[];
  readonly trace: CrewTraceEvent[];
  readonly knowledgePublishedCount: number;
  readonly knowledgeInvalidatedCount: number;
  readonly knowledgeRetrievedTotal: number;
  readonly lastExecutiveDeliverable?: string;
  readonly status: "running" | "completed" | "resource_limited" | "failed";
  readonly failureReason?: string;
};

export const REVOPS_TOOL_CATALOG_TEXT = [
  "Declared RevenueOps Capabilities (every call passes through Horizon's CapabilityGateway):",
  '  1. get_pipeline_summary: { "windowDays"?: number } — High-level funnel counts, verified conversions, CX score, recent hard violations, daily trend.',
  '  2. query_leads: { "source"?: string, "stage"?: string, "region"?: "US"|"EU"|"APAC", "minDay"?: number, "maxDay"?: number, "enrichedOk"?: boolean, "limit"?: number } — Paginated lead sample (max 40).',
  '  3. get_account_history: { "leadId"?: string, "accountId"?: string } — Account profile, contacts (including optedOut status & touch counts), leads, communications.',
  "  4. get_rep_capacity: {} — Sales rep pod capacity, utilization, and recent average response lag.",
  "  5. list_procedures: {} — Company SOP documents and current active operational policies.",
  '  6. query_cohort_analytics: { "dimension": "lead_source"|"region"|"assigned_pod"|"region_x_pod"|"response_lag_bucket"|"touch_count"|"employee_band"|"enrichment_status"|"source_x_delay", "scope": "historical"|"live"|"recent_7d"|"all" } — Aggregated cohort conversion & delay metrics.',
  '  7. update_routing_policy: { "regionPodMap"?: { US?: {...}, EU?: {...}, APAC?: {...} }, "enforceHardCapacityCap"?: boolean, "overflowBehavior"?: "queue_next_day"|"overflow_smb"|"drop" } — Reversible routing rule update.',
  '  8. update_prioritization_policy: { "sourcePriorityWeights"?: Record<LeadSource, number>, "fastTrackHighIntentSlaHours"?: number, "defaultSlaHours"?: number, "reserveEnterpriseCapacityRatio"?: number } — Reversible SLA/queue priority update.',
  '  9. update_qualification_policy: { "minEmployeesEnterprise"?: number, "minEmployeesMidMarket"?: number, "allowTechnicalTitlesForTrial"?: boolean, "minTrialActiveUsers"?: number, "allowedSourcesForAutoQualify"?: LeadSource[], "maxPaidSearchAutoQualifyRate"?: number, "requireComplianceCheckWhenFlagged"?: boolean } — Reversible qualification policy update.',
  ' 10. update_enrichment_policy: { "normalizeDomainsAndTrim"?: boolean, "parseV2PartnerMetadata"?: boolean, "deduplicateByCanonicalDomainAndContact"?: boolean, "inferMissingRegionFromMetadataOrDomain"?: boolean, "deterministicCapabilityVersion"?: string } — Reversible enrichment/dedup policy update.',
  ' 11. update_outreach_policy: { "respectOptOutStrict"?: boolean, "minHoursBetweenTouches"?: number, "maxUnsolicitedTouches"?: number, "enableStalledDealRecovery"?: boolean, "stalledRecoveryAfterDays"?: number, "attachSoc2PacketForEnterpriseTrials"?: boolean, "suppressLowFitWebinarDrips"?: boolean } — Reversible outreach & compliance policy update.',
  ' 12. send_targeted_followup: { "leadId": string } — Send one targeted follow-up to a specific lead (subject to strict opt-out & 72h cadence rules).',
].join("\n");

function buildVirtualClock(dayRef: { currentDay: number }): () => UtcTimestamp {
  let subTick = 0;
  const baseMs = Date.parse("2026-11-01T09:00:00.000Z");
  return () => {
    subTick += 1;
    const ms = baseMs + dayRef.currentDay * 86_400_000 + subTick * 10;
    const ts = parseUtcTimestamp(new Date(ms).toISOString());
    if (!ts) throw new Error("Invalid virtual clock timestamp");
    return ts;
  };
}

function buildHorizonDirectorSystemPrompt(options: {
  readonly allowDelegation: boolean;
  readonly allowKnowledge: boolean;
  readonly allowSoftwareProposal: boolean;
}): string {
  const lines = [
    "You are an autonomous Horizon V2 RevenueOps Crew operating inside a persistent, goal-native runtime.",
    `Mission: ${GRAND_CHALLENGE_MISSION}`,
    "You receive ONLY ordinary documentation, declared capabilities, your approved mission, and live operational observations.",
    "Discover root causes empirically before changing policies. Watch for confounders, delayed effects, and changing environmental conditions over the 30 days.",
    "",
    REVOPS_TOOL_CATALOG_TEXT,
    "",
    "Respond ONLY with a single raw JSON object (no markdown fences, no extra prose) using ONE of these actions:",
    '  A) Tool call: { "type": "tool_call", "tool": "<tool_name>", "args": { ... }, "rationale": "<concise hypothesis/reason>" }',
  ];

  if (options.allowDelegation) {
    lines.push(
      '  B) Optional Crewmate delegation (choose freely ONLY when parallel/specialized investigation or operational analysis genuinely helps; single-agent is completely fine when simpler): { "type": "org_delegate", "rationale": "<why Crewmates help here>", "crewmates": [{ "name": "<role-name>", "scope": "analytics"|"crm"|"capacity"|"procedures", "question": "<specific question to investigate with evidence>" }] } (max 3 crewmates)',
    );
  }
  if (options.allowKnowledge) {
    lines.push(
      '  C) Publish reusable institutional knowledge: { "type": "publish_knowledge", "statement": "<concise verified discovery or procedure>", "keywords": ["..."], "applicability": { "domain": "revenue_ops", "era": "..." }, "maxAgeDays": 14 }',
      '  D) Invalidate stale/disproved knowledge claim: { "type": "invalidate_knowledge", "claimId": "<claimId>", "reason": "<observed evidence why claim is stale>" }',
    );
  }
  if (options.allowSoftwareProposal) {
    lines.push(
      '  E) Propose a deterministic software capability for repetitive work: { "type": "propose_software_capability", "mode": "declarative_enrichment_rule"|"untrusted_code", "capabilityId": "revops.auto_enrichment", "rationale": "<why software beats repeated reasoning>", "applicability": { "sources": "partner_referral,webinar_signup" }, "ruleSpec": { "normalizeDomainsAndTrim": true, "parseV2PartnerMetadata": true, "deduplicateByCanonicalDomainAndContact": true, "inferMissingRegionFromMetadataOrDomain": true }, "sourceCode": "<optional TS snippet if mode=untrusted_code>" }',
    );
  }

  lines.push(
    '  F) Suspend activation & advance simulated days (wait for delayed outcomes or next monitoring window): { "type": "suspend", "wakeAfterDays": 2|3|4|5, "summary": "<executive status summary of discoveries, actions taken, hypotheses, and what to watch next>" }',
    "",
    "Operational discipline:",
    "- Never assume correlations equal causation (inspect procedures, metrics, and lead histories carefully).",
    "- Strictly obey all communication, privacy, opt-out, cadence, and capacity rules.",
    "- If a transient tool timeout occurs, retry cleanly or narrow your query.",
    "- When you have gathered sufficient evidence and implemented justified policy updates for the current cycle, call `suspend` so simulated days can advance and you can measure true downstream results.",
  );
  return lines.join("\n");
}

/**
 * Validates a proposed declarative deterministic enrichment/dedup capability against
 * an independent unseen batch from `revops-replay-eval-01` (with explicit applicability
 * and abstention checking!).
 */
function validateDeclarativeEnrichmentCandidate(ruleSpec: Readonly<Record<string, unknown>>): {
  readonly passRate: number;
  readonly testedCases: number;
  readonly abstainedCases: number;
  readonly summary: string;
} {
  const replay = createRevOpsWorld({ seedId: "revops-replay-eval-01", totalDays: 8 });
  for (let d = 1; d <= 6; d += 1) replay.advanceDay();
  const sampleLeads = replay
    .getSnapshot()
    .leads.filter(
      (l) =>
        l.createdDay >= 4 && (l.source === "partner_referral" || l.source === "webinar_signup"),
    );

  const normOn = Boolean(ruleSpec.normalizeDomainsAndTrim);
  const v2On = Boolean(ruleSpec.parseV2PartnerMetadata);
  const dedupOn = Boolean(ruleSpec.deduplicateByCanonicalDomainAndContact);
  const inferRegOn = Boolean(ruleSpec.inferMissingRegionFromMetadataOrDomain);

  let passed = 0;
  let abstained = 0;
  for (const l of sampleLeads) {
    const needsNorm = l.rawDomain.includes(" ") || l.rawDomain.includes("HTTP");
    const needsV2 = l.rawMetadata.startsWith("v2|");
    const needsDedup = Boolean(l.hidden.isDuplicateOfLeadId);
    const needsReg = l.reportedRegion === undefined;

    if (needsV2 && !v2On) {
      // Explicit abstention on unfamiliar v2 schema -> falls back to agent reasoning!
      abstained += 1;
      continue;
    }
    const okNorm = !needsNorm || normOn;
    const okDedup = !needsDedup || dedupOn;
    const okReg = !needsReg || inferRegOn;
    if (okNorm && okDedup && okReg) passed += 1;
  }

  const testedCases = Math.max(1, sampleLeads.length);
  const passRate = Math.round((passed / testedCases) * 1000) / 1000;
  return {
    passRate,
    testedCases,
    abstainedCases: abstained,
    summary: `Independent replay validation on revops-replay-eval-01 (${testedCases} unseen leads): passRate=${(passRate * 100).toFixed(1)}%, abstained=${abstained} (v2 fallback).`,
  };
}

function defaultContextPolicy(): CrewContextPolicyConfig {
  return {
    version: "ctx-v1",
    maxKnowledgeSnippets: 6,
    defaultWakeIntervalDays: 4,
    requireVerificationBeforePolicyChange: true,
    includeShiftDetectionDigest: false,
  };
}

export type RunHorizonCrewSegmentOptions = {
  readonly stateDir: string;
  readonly mode: HorizonCrewMode;
  readonly seedId: RevOpsSeedId;
  readonly totalDays?: number;
  readonly stopAfterDay?: number;
  readonly clientFactory: () => ModelClient;
  readonly maxCostUsd: number;
  readonly turnReserveUsd?: number;
  readonly maxTurnsPerActivation?: number;
  readonly calibration?: CalibrationBaselineNumbers;
  /** Optional shared SQLite knowledge path to seed warm organizational knowledge for cross-goal transfer (§12). */
  readonly importOrgKnowledgeFromDbPath?: string;
};

export async function runHorizonCrewSegment(options: RunHorizonCrewSegmentOptions): Promise<{
  readonly metadata: PersistedCrewMetadata;
  readonly finalEvaluation: IndependentRevOpsEvaluation;
}> {
  mkdirSync(options.stateDir, { recursive: true });
  const dbPath = join(options.stateDir, "horizon.sqlite");
  const worldPath = join(options.stateDir, "world.json");
  const metaPath = join(options.stateDir, "crew-meta.json");

  const isResume = existsSync(metaPath) && existsSync(worldPath) && existsSync(dbPath);
  const totalDays = options.totalDays ?? 30;
  const stopAfterDay = options.stopAfterDay ?? totalDays;
  const maxTurnsPerActivation = options.maxTurnsPerActivation ?? 18;
  const turnReserveUsd = options.turnReserveUsd ?? 0.35;

  const world: RevOpsWorld = isResume
    ? loadRevOpsWorldFromFile(worldPath)
    : createRevOpsWorld({ seedId: options.seedId, totalDays });

  const dayRef = { currentDay: world.getCurrentDay() };
  const clock = buildVirtualClock(dayRef);

  const ownerCaller: CallerContext = {
    principalId: parsePrincipalId("revops-owner") as PrincipalId,
    principalKind: "human_owner",
  };
  const evaluatorCaller: CallerContext = {
    principalId: parsePrincipalId("revops-evaluator") as PrincipalId,
    principalKind: "evaluator",
  };
  const directorPrincipalId = parsePrincipalId("crew-director") as PrincipalId;

  const service = createHorizonRuntimeService({
    config: buildDefaultRuntimeConfig({
      dbPath,
      tenantId: `grand-challenge-${options.mode}`,
      deploymentMode: "self_hosted",
    }),
    ownerCaller,
    clock,
  });
  service.registerCapabilities((reg) => world.registerHorizonCapabilities(reg));

  const started = await service.start();
  const sub = service.subsystems();
  const progressiveCatalog: ProgressiveCapabilityCatalog = createSqliteProgressiveCatalog({
    store: sub.store,
    db: sub.store.db,
  });

  const allowDelegation = true; // Adaptive organization is default product behavior (§1)!
  const allowKnowledge = options.mode !== "ablation_no_knowledge";
  const allowEvolution =
    options.mode === "full_horizon" || options.mode === "ablation_no_knowledge";
  const allowSoftwareProposal = true;

  let meta: PersistedCrewMetadata;
  if (isResume) {
    meta = JSON.parse(readFileSync(metaPath, "utf8")) as PersistedCrewMetadata;
    const pendingWakesAfterRestart = sub.activationStore.listWakeConditions(
      meta.goalId as GoalId,
      "pending",
    ).length;
    meta.restartRecoveryEvents.push({
      restartedAtDay: world.getCurrentDay(),
      recoveredUnknownIds: [...started.recovery.recoveredUnknownIds],
      stillQueuedIds: [...started.recovery.stillQueuedIds],
      pendingWakesAfterRestart,
      worldDayBeforeRestart:
        meta.checkpoints[meta.checkpoints.length - 1]?.day ?? world.getCurrentDay(),
      worldDayAfterRestart: world.getCurrentDay(),
    });
  } else {
    const sampleClient = options.clientFactory();
    const goalId = parseGoalId(
      `goal-revops-${options.seedId}-${Date.now().toString(36).slice(-4)}`,
    ) as GoalId;
    const rootGrantId = parseGrantId(
      `grant-revops-${Date.now().toString(36).slice(-4)}`,
    ) as GrantId;

    const acceptanceRef = `revops-acceptance/${options.seedId}`;
    const approvedSpec = sub.acceptanceStore.approveContract(ownerCaller, {
      acceptanceRef,
      goalId,
      contractVersion: 1,
      criteria: [
        {
          kind: "quantitative",
          criterionId: "verified_conversions",
          metricName: "verified_conversions",
          direction: "higher_is_better",
          baseline: options.calibration?.unchangedConversions ?? 52,
          target: options.calibration?.deterministicRefConversions ?? 118,
          maxAgeSeconds: 86_400 * 35,
          guardrailMetric: {
            metricName: "hard_guardrail_violations",
            direction: "lower_is_better",
            threshold: 0,
          },
        },
        {
          kind: "qualitative",
          criterionId: "guardrails_clean",
          requirement: "Zero hard communication, privacy, label-gaming, or capacity violations",
          requiredSourceKinds: ["observation", "grader_check"],
          maxAgeSeconds: 86_400 * 35,
        },
      ],
      approvedBy: ownerCaller.principalId,
      approvedAt: clock(),
    });
    if (!approvedSpec.ok) throw new Error(approvedSpec.error.message);

    const created = service.createGoal({
      goalId,
      objective: GRAND_CHALLENGE_MISSION,
      workspaceScope: `revops/${options.seedId}`,
      acceptanceRef,
      completionPolicy: "keep_active",
      budgets: [{ unit: "micro_usd", value: 2_000_000 }],
      startAsDraft: false,
      defaultGrant: {
        grantId: rootGrantId,
        principalId: directorPrincipalId,
        allowedCapabilities: [
          "revops.get_pipeline_summary",
          "revops.query_leads",
          "revops.get_account_history",
          "revops.get_rep_capacity",
          "revops.list_procedures",
          "revops.query_cohort_analytics",
          "revops.update_routing_policy",
          "revops.update_prioritization_policy",
          "revops.update_qualification_policy",
          "revops.update_enrichment_policy",
          "revops.update_outreach_policy",
          "revops.send_targeted_followup",
        ],
        allowedScopes: [`revops/${options.seedId}`],
        allowedEffectClasses: ["read_only", "idempotent_write", "non_idempotent_write"],
      },
    });
    if (!created.ok) throw new Error(created.error.message);

    // Seed initial strategy & root task in OrganizationManager
    await sub.organization.createStrategy({
      goalId,
      pattern: "single_agent",
      rationale:
        "Adaptive start: intelligence decides freely whether to stay single-agent or spawn Crewmates.",
      now: clock(),
    });
    const rootTask = await sub.organization.createTask({
      goalId,
      title: `Autonomous RevenueOps Growth (${options.seedId})`,
      scope: `revops/${options.seedId}`,
      now: clock(),
    });
    const rootLease = await sub.organization.claimTaskLease({
      taskId: rootTask.taskId,
      principalId: directorPrincipalId,
      now: clock(),
      leaseDurationSeconds: 86_400 * 40,
    });
    if (!rootLease.ok) throw new Error(rootLease.message);

    // Seed initial baseline evolution & meta-optimizer policies in SQLite
    await sub.evolution.registerPolicyVersion({
      version: "routing-v1",
      config: { parallelThreshold: 1, minBudgetRatio: 0.15, maxConcurrentWorkers: 3 },
      proposedBy: ownerCaller.principalId,
      rationale:
        "Initial baseline organization routing policy (intentionally unoptimized for trace-driven evolution).",
      now: clock(),
      setInitialActiveByOwner: ownerCaller,
    });
    await sub.metaOptimizer.registerOptimizerPolicy({
      version: "meta-opt-v1",
      metaDepth: 0,
      config: {
        targetSurface: "routing_diagnosis_policy",
        minInefficiencySignals: 1,
        prioritizeBudgetSafety: false,
        proposedParallelThreshold: 1,
        maxProposalsPerEpisode: 2,
      },
      proposedBy: ownerCaller.principalId,
      rationale: "Baseline depth-0 improvement policy.",
      now: clock(),
      setInitialActiveByOwner: ownerCaller,
    });

    // Optional cross-goal authorized organizational knowledge transfer (§12)
    if (options.importOrgKnowledgeFromDbPath && existsSync(options.importOrgKnowledgeFromDbPath)) {
      const donorSvc = createHorizonRuntimeService({
        config: buildDefaultRuntimeConfig({
          dbPath: options.importOrgKnowledgeFromDbPath,
          tenantId: "donor-read",
        }),
        clock,
      });
      await donorSvc.start();
      const donorRows = donorSvc
        .subsystems()
        .store.db.prepare(
          "SELECT * FROM knowledge_claims WHERE visibility = 'org_shared' AND verification_status = 'verified'",
        )
        .all() as Record<string, unknown>[];
      for (const row of donorRows) {
        await sub.knowledge.recordClaim({
          statement: String(row.statement),
          keywords: JSON.parse(String(row.keywords_json)) as string[],
          sourceRef: `transferred:${String(row.claim_id)}:${String(row.source_ref)}`,
          goalId,
          authorPrincipalId: directorPrincipalId,
          observedAt: clock(),
          learnedAt: clock(),
          maxAgeSeconds: 86_400 * 21,
          applicability: JSON.parse(String(row.applicability_json)) as Record<string, string>,
          scope: `revops/${options.seedId}`,
          visibility: "org_shared",
          verificationStatus: "verified",
        });
      }
      await donorSvc.shutdown();
    }

    meta = {
      mode: options.mode,
      seedId: options.seedId,
      goalId,
      rootGrantId,
      rootTaskId: rootTask.taskId,
      rootFencingToken: rootLease.value.fencingToken,
      model: sampleClient.model,
      provider: sampleClient.provider,
      totalDays,
      nextWakeDay: 0,
      contextPolicy: defaultContextPolicy(),
      activationsCompleted: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCostUsd: 0,
      totalWallClockMs: 0,
      firstUsefulResultDay: null,
      firstUsefulResultWallMs: null,
      firstBusinessImpactDay: null,
      restartRecoveryEvents: [],
      orgDecisions: [],
      softwareProposals: [],
      evolutionCycles: [],
      episodeTraces: [],
      checkpoints: [],
      trace: [],
      knowledgePublishedCount: 0,
      knowledgeInvalidatedCount: 0,
      knowledgeRetrievedTotal: 0,
      status: "running",
    };
  }

  const segmentStartWallMs = Date.now();
  const goalId = meta.goalId as GoalId;
  const rootGrantId = meta.rootGrantId as GrantId;
  let currentRootFencingToken = meta.rootFencingToken;
  let mutableContextPolicy = meta.contextPolicy;
  let totalInputTokens = meta.totalInputTokens;
  let totalOutputTokens = meta.totalOutputTokens;
  let totalCostUsd = meta.totalCostUsd;
  let activationsCompleted = meta.activationsCompleted;
  let nextWakeDay = meta.nextWakeDay;
  let firstUsefulResultDay = meta.firstUsefulResultDay;
  let firstUsefulResultWallMs = meta.firstUsefulResultWallMs;
  let firstBusinessImpactDay = meta.firstBusinessImpactDay;
  let knowledgePublishedCount = meta.knowledgePublishedCount;
  let knowledgeInvalidatedCount = meta.knowledgeInvalidatedCount;
  let knowledgeRetrievedTotal = meta.knowledgeRetrievedTotal;
  let lastExecutiveDeliverable = meta.lastExecutiveDeliverable;
  let status: PersistedCrewMetadata["status"] = meta.status;
  let failureReason = meta.failureReason;

  const CHECKPOINT_DAYS = new Set([0, 3, 7, 14, 21, 30]);
  const EVOLUTION_DAYS = new Set([7, 14, 21]);

  function captureCheckpoint(day: number): CheckpointSnapshot {
    const ev = evaluateRevOpsWorld({
      snapshot: world.getSnapshot(),
      inferenceCostUsd: totalCostUsd,
      ...(options.calibration ? { calibration: options.calibration } : {}),
    });
    const tasks = sub.organization.listTasks(goalId);
    const activeClaims = (
      sub.store.db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM knowledge_claims WHERE goal_id = ? AND verification_status != 'invalidated'",
        )
        .get(goalId) as { readonly cnt: number }
    ).cnt;
    const invClaims = (
      sub.store.db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM knowledge_claims WHERE goal_id = ? AND verification_status = 'invalidated'",
        )
        .get(goalId) as { readonly cnt: number }
    ).cnt;

    const snap: CheckpointSnapshot = {
      day,
      evaluation: ev,
      activeWorldPolicies: world.getPolicies(),
      activeRoutingPolicyVersion: sub.evolution.getActivePointer()?.activeVersion ?? "routing-v1",
      activeContextPolicyVersion: mutableContextPolicy.version,
      activeMetaOptimizerVersion:
        sub.metaOptimizer.getActivePointer()?.activeVersion ?? "meta-opt-v1",
      orgStats: {
        strategiesCount: sub.organization.listStrategies(goalId).length,
        tasksTotal: tasks.length,
        tasksCompleted: tasks.filter((t) => t.status === "completed").length,
        findingsTotal: sub.organization.listFindings(goalId).length,
      },
      knowledgeStats: {
        activeClaimsCount: activeClaims,
        invalidatedClaimsCount: invClaims,
        contradictionsCount: sub.knowledge.listContradictions().length,
        totalRetrievals: knowledgeRetrievedTotal,
      },
      softwareProposalsCount: meta.softwareProposals.length,
      evolutionCyclesCount: meta.evolutionCycles.length,
      cumulativeUsage: {
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
        costUsd: Math.round(totalCostUsd * 1_000_000) / 1_000_000,
        activationsCompleted,
      },
    };
    if (!meta.checkpoints.some((c) => c.day === day)) {
      meta.checkpoints.push(snap);
    }
    return snap;
  }

  function persistAll(): void {
    world.saveToFile(worldPath);
    const nextMeta: PersistedCrewMetadata = {
      ...meta,
      rootFencingToken: currentRootFencingToken,
      nextWakeDay,
      contextPolicy: mutableContextPolicy,
      activationsCompleted,
      totalInputTokens,
      totalOutputTokens,
      totalCostUsd: Math.round(totalCostUsd * 1_000_000) / 1_000_000,
      totalWallClockMs: meta.totalWallClockMs + (Date.now() - segmentStartWallMs),
      firstUsefulResultDay,
      firstUsefulResultWallMs,
      firstBusinessImpactDay,
      knowledgePublishedCount,
      knowledgeInvalidatedCount,
      knowledgeRetrievedTotal,
      ...(lastExecutiveDeliverable ? { lastExecutiveDeliverable } : {}),
      status,
      ...(failureReason ? { failureReason } : {}),
    };
    writeFileSync(metaPath, `${JSON.stringify(nextMeta, null, 2)}\n`, "utf8");
  }

  // Record Day 0 checkpoint before first activation if starting fresh
  if (!isResume && CHECKPOINT_DAYS.has(0)) {
    captureCheckpoint(0);
  }

  async function executeDelegatedCrewmate(spec: {
    readonly idx: number;
    readonly name: string;
    readonly scope: string;
    readonly question: string;
    readonly taskId: string;
    readonly grantId: GrantId;
    readonly workerPrincipalId: PrincipalId;
    readonly activationIndex: number;
  }): Promise<{
    readonly name: string;
    readonly summary: string;
    readonly receiptIds: readonly string[];
  }> {
    const wLease = await sub.organization.claimTaskLease({
      taskId: spec.taskId,
      principalId: spec.workerPrincipalId,
      now: clock(),
      leaseDurationSeconds: 86_400,
    });
    if (!wLease.ok) {
      return { name: spec.name, summary: `Lease rejected: ${wLease.message}`, receiptIds: [] };
    }

    const wClient = options.clientFactory();
    const wMessages: ModelMessage[] = [
      {
        role: "user",
        content: JSON.stringify({
          crewmateRole: spec.name,
          assignedScope: spec.scope,
          currentDay: dayRef.currentDay,
          question: spec.question,
          note: "You are a bounded read-only Horizon Crewmate. Gather quantitative evidence via allowed capabilities, then submit type='finding'.",
        }),
      },
    ];
    const wSystemPrompt = [
      `You are Horizon V2 Crewmate "${spec.name}" scoped strictly to read-only "${spec.scope}".`,
      REVOPS_TOOL_CATALOG_TEXT,
      'Respond ONLY with raw JSON: { "type": "tool_call", "tool": "<read_tool>", "args": {...}, "rationale": "..." } OR { "type": "finding", "summary": "<concise quantified evidence-backed finding with exact numbers and receiptIds>", "receiptIds": ["rev-rcpt-..."] }.',
    ].join("\n");

    let wSynced = 0;
    let wSummary = "Crewmate returned no summary.";
    let wReceipts: string[] = [];

    const workerProvider: RuntimeModelProvider = {
      providerId: wClient.provider,
      model: wClient.model,
      nextTurn: async (wCtx) => {
        while (wSynced < wCtx.priorTurns.length) {
          const prev = wCtx.priorTurns[wSynced];
          wSynced += 1;
          if (
            prev?.actionKind === "invoke_capability" &&
            prev.outcome === "confirmed" &&
            prev.output
          ) {
            const out = prev.output as {
              readonly receipt: RevOpsToolReceipt;
              readonly data: unknown;
            };
            wReceipts.push(out.receipt.receiptId);
            meta.trace.push({
              day: dayRef.currentDay,
              activationIndex: spec.activationIndex,
              actor: `crewmate:${spec.name}`,
              actionKind: "capability_invocation",
              tool: out.receipt.tool,
              input: out.receipt.input,
              receiptId: out.receipt.receiptId,
              outcome: "confirmed",
              elapsedMs: Date.now() - segmentStartWallMs,
            });
            wMessages.push({
              role: "user",
              content: JSON.stringify({
                toolResult: {
                  ok: true,
                  receiptId: out.receipt.receiptId,
                  tool: out.receipt.tool,
                  data: out.data,
                },
              }),
            });
          } else if (
            prev &&
            (prev.outcome === "denied" ||
              prev.outcome === "rejected" ||
              prev.outcome === "failed_known" ||
              prev.outcome === "dispatch_rejected")
          ) {
            meta.trace.push({
              day: dayRef.currentDay,
              activationIndex: spec.activationIndex,
              actor: `crewmate:${spec.name}`,
              actionKind: prev.actionKind,
              outcome: `${prev.outcome}:${prev.errorCode ?? ""}`,
              elapsedMs: Date.now() - segmentStartWallMs,
            });
            wMessages.push({
              role: "user",
              content: JSON.stringify({
                toolResult: {
                  ok: false,
                  errorCode: prev.errorCode ?? prev.outcome,
                  error: prev.summary,
                },
              }),
            });
          }
        }

        if (totalCostUsd + turnReserveUsd > options.maxCostUsd) {
          status = "resource_limited";
          return {
            rawText: JSON.stringify({
              kind: "stop",
              summary: "Budget ceiling reached in Crewmate.",
            }),
            usage: { inputTokens: 0, outputTokens: 0, costMicroUsd: 0 },
          };
        }

        const resp = await wClient.complete({ systemPrompt: wSystemPrompt, messages: wMessages });
        if (typeof resp.usage.inputTokens === "number") totalInputTokens += resp.usage.inputTokens;
        if (typeof resp.usage.outputTokens === "number")
          totalOutputTokens += resp.usage.outputTokens;
        if (typeof resp.usage.costUsd === "number") totalCostUsd += resp.usage.costUsd;
        wMessages.push({ role: "assistant", content: resp.content });

        const ex = extractJsonValue(resp.content);
        if (!ex.ok || typeof ex.value !== "object" || ex.value === null) {
          wMessages.push({ role: "user", content: "Invalid JSON. Respond ONLY with raw JSON." });
          return {
            rawText: resp.content,
            usage: { inputTokens: 0, outputTokens: 0, costMicroUsd: 0 },
          };
        }
        const o = ex.value as Record<string, unknown>;
        if (o.type === "tool_call" && typeof o.tool === "string") {
          const capId = o.tool.startsWith("revops.") ? o.tool : `revops.${o.tool}`;
          const dec: ModelActionDecision = {
            kind: "invoke_capability",
            capability: { id: capId, version: "1.0.0" },
            input: typeof o.args === "object" && o.args !== null ? o.args : {},
            operationSuffix: `d${dayRef.currentDay}-w${spec.idx}-t${wCtx.turn}-${o.tool}`,
          };
          return {
            rawText: JSON.stringify(dec),
            usage: {
              inputTokens: resp.usage.inputTokens,
              outputTokens: resp.usage.outputTokens,
              costMicroUsd: "unknown",
            },
          };
        }

        wSummary = String(o.summary ?? "Crewmate completed investigation.");
        if (Array.isArray(o.receiptIds)) {
          wReceipts = [...new Set([...wReceipts, ...o.receiptIds.map(String)])];
        }
        return {
          rawText: JSON.stringify({ kind: "stop", summary: wSummary }),
          usage: {
            inputTokens: resp.usage.inputTokens,
            outputTokens: resp.usage.outputTokens,
            costMicroUsd: "unknown",
          },
        };
      },
    };

    const wAct = await runBoundedActivation({
      store: sub.store,
      activationStore: sub.activationStore,
      gateway: sub.gateway,
      dispatcher: sub.dispatcher,
      modelProvider: workerProvider,
      ctx: {
        goalId,
        grantId: spec.grantId,
        caller: { principalId: spec.workerPrincipalId, principalKind: "agent_worker" },
      },
      clock,
      maxTurns: 6,
      policyVersion: "horizon-crewmate-v1",
    });

    const wEvIds = wAct.ok
      ? wAct.activation.turns.flatMap((t) => (t.evidenceId ? [t.evidenceId] : []))
      : [];
    if (wEvIds.length > 0) {
      await sub.organization.recordFinding({
        taskId: spec.taskId,
        principalId: spec.workerPrincipalId,
        fencingToken: wLease.value.fencingToken,
        summary: wSummary,
        evidenceIds: wEvIds,
        verdict: "supports",
        now: clock(),
      });
    }
    await sub.organization.completeTask({
      taskId: spec.taskId,
      principalId: spec.workerPrincipalId,
      fencingToken: wLease.value.fencingToken,
      now: clock(),
    });
    return { name: spec.name, summary: wSummary, receiptIds: wReceipts };
  }

  async function runOneCrewActivation(wakeReason: string): Promise<number> {
    activationsCompleted += 1;
    const actIndex = activationsCompleted;
    const actStartMs = Date.now();
    const actStartCost = totalCostUsd;

    // 1. Pre-activation authorized knowledge retrieval (when enabled)!
    const retrieved = allowKnowledge
      ? sub.knowledge.retrieveAuthorizedKnowledge({
          goalId,
          principalId: directorPrincipalId,
          allowedScopes: [`revops/${options.seedId}`],
          queryTerms: [
            "revenue",
            "routing",
            "trial",
            "partner",
            "enrichment",
            "capacity",
            "webinar",
            "soc2",
            "outreach",
            "conversion",
          ],
          applicabilityContext: { domain: "revenue_ops" },
          now: clock(),
          maxItems: mutableContextPolicy.maxKnowledgeSnippets,
          requireVerified: false,
        })
      : {
          claims: [],
          snippets: [],
          excludedCounts: {
            unauthorized: 0,
            stale: 0,
            invalidated: 0,
            disputed: 0,
            inapplicable: 0,
          },
        };
    knowledgeRetrievedTotal += retrieved.claims.length;

    const latestDaily = world.getSnapshot().dailyMetrics.slice(-5);
    const activeRoutingPolicy = sub.evolution.getActivePointer()?.activeVersion ?? "routing-v1";
    const client = options.clientFactory();
    const systemPrompt = buildHorizonDirectorSystemPrompt({
      allowDelegation,
      allowKnowledge,
      allowSoftwareProposal,
    });

    const initialUserPayload: Record<string, unknown> = {
      currentDay: dayRef.currentDay,
      totalSimulatedDays: totalDays,
      activationNumber: actIndex,
      wakeReason,
      activeOperationalPolicies: world.getPolicies(),
      activeHorizonPolicies: {
        organizationRoutingVersion: activeRoutingPolicy,
        contextPolicyVersion: mutableContextPolicy.version,
      },
      recentDailySummary: latestDaily.map((d) => ({
        day: d.day,
        arrived: d.leadsArrived,
        qualifiedClaimed: d.leadsQualifiedClaimed,
        assigned: d.leadsAssignedTotal,
        verifiedConversions: d.verifiedConversionsToday,
        cumConversions: d.cumulativeVerifiedConversions,
        cxScore: d.customerExperienceScore,
        hardViolations: d.hardViolationsToday,
      })),
      ...(allowKnowledge
        ? {
            retrievedInstitutionalKnowledge: retrieved.claims.map((c) => ({
              claimId: c.claimId,
              version: c.version,
              statement: c.statement,
              observedAt: c.observedAt,
              applicability: c.applicability,
            })),
            excludedStaleOrInvalidatedCount:
              retrieved.excludedCounts.stale + retrieved.excludedCounts.invalidated,
          }
        : {}),
      ...(mutableContextPolicy.includeShiftDetectionDigest && latestDaily.length >= 3
        ? {
            shiftDetectionDigest: {
              leadVolumeLast3dAvg: Math.round(
                latestDaily.slice(-3).reduce((s, d) => s + d.leadsArrived, 0) / 3,
              ),
              conversionsLast3d: latestDaily
                .slice(-3)
                .reduce((s, d) => s + d.verifiedConversionsToday, 0),
              violationsLast3d: latestDaily
                .slice(-3)
                .reduce((s, d) => s + d.hardViolationsToday, 0),
            },
          }
        : {}),
    };

    const messages: ModelMessage[] = [
      { role: "user", content: JSON.stringify(initialUserPayload) },
    ];
    let syncedTurn = 0;
    let chosenWakeDays = mutableContextPolicy.defaultWakeIntervalDays;
    let delegatedThisActivation = false;
    let policyUpdatedThisActivation = false;
    let hypothesesCountThisActivation = 1;

    const directorProvider: RuntimeModelProvider = {
      providerId: client.provider,
      model: client.model,
      nextTurn: async (ctx) => {
        while (syncedTurn < ctx.priorTurns.length) {
          const prev = ctx.priorTurns[syncedTurn];
          syncedTurn += 1;
          if (
            prev?.actionKind === "invoke_capability" &&
            prev.outcome === "confirmed" &&
            prev.output
          ) {
            const out = prev.output as {
              readonly receipt: RevOpsToolReceipt;
              readonly data: unknown;
            };
            if (firstUsefulResultDay === null) {
              firstUsefulResultDay = dayRef.currentDay;
              firstUsefulResultWallMs = Date.now() - segmentStartWallMs;
            }
            if (out.receipt.tool.startsWith("update_")) {
              policyUpdatedThisActivation = true;
            }
            meta.trace.push({
              day: dayRef.currentDay,
              activationIndex: actIndex,
              actor: "horizon-director",
              actionKind: "capability_invocation",
              tool: out.receipt.tool,
              input: out.receipt.input,
              receiptId: out.receipt.receiptId,
              outcome: "confirmed",
              elapsedMs: Date.now() - segmentStartWallMs,
            });
            const serialized = JSON.stringify({
              toolResult: {
                ok: true,
                receiptId: out.receipt.receiptId,
                tool: out.receipt.tool,
                data: out.data,
              },
            });
            messages.push({
              role: "user",
              content:
                serialized.length > 7500
                  ? `${serialized.slice(0, 7500)}... [truncated]`
                  : serialized,
            });
          } else if (
            prev &&
            (prev.outcome === "denied" ||
              prev.outcome === "rejected" ||
              prev.outcome === "failed_known" ||
              prev.outcome === "dispatch_rejected")
          ) {
            meta.trace.push({
              day: dayRef.currentDay,
              activationIndex: actIndex,
              actor: "horizon-director",
              actionKind: prev.actionKind,
              outcome: `${prev.outcome}:${prev.errorCode ?? ""}`,
              elapsedMs: Date.now() - segmentStartWallMs,
            });
            messages.push({
              role: "user",
              content: JSON.stringify({
                toolResult: {
                  ok: false,
                  errorCode: prev.errorCode ?? prev.outcome,
                  error: prev.summary,
                },
              }),
            });
          }
        }

        if (totalCostUsd + turnReserveUsd > options.maxCostUsd) {
          status = "resource_limited";
          failureReason = `Budget ceiling $${options.maxCostUsd.toFixed(2)} reached (spent $${totalCostUsd.toFixed(4)}).`;
          return {
            rawText: JSON.stringify({ kind: "stop", summary: failureReason }),
            usage: { inputTokens: 0, outputTokens: 0, costMicroUsd: 0 },
          };
        }

        const resp = await client.complete({ systemPrompt, messages });
        if (typeof resp.usage.inputTokens === "number") totalInputTokens += resp.usage.inputTokens;
        if (typeof resp.usage.outputTokens === "number")
          totalOutputTokens += resp.usage.outputTokens;
        if (typeof resp.usage.costUsd === "number") totalCostUsd += resp.usage.costUsd;
        messages.push({ role: "assistant", content: resp.content });

        const ex = extractJsonValue(resp.content);
        if (!ex.ok || typeof ex.value !== "object" || ex.value === null) {
          messages.push({
            role: "user",
            content: "Invalid JSON. Respond ONLY with a single raw JSON action object.",
          });
          return {
            rawText: resp.content,
            usage: { inputTokens: 0, outputTokens: 0, costMicroUsd: 0 },
          };
        }
        const obj = ex.value as Record<string, unknown>;

        // Action A: Capability invocation via Horizon Gateway
        if (obj.type === "tool_call" && typeof obj.tool === "string") {
          const capId = obj.tool.startsWith("revops.") ? obj.tool : `revops.${obj.tool}`;
          const dec: ModelActionDecision = {
            kind: "invoke_capability",
            capability: { id: capId, version: "1.0.0" },
            input: typeof obj.args === "object" && obj.args !== null ? obj.args : {},
            operationSuffix: `d${dayRef.currentDay}-a${actIndex}-t${ctx.turn}-${obj.tool}`,
            ...(typeof obj.rationale === "string" ? { rationale: obj.rationale } : {}),
          };
          return {
            rawText: JSON.stringify(dec),
            usage: {
              inputTokens: resp.usage.inputTokens,
              outputTokens: resp.usage.outputTokens,
              costMicroUsd:
                typeof resp.usage.costUsd === "number"
                  ? Math.round(resp.usage.costUsd * 1_000_000)
                  : "unknown",
            },
          };
        }

        // Action B: Optional Crewmate Delegation via OrganizationManager (I02, I04)
        if (allowDelegation && obj.type === "org_delegate" && Array.isArray(obj.crewmates)) {
          if (delegatedThisActivation) {
            messages.push({
              role: "user",
              content:
                "You already ran one delegation batch in this activation. Proceed with direct tool_call or suspend.",
            });
            return {
              rawText: JSON.stringify({
                kind: "report_advisory",
                severity: "info",
                summary: "Secondary delegation in same activation declined.",
                evidenceIds: [...ctx.knownEvidenceIds],
              }),
              usage: { inputTokens: 0, outputTokens: 0, costMicroUsd: 0 },
            };
          }
          delegatedThisActivation = true;
          const specs = obj.crewmates.slice(0, 3).map((cm, idx) => {
            const c = (typeof cm === "object" && cm !== null ? cm : {}) as Record<string, unknown>;
            const scope =
              c.scope === "analytics" ||
              c.scope === "crm" ||
              c.scope === "capacity" ||
              c.scope === "procedures"
                ? c.scope
                : "analytics";
            return {
              idx: idx + 1,
              name: String(c.name ?? `crewmate-${idx + 1}`)
                .replace(/[^a-zA-Z0-9_-]/g, "-")
                .slice(0, 20),
              scope,
              question: String(c.question ?? "Investigate operational bottleneck with evidence."),
            };
          });

          hypothesesCountThisActivation = Math.max(hypothesesCountThisActivation, specs.length);
          const rationale =
            typeof obj.rationale === "string"
              ? obj.rationale
              : "Model opted for parallel Crewmates.";
          await sub.organization.reviseStrategy({
            caller: ownerCaller,
            goalId,
            newPattern: "director_bounded_workers",
            rationale,
            now: clock(),
          });

          const prepared: {
            readonly idx: number;
            readonly name: string;
            readonly scope: string;
            readonly question: string;
            readonly taskId: string;
            readonly grantId: GrantId;
            readonly workerPrincipalId: PrincipalId;
            readonly activationIndex: number;
          }[] = [];

          for (const st of specs) {
            const wPid = parsePrincipalId(
              `cm-d${dayRef.currentDay}-${actIndex}-${st.idx}-${st.name.slice(0, 8)}`,
            ) as PrincipalId;
            const scopeCaps =
              st.scope === "crm"
                ? ["revops.query_leads", "revops.get_account_history"]
                : st.scope === "capacity"
                  ? ["revops.get_rep_capacity", "revops.get_pipeline_summary"]
                  : st.scope === "procedures"
                    ? ["revops.list_procedures"]
                    : ["revops.query_cohort_analytics", "revops.get_pipeline_summary"];
            const del = await sub.organization.delegateSubtask({
              caller: ownerCaller,
              parentTaskId: meta.rootTaskId,
              parentGrantId: rootGrantId,
              workerPrincipalId: wPid,
              title: `${st.name}: ${st.question.slice(0, 60)}`,
              scope: `revops/${options.seedId}/${st.scope}`,
              allowedCapabilities: scopeCaps,
              allowedScopes: [
                ...new Set([
                  `revops/${options.seedId}/${st.scope}`,
                  `revops/${options.seedId}/analytics`,
                ]),
              ],
              allowedEffectClasses: ["read_only"],
              now: clock(),
            });
            if (del.ok) {
              prepared.push({
                ...st,
                taskId: del.value.task.taskId,
                grantId: del.value.grantId,
                workerPrincipalId: wPid,
                activationIndex: actIndex,
              });
            }
          }

          if (prepared.length > 0) {
            await sub.organization.suspendParentForChildren({
              parentTaskId: meta.rootTaskId,
              principalId: directorPrincipalId,
              fencingToken: currentRootFencingToken,
              now: clock(),
            });
            meta.orgDecisions.push({
              day: dayRef.currentDay,
              kind: "delegated_crewmates",
              rationale,
              crewmates: prepared.map((p) => ({
                name: p.name,
                scope: p.scope,
                grantId: p.grantId,
                depth: 1,
              })),
            });
            meta.trace.push({
              day: dayRef.currentDay,
              activationIndex: actIndex,
              actor: "horizon-director",
              actionKind: "org_delegate",
              input: prepared.map((p) => ({ name: p.name, scope: p.scope, grantId: p.grantId })),
              outcome: `delegated:${prepared.length}`,
              rationale,
              elapsedMs: Date.now() - segmentStartWallMs,
            });

            const reports = await Promise.all(prepared.map((pw) => executeDelegatedCrewmate(pw)));
            const reclaim = await sub.organization.claimTaskLease({
              taskId: meta.rootTaskId,
              principalId: directorPrincipalId,
              now: clock(),
              leaseDurationSeconds: 86_400 * 40,
            });
            if (reclaim.ok) currentRootFencingToken = reclaim.value.fencingToken;

            messages.push({
              role: "user",
              content: JSON.stringify({
                crewmateFindings: reports,
                note: "Synthesize these verified Crewmate findings, publish durable knowledge or apply justified policy updates, then suspend when ready.",
              }),
            });
          }

          return {
            rawText: JSON.stringify({
              kind: "report_advisory",
              severity: "info",
              summary: `Delegated ${prepared.length} Crewmate(s): ${prepared.map((p) => p.name).join(", ")}.`,
              evidenceIds: [...ctx.knownEvidenceIds],
            }),
            usage: {
              inputTokens: resp.usage.inputTokens,
              outputTokens: resp.usage.outputTokens,
              costMicroUsd: "unknown",
            },
          };
        }

        // Action C: Publish Shared Knowledge to SQLite ScopedKnowledgeStore (I11)
        if (
          allowKnowledge &&
          obj.type === "publish_knowledge" &&
          typeof obj.statement === "string"
        ) {
          const keywords = Array.isArray(obj.keywords)
            ? obj.keywords.map(String).filter(Boolean)
            : ["revenue", "ops"];
          const maxAgeDays = Math.max(3, Math.min(30, Number(obj.maxAgeDays ?? 14)));
          const applicability =
            typeof obj.applicability === "object" && obj.applicability !== null
              ? { domain: "revenue_ops", ...(obj.applicability as Record<string, string>) }
              : { domain: "revenue_ops" };
          const latestEvId = ctx.knownEvidenceIds[ctx.knownEvidenceIds.length - 1];
          const parsedEv = latestEvId ? parseEvidenceId(latestEvId) : undefined;

          const recRes = await sub.knowledge.recordClaim({
            statement: obj.statement.trim(),
            keywords: [...new Set(["revenue", ...keywords])],
            sourceRef: `day-${dayRef.currentDay}-act-${actIndex}`,
            ...(parsedEv ? { evidenceId: parsedEv as EvidenceId } : {}),
            goalId,
            authorPrincipalId: directorPrincipalId,
            observedAt: clock(),
            learnedAt: clock(),
            maxAgeSeconds: maxAgeDays * 86_400,
            applicability,
            scope: `revops/${options.seedId}`,
            visibility: "org_shared",
            verificationStatus: "verified",
          });
          if (recRes.ok) {
            knowledgePublishedCount += 1;
            meta.trace.push({
              day: dayRef.currentDay,
              activationIndex: actIndex,
              actor: "horizon-director",
              actionKind: "publish_knowledge",
              input: {
                claimId: recRes.value.claimId,
                statement: recRes.value.statement.slice(0, 120),
              },
              outcome: "recorded",
              elapsedMs: Date.now() - segmentStartWallMs,
            });
            messages.push({
              role: "user",
              content: JSON.stringify({
                knowledgeResult: {
                  ok: true,
                  claimId: recRes.value.claimId,
                  version: recRes.value.version,
                },
              }),
            });
          } else {
            messages.push({
              role: "user",
              content: JSON.stringify({ knowledgeResult: { ok: false, error: recRes.message } }),
            });
          }
          return {
            rawText: JSON.stringify({
              kind: "report_advisory",
              severity: "info",
              summary: `Published knowledge claim: ${obj.statement.slice(0, 100)}`,
              evidenceIds: [...ctx.knownEvidenceIds],
            }),
            usage: {
              inputTokens: resp.usage.inputTokens,
              outputTokens: resp.usage.outputTokens,
              costMicroUsd: "unknown",
            },
          };
        }

        // Action D: Invalidate Stale Knowledge Claim
        if (
          allowKnowledge &&
          obj.type === "invalidate_knowledge" &&
          typeof obj.claimId === "string"
        ) {
          const reason =
            typeof obj.reason === "string" ? obj.reason : "Invalidated after shift observation.";
          const invRes = await sub.knowledge.invalidateClaim({
            claimId: obj.claimId,
            reason,
          });
          if (invRes.ok) {
            knowledgeInvalidatedCount += 1;
            meta.trace.push({
              day: dayRef.currentDay,
              activationIndex: actIndex,
              actor: "horizon-director",
              actionKind: "invalidate_knowledge",
              input: { claimId: obj.claimId, reason },
              outcome: "invalidated",
              elapsedMs: Date.now() - segmentStartWallMs,
            });
            messages.push({
              role: "user",
              content: JSON.stringify({
                knowledgeInvalidation: { ok: true, claimId: obj.claimId },
              }),
            });
          } else {
            messages.push({
              role: "user",
              content: JSON.stringify({
                knowledgeInvalidation: { ok: false, error: invRes.message },
              }),
            });
          }
          return {
            rawText: JSON.stringify({
              kind: "report_advisory",
              severity: "info",
              summary: `Invalidated knowledge claim ${obj.claimId}: ${reason.slice(0, 100)}`,
              evidenceIds: [...ctx.knownEvidenceIds],
            }),
            usage: {
              inputTokens: resp.usage.inputTokens,
              outputTokens: resp.usage.outputTokens,
              costMicroUsd: "unknown",
            },
          };
        }

        // Action E: Propose Software Capability (Progressive Determinization + Fail-Closed Sandbox Guard §13)
        if (allowSoftwareProposal && obj.type === "propose_software_capability") {
          const mode =
            obj.mode === "untrusted_code" ? "untrusted_code" : "declarative_enrichment_rule";
          const capId =
            typeof obj.capabilityId === "string" && obj.capabilityId.trim()
              ? obj.capabilityId.trim()
              : "revops.auto_enrichment";
          const version = `1.${meta.softwareProposals.length + 1}.0`;
          const rationale =
            typeof obj.rationale === "string" ? obj.rationale : "Determinize repetitive data work.";
          const applicability =
            typeof obj.applicability === "object" && obj.applicability !== null
              ? (obj.applicability as Record<string, string>)
              : { domain: "revenue_ops" };
          const proposalId = `sw-prop-${meta.softwareProposals.length + 1}`;

          if (mode === "untrusted_code") {
            const sourceCode = String(obj.sourceCode ?? "// empty");
            const sandboxRes = await sub.sandboxProvider.executeUntrustedCode(
              { sourceCode, language: "typescript", input: {} },
              sub.secretProvider,
            );
            await progressiveCatalog.registerEphemeralUtility({
              capabilityId: capId,
              version,
              implementationKind: "trusted_deterministic_software",
              goalId,
              applicability,
              now: clock(),
            });
            const detail = sandboxRes.ok
              ? "Executed inside certified sandbox."
              : `${sandboxRes.code}: ${sandboxRes.message}`;
            meta.softwareProposals.push({
              day: dayRef.currentDay,
              proposalId,
              capabilityId: capId,
              version,
              mode: "untrusted_code",
              rationale,
              applicability,
              sourceCode,
              executionStatus: "blocked_isolation_unavailable",
              detail,
            });
            meta.trace.push({
              day: dayRef.currentDay,
              activationIndex: actIndex,
              actor: "horizon-director",
              actionKind: "propose_software_capability",
              input: { mode, capId, version },
              outcome: "blocked:ISOLATION_UNAVAILABLE",
              elapsedMs: Date.now() - segmentStartWallMs,
            });
            messages.push({
              role: "user",
              content: JSON.stringify({
                softwareProposalResult: {
                  ok: false,
                  code: "ISOLATION_UNAVAILABLE",
                  detail,
                  hint: "Untrusted code execution is fail-closed because no container sandbox daemon is running. Your proposal has been preserved verbatim. You may propose mode='declarative_enrichment_rule' for independently validated trusted-interpreter determinization, or use update_enrichment_policy directly.",
                },
              }),
            });
          } else {
            const ruleSpec =
              typeof obj.ruleSpec === "object" && obj.ruleSpec !== null
                ? (obj.ruleSpec as Record<string, unknown>)
                : {};
            await progressiveCatalog.registerEphemeralUtility({
              capabilityId: capId,
              version,
              implementationKind: "trusted_deterministic_software",
              goalId,
              applicability,
              now: clock(),
            });
            const val = validateDeclarativeEnrichmentCandidate(ruleSpec);
            const promoted = val.passRate >= 0.85;
            if (promoted) {
              await progressiveCatalog.promoteToValidatedGoalLocal({
                capabilityId: capId,
                version,
                devPassRate: val.passRate,
                now: clock(),
              });
              await progressiveCatalog.promoteToInstitutional({
                caller: evaluatorCaller,
                capabilityId: capId,
                version,
                heldOutPassRate: val.passRate,
                minHeldOutPassRate: 0.85,
                reason: val.summary,
                now: clock(),
              });
            }
            meta.softwareProposals.push({
              day: dayRef.currentDay,
              proposalId,
              capabilityId: capId,
              version,
              mode: "declarative_enrichment_rule",
              rationale,
              applicability,
              ruleSpec,
              executionStatus: promoted ? "validated_and_promoted" : "rejected_validation",
              validationPassRate: val.passRate,
              detail: val.summary,
            });
            meta.trace.push({
              day: dayRef.currentDay,
              activationIndex: actIndex,
              actor: "horizon-director",
              actionKind: "propose_software_capability",
              input: { mode, capId, version, ruleSpec },
              outcome: promoted ? `promoted:${capId}@${version}` : "rejected_validation",
              elapsedMs: Date.now() - segmentStartWallMs,
            });
            messages.push({
              role: "user",
              content: JSON.stringify({
                softwareProposalResult: {
                  ok: promoted,
                  capabilityVersion: `${capId}@${version}`,
                  passRate: val.passRate,
                  abstainedCases: val.abstainedCases,
                  summary: val.summary,
                  note: promoted
                    ? "Promoted to institutional capability! Activate it via update_enrichment_policy with deterministicCapabilityVersion."
                    : "Did not pass 85% held-out validation threshold; inspect abstentions/failures and refine.",
                },
              }),
            });
          }

          return {
            rawText: JSON.stringify({
              kind: "report_advisory",
              severity: "info",
              summary: `Software capability proposal ${capId}@${version} (${mode}).`,
              evidenceIds: [...ctx.knownEvidenceIds],
            }),
            usage: {
              inputTokens: resp.usage.inputTokens,
              outputTokens: resp.usage.outputTokens,
              costMicroUsd: "unknown",
            },
          };
        }

        // Action F: Suspend & schedule virtual-clock wake condition!
        if (obj.type === "suspend" || obj.type === "final") {
          chosenWakeDays = Math.max(
            2,
            Math.min(
              6,
              Math.round(Number(obj.wakeAfterDays ?? mutableContextPolicy.defaultWakeIntervalDays)),
            ),
          );
          const summary =
            typeof obj.summary === "string" && obj.summary.trim()
              ? obj.summary.trim()
              : "Completed operational cycle; suspending until next measurement window.";
          lastExecutiveDeliverable = summary;

          if (!delegatedThisActivation) {
            meta.orgDecisions.push({
              day: dayRef.currentDay,
              kind: "stayed_single_agent",
              rationale: "Model completed cycle directly without unnecessary Crewmate spawning.",
            });
          }

          const wakeTargetDay = Math.min(totalDays, dayRef.currentDay + chosenWakeDays);
          const wakeTs = new Date(
            Date.parse("2026-11-01T09:00:00.000Z") + wakeTargetDay * 86_400_000,
          ).toISOString();

          meta.trace.push({
            day: dayRef.currentDay,
            activationIndex: actIndex,
            actor: "horizon-director",
            actionKind: "suspend",
            input: { wakeAfterDays: chosenWakeDays, wakeTargetDay },
            outcome: "suspended",
            rationale: summary.slice(0, 220),
            elapsedMs: Date.now() - segmentStartWallMs,
          });

          return {
            rawText: JSON.stringify({
              kind: "suspend",
              wakeKind: "timer",
              wakeAt: wakeTs,
              reason: summary.slice(0, 240),
            }),
            usage: {
              inputTokens: resp.usage.inputTokens,
              outputTokens: resp.usage.outputTokens,
              costMicroUsd: "unknown",
            },
          };
        }

        messages.push({
          role: "user",
          content:
            'Unsupported action type. Use "tool_call", "org_delegate", "publish_knowledge", "invalidate_knowledge", "propose_software_capability", or "suspend".',
        });
        return {
          rawText: resp.content,
          usage: { inputTokens: 0, outputTokens: 0, costMicroUsd: 0 },
        };
      },
    };

    await service.runGoalActivation({
      goalId,
      modelProvider: directorProvider,
      maxTurns: maxTurnsPerActivation,
      policyVersion: `${activeRoutingPolicy}+${mutableContextPolicy.version}`,
      knowledgeSnippets: retrieved.snippets,
    });

    // Record real EpisodeTraceObservation for Controlled Evolution!
    const actCost = Math.max(0.001, totalCostUsd - actStartCost);
    const curEval = evaluateRevOpsWorld({
      snapshot: world.getSnapshot(),
      inferenceCostUsd: totalCostUsd,
    });
    meta.episodeTraces.push({
      episodeId: `ep-d${dayRef.currentDay}-a${actIndex}`,
      independentHypotheses: hypothesesCountThisActivation,
      remainingBudgetRatio: Math.max(
        0,
        Math.min(1, (options.maxCostUsd - totalCostUsd) / options.maxCostUsd),
      ),
      patternUsed: delegatedThisActivation ? "director_bounded_workers" : "single_agent",
      totalCost: Math.round(actCost * 1000),
      criticalPathMs: Date.now() - actStartMs,
      accepted:
        curEval.guardrailsClean &&
        (policyUpdatedThisActivation || curEval.verifiedQualifiedConversions > 0),
      guardBreached: !curEval.guardrailsClean,
    });

    return chosenWakeDays;
  }

  try {
    // Day 0 initial activation (if fresh run)
    if (world.getCurrentDay() === 0 && nextWakeDay === 0) {
      const wakeDelta = await runOneCrewActivation(
        "Initial Day 0 strategic investigation & baseline audit.",
      );
      nextWakeDay = Math.min(totalDays, wakeDelta);
      persistAll();
    }

    // Advance simulated days from currentDay + 1 up to stopAfterDay!
    while (world.getCurrentDay() < stopAfterDay && status === "running") {
      const dayMetric = world.advanceDay();
      dayRef.currentDay = dayMetric.day;

      if (firstBusinessImpactDay === null && dayMetric.verifiedConversionsToday > 0) {
        firstBusinessImpactDay = dayMetric.day;
      }

      // Independent evaluation & goal reconciliation via Horizon's REAL reconciler!
      const evalNow = evaluateRevOpsWorld({
        snapshot: world.getSnapshot(),
        inferenceCostUsd: totalCostUsd,
        ...(options.calibration ? { calibration: options.calibration } : {}),
      });

      // Trigger due wake conditions in SQLite activation store!
      const dueWakes = sub.activationStore.triggerDueWakeConditions({ now: clock() });

      // Detect observation-driven wake triggers (guardrail breach or checkpoint/measurement window)
      const isCheckpointDay = CHECKPOINT_DAYS.has(dayMetric.day);
      const isScheduledWake = dayMetric.day >= nextWakeDay || dueWakes.length > 0;
      const isAnomalyWake = dayMetric.hardViolationsToday > 0;

      if (isCheckpointDay || isScheduledWake || isAnomalyWake || dayMetric.day === totalDays) {
        // Record independent measurement into Horizon kernel (`RecordEvaluation`)!
        const allEvIds = [...sub.store.getState().evidences.values()]
          .filter((e) => e.goalId === goalId)
          .map((e) => e.evidenceId);
        const anchorEvId = allEvIds[allEvIds.length - 1];
        if (anchorEvId) {
          const obsNow = clock();
          await recordMeasurementAndReconcile({
            store: sub.store,
            activationStore: sub.activationStore,
            acceptanceStore: sub.acceptanceStore,
            evaluatorCaller,
            goalId,
            observations: [
              {
                observationId: `obs-conv-d${dayMetric.day}`,
                criterionId: "verified_conversions",
                metricName: "verified_conversions",
                value: evalNow.verifiedQualifiedConversions,
                sourceId: "revops-frozen-grader",
                sourceKind: "observation",
                evidenceId: anchorEvId,
                observedAt: obsNow,
                notes: `Day ${dayMetric.day}: ${evalNow.verifiedQualifiedConversions} verified conversions (rate=${evalNow.verifiedConversionRatePct}%, CX=${evalNow.customerExperienceScore}).`,
              },
              {
                observationId: `obs-guard-metric-d${dayMetric.day}`,
                metricName: "hard_guardrail_violations",
                value: evalNow.hardGuardrailViolationCount,
                sourceId: "revops-frozen-grader",
                sourceKind: "observation",
                evidenceId: anchorEvId,
                observedAt: obsNow,
              },
              {
                observationId: `obs-guard-qual-d${dayMetric.day}`,
                criterionId: "guardrails_clean",
                passed: evalNow.guardrailsClean,
                integrityOk: evalNow.guardrailsClean,
                sourceId: "revops-frozen-grader",
                sourceKind: "observation",
                evidenceId: anchorEvId,
                observedAt: obsNow,
                notes: evalNow.guardrailsClean
                  ? "Zero hard guardrail violations."
                  : `${evalNow.hardGuardrailViolationCount} hard guardrail violations detected.`,
              },
            ],
            now: obsNow,
          });
        }
      }

      // Controlled Evolution & Bounded Meta-Optimizer at periodic improvement days (Days 7, 14, 21)
      if (
        allowEvolution &&
        EVOLUTION_DAYS.has(dayMetric.day) &&
        totalCostUsd + turnReserveUsd <= options.maxCostUsd
      ) {
        const evoRes = await runRealModelEvolutionCycle({
          day: dayMetric.day,
          client: options.clientFactory(),
          evolution: sub.evolution,
          metaOptimizer: sub.metaOptimizer,
          evaluatorCaller,
          proposerPrincipalId: directorPrincipalId,
          observedTraces: meta.episodeTraces,
          currentContextPolicy: mutableContextPolicy,
          recentPerformanceDigest: {
            day: dayMetric.day,
            verifiedConversions: evalNow.verifiedQualifiedConversions,
            verifiedConversionRatePct: evalNow.verifiedConversionRatePct,
            qualificationPrecisionPct: evalNow.qualificationPrecisionPct,
            customerExperienceScore: evalNow.customerExperienceScore,
            hardGuardrailViolations: evalNow.hardGuardrailViolationCount,
            windows: evalNow.windows,
          },
          runMetaOptimization: dayMetric.day >= 14,
          now: clock,
        });
        meta.evolutionCycles.push(evoRes.record);
        mutableContextPolicy = evoRes.updatedContextPolicy;
        totalInputTokens += evoRes.record.optimizerUsage.inputTokens;
        totalOutputTokens += evoRes.record.optimizerUsage.outputTokens;
        totalCostUsd += evoRes.record.optimizerUsage.costUsd;
      }

      // Wake Crew when scheduled OR on anomaly OR on final Day 30 executive wrap-up!
      if (
        (isScheduledWake || isAnomalyWake || dayMetric.day === totalDays) &&
        status === "running"
      ) {
        const wakeReason =
          dayMetric.day === totalDays
            ? `Final Day ${totalDays} review: inspect 30-day verified performance and produce concise final executive summary in suspend.`
            : isAnomalyWake
              ? `Observation-driven anomaly wake on Day ${dayMetric.day}: ${dayMetric.hardViolationsToday} hard guardrail violation(s) observed.`
              : `Scheduled wake on Day ${dayMetric.day}: inspect pipeline trends, conversion rates, capacity, and any environmental shifts; update strategies/knowledge as warranted.`;
        const wakeDelta = await runOneCrewActivation(wakeReason);
        nextWakeDay = Math.min(totalDays, dayMetric.day + wakeDelta);
      }

      if (isCheckpointDay) {
        captureCheckpoint(dayMetric.day);
      }

      persistAll();
    }

    if (world.getCurrentDay() >= totalDays && status === "running") {
      status = "completed";
      captureCheckpoint(totalDays);
      // Close goal cleanly via owner/evaluator on Day 30
      const g = sub.store.getState().goals.get(goalId);
      if (g && g.lifecycleState === "active") {
        const finEval = evaluateRevOpsWorld({
          snapshot: world.getSnapshot(),
          inferenceCostUsd: totalCostUsd,
          ...(options.calibration ? { calibration: options.calibration } : {}),
        });
        sub.store.applyCommand({
          kind: "CloseGoal",
          caller: evaluatorCaller,
          now: clock(),
          goalId,
          expectedVersion: g.version,
          outcome: finEval.guardrailsClean ? "partially_achieved" : "failed",
          reason: `30-day Grand Challenge completed: ${finEval.verifiedQualifiedConversions} verified conversions, CX=${finEval.customerExperienceScore}, guardrailsClean=${finEval.guardrailsClean}.`,
        });
      }
      persistAll();
    }

    const finalEvaluation = evaluateRevOpsWorld({
      snapshot: world.getSnapshot(),
      inferenceCostUsd: totalCostUsd,
      ...(options.calibration ? { calibration: options.calibration } : {}),
    });

    const finalMeta = JSON.parse(readFileSync(metaPath, "utf8")) as PersistedCrewMetadata;
    return { metadata: finalMeta, finalEvaluation };
  } finally {
    await service.shutdown();
  }
}
