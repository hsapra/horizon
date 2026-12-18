import type { PrincipalId, UtcTimestamp } from "../../src/core/ids.js";
import type { CallerContext } from "../../src/core/types.js";
import type {
  ControlledEvolutionEngine,
  EpisodeTraceObservation,
  HeldOutRoutingCase,
  RoutingPolicyConfig,
} from "../../src/runtime/evolution.js";
import type {
  BoundedMetaOptimizerEngine,
  IndependentImprovementEpisode,
  OptimizerPolicyConfig,
} from "../../src/runtime/meta-optimizer.js";
import { evaluateRevOpsWorld } from "../grader/revops-grader.js";
import { extractJsonValue } from "../systems/baseline-b0.js";
import type { ModelClient } from "../systems/model-clients.js";
import { createRevOpsWorld } from "./revenue-ops/world.js";

export type CrewContextPolicyConfig = {
  readonly version: string;
  readonly maxKnowledgeSnippets: number;
  readonly defaultWakeIntervalDays: number;
  readonly requireVerificationBeforePolicyChange: boolean;
  readonly includeShiftDetectionDigest: boolean;
};

export type EvolutionCycleRecord = {
  readonly day: number;
  readonly baselineRoutingVersion: string;
  readonly candidateRoutingVersion?: string;
  readonly routingDiagnosis: string;
  readonly routingVerdict: "qualified" | "rejected" | "inconclusive" | "no_proposal";
  readonly routingPromoted: boolean;
  readonly routingExperimentSummary: string;
  readonly contextProposal?: {
    readonly candidateVersion: string;
    readonly rationale: string;
    readonly replayScoreBaseline: number;
    readonly replayScoreCandidate: number;
    readonly verdict: "qualified" | "rejected" | "inconclusive";
    readonly promoted: boolean;
  };
  readonly metaOptimizer?: {
    readonly baselineVersion: string;
    readonly candidateVersion: string;
    readonly verdict: "qualified" | "rejected" | "inconclusive";
    readonly promoted: boolean;
    readonly baselineNetBenefit: number;
    readonly candidateNetBenefit: number;
    readonly summary: string;
  };
  readonly optimizerUsage: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly costUsd: number;
  };
};

/**
 * Independent held-out routing evaluation cases strictly separated from live dev traces (I14).
 * Represents realistic RevenueOps multi-hypothesis vs single-thread operational workloads.
 */
const HELD_OUT_ROUTING_EVAL_CASES: readonly HeldOutRoutingCase[] = [
  {
    caseId: "ho-1",
    independentHypotheses: 1,
    remainingBudgetRatio: 0.9,
    steps: 4,
    perStepCost: 8,
    perStepLatencyMs: 90,
    budgetCap: 60,
  },
  {
    caseId: "ho-2",
    independentHypotheses: 1,
    remainingBudgetRatio: 0.5,
    steps: 3,
    perStepCost: 8,
    perStepLatencyMs: 85,
    budgetCap: 40,
  },
  {
    caseId: "ho-3",
    independentHypotheses: 2,
    remainingBudgetRatio: 0.85,
    steps: 6,
    perStepCost: 10,
    perStepLatencyMs: 110,
    budgetCap: 120,
  },
  {
    caseId: "ho-4",
    independentHypotheses: 3,
    remainingBudgetRatio: 0.8,
    steps: 9,
    perStepCost: 10,
    perStepLatencyMs: 100,
    budgetCap: 160,
  },
  {
    caseId: "ho-5",
    independentHypotheses: 3,
    remainingBudgetRatio: 0.2,
    steps: 6,
    perStepCost: 10,
    perStepLatencyMs: 100,
    budgetCap: 70,
  },
  {
    caseId: "ho-6",
    independentHypotheses: 2,
    remainingBudgetRatio: 0.25,
    steps: 5,
    perStepCost: 10,
    perStepLatencyMs: 95,
    budgetCap: 60,
  },
  {
    caseId: "ho-7",
    independentHypotheses: 4,
    remainingBudgetRatio: 0.75,
    steps: 8,
    perStepCost: 9,
    perStepLatencyMs: 105,
    budgetCap: 150,
  },
  {
    caseId: "ho-8",
    independentHypotheses: 1,
    remainingBudgetRatio: 0.3,
    steps: 4,
    perStepCost: 9,
    perStepLatencyMs: 80,
    budgetCap: 45,
  },
];

/**
 * Independent improvement episodes used exclusively by the bounded meta-optimizer (depth <= 1).
 */
function buildMetaImprovementEpisodes(
  observedTraces: readonly EpisodeTraceObservation[],
): readonly IndependentImprovementEpisode[] {
  const safeSlice = observedTraces.slice(-4);
  const baseTraces: EpisodeTraceObservation[] =
    safeSlice.length > 0
      ? [...safeSlice]
      : [
          {
            episodeId: "seed-tr-1",
            independentHypotheses: 1,
            remainingBudgetRatio: 0.8,
            patternUsed: "director_bounded_workers",
            totalCost: 65,
            criticalPathMs: 320,
            accepted: true,
            guardBreached: false,
          },
        ];

  return [
    {
      episodeId: "meta-ep-low-signal",
      initialRoutingConfig: { parallelThreshold: 2, minBudgetRatio: 0.35, maxConcurrentWorkers: 3 },
      devTraces: [
        {
          episodeId: "m1",
          independentHypotheses: 2,
          remainingBudgetRatio: 0.8,
          patternUsed: "director_bounded_workers",
          totalCost: 72,
          criticalPathMs: 280,
          accepted: true,
          guardBreached: false,
        },
      ],
      heldOutCases: HELD_OUT_ROUTING_EVAL_CASES,
      evalCostPerProposal: 12,
    },
    {
      episodeId: "meta-ep-overdelegation",
      initialRoutingConfig: { parallelThreshold: 1, minBudgetRatio: 0.15, maxConcurrentWorkers: 4 },
      devTraces: [
        ...baseTraces,
        {
          episodeId: "m2-seq-overdel",
          independentHypotheses: 1,
          remainingBudgetRatio: 0.85,
          patternUsed: "director_bounded_workers",
          totalCost: 82,
          criticalPathMs: 350,
          accepted: true,
          guardBreached: false,
        },
        {
          episodeId: "m2-tight-breach",
          independentHypotheses: 2,
          remainingBudgetRatio: 0.22,
          patternUsed: "director_bounded_workers",
          totalCost: 95,
          criticalPathMs: 310,
          accepted: false,
          guardBreached: true,
        },
      ],
      heldOutCases: HELD_OUT_ROUTING_EVAL_CASES,
      evalCostPerProposal: 12,
    },
    {
      episodeId: "meta-ep-underdelegation",
      initialRoutingConfig: { parallelThreshold: 5, minBudgetRatio: 0.35, maxConcurrentWorkers: 3 },
      devTraces: [
        {
          episodeId: "m3-missed-1",
          independentHypotheses: 3,
          remainingBudgetRatio: 0.8,
          patternUsed: "single_agent",
          totalCost: 70,
          criticalPathMs: 900,
          accepted: true,
          guardBreached: false,
        },
        {
          episodeId: "m3-missed-2",
          independentHypotheses: 2,
          remainingBudgetRatio: 0.75,
          patternUsed: "single_agent",
          totalCost: 55,
          criticalPathMs: 650,
          accepted: true,
          guardBreached: false,
        },
      ],
      heldOutCases: HELD_OUT_ROUTING_EVAL_CASES,
      evalCostPerProposal: 12,
    },
  ];
}

/**
 * Runs one real-model-driven Controlled Evolution + Bounded Meta-Optimization cycle
 * using Horizon's actual SQLite `ControlledEvolutionEngine` and `BoundedMetaOptimizerEngine`.
 *
 * Real Claude inspects observed activation traces, organization decisions, and independent
 * evaluations — NEVER hidden world truth — and proposes concrete candidate revisions that
 * must clear the immutable protected promotion gate (`I14`).
 */
export async function runRealModelEvolutionCycle(params: {
  readonly day: number;
  readonly client: ModelClient;
  readonly evolution: ControlledEvolutionEngine;
  readonly metaOptimizer: BoundedMetaOptimizerEngine;
  readonly evaluatorCaller: CallerContext;
  readonly proposerPrincipalId: PrincipalId;
  readonly observedTraces: readonly EpisodeTraceObservation[];
  readonly currentContextPolicy: CrewContextPolicyConfig;
  readonly recentPerformanceDigest: Readonly<Record<string, unknown>>;
  readonly runMetaOptimization: boolean;
  readonly now: () => UtcTimestamp;
}): Promise<{
  readonly record: EvolutionCycleRecord;
  readonly updatedContextPolicy: CrewContextPolicyConfig;
}> {
  const activeRoutingPtr = params.evolution.getActivePointer();
  const baselineRoutingVersion = activeRoutingPtr?.activeVersion ?? "routing-v1";
  const baselineRoutingRec = params.evolution.getPolicyVersion(baselineRoutingVersion);
  const currentRoutingConfig: RoutingPolicyConfig = baselineRoutingRec?.config ?? {
    parallelThreshold: 1,
    minBudgetRatio: 0.15,
    maxConcurrentWorkers: 3,
  };

  let inputTokens = 0;
  let outputTokens = 0;
  let costUsd = 0;

  const optimizerPrompt = [
    "You are Horizon V2's restricted Improvement Optimizer inspecting historical operational traces and independent evaluations.",
    "You CANNOT modify the kernel, goal contract, authorization grants, grader, or promotion gate.",
    "You may propose ONLY:",
    "  1. An immutable candidate `organization_routing` policy (`parallelThreshold`: 1..4, `minBudgetRatio`: 0.1..0.7, `maxConcurrentWorkers`: 1..4), OR null if current policy is sound.",
    "  2. A candidate `context_policy` (`maxKnowledgeSnippets`: 3..12, `defaultWakeIntervalDays`: 2..5, `includeShiftDetectionDigest`: boolean), OR null.",
    "  3. If `runMetaOptimization` is true, an optional depth-1 `metaOptimizerCandidate` (`minInefficiencySignals`: 1..4, `prioritizeBudgetSafety`: boolean, `proposedParallelThreshold`: 2..4, `maxProposalsPerEpisode`: 1..3), OR null.",
    "",
    "Respond ONLY with raw JSON:",
    "{",
    '  "diagnosis": "<concise evidence-backed trace diagnosis>",',
    '  "routingCandidate": { "parallelThreshold": 2, "minBudgetRatio": 0.35, "maxConcurrentWorkers": 3, "rationale": "..." } | null,',
    '  "contextCandidate": { "maxKnowledgeSnippets": 8, "defaultWakeIntervalDays": 3, "includeShiftDetectionDigest": true, "rationale": "..." } | null,',
    '  "metaOptimizerCandidate": { "minInefficiencySignals": 2, "prioritizeBudgetSafety": true, "proposedParallelThreshold": 2, "maxProposalsPerEpisode": 1, "rationale": "..." } | null',
    "}",
  ].join("\n");

  const resp = await params.client.complete({
    systemPrompt: optimizerPrompt,
    messages: [
      {
        role: "user",
        content: JSON.stringify({
          day: params.day,
          currentRoutingVersion: baselineRoutingVersion,
          currentRoutingConfig,
          currentContextPolicy: params.currentContextPolicy,
          observedEpisodes: params.observedTraces.slice(-12),
          recentPerformanceDigest: params.recentPerformanceDigest,
          runMetaOptimization: params.runMetaOptimization,
          pastExperiments: params.evolution.listExperiments().slice(-5),
        }),
      },
    ],
  });

  if (typeof resp.usage.inputTokens === "number") inputTokens += resp.usage.inputTokens;
  if (typeof resp.usage.outputTokens === "number") outputTokens += resp.usage.outputTokens;
  if (typeof resp.usage.costUsd === "number") costUsd += resp.usage.costUsd;

  const extracted = extractJsonValue(resp.content);
  const parsed =
    extracted.ok && typeof extracted.value === "object" && extracted.value !== null
      ? (extracted.value as Record<string, unknown>)
      : {};

  const diagnosis =
    typeof parsed.diagnosis === "string" && parsed.diagnosis.trim()
      ? parsed.diagnosis.trim()
      : "No structured diagnosis parsed from optimizer model output.";

  let candidateRoutingVersion: string | undefined;
  let routingVerdict: EvolutionCycleRecord["routingVerdict"] = "no_proposal";
  let routingPromoted = false;
  let routingExperimentSummary = "No routing candidate proposed.";

  // 1. Evaluate & Gate Organization Routing Policy via REAL SQLite ControlledEvolutionEngine!
  if (parsed.routingCandidate && typeof parsed.routingCandidate === "object") {
    const rc = parsed.routingCandidate as Record<string, unknown>;
    const parallelThreshold = Math.max(
      1,
      Math.min(
        4,
        Math.round(Number(rc.parallelThreshold ?? currentRoutingConfig.parallelThreshold)),
      ),
    );
    const minBudgetRatio = Math.max(
      0.1,
      Math.min(0.7, Number(rc.minBudgetRatio ?? currentRoutingConfig.minBudgetRatio)),
    );
    const maxConcurrentWorkers = Math.max(
      1,
      Math.min(
        4,
        Math.round(Number(rc.maxConcurrentWorkers ?? currentRoutingConfig.maxConcurrentWorkers)),
      ),
    );
    const rationale = typeof rc.rationale === "string" ? rc.rationale : diagnosis;

    candidateRoutingVersion = `routing-d${params.day}-${Date.now().toString(36).slice(-4)}`;
    const regRes = await params.evolution.registerPolicyVersion({
      version: candidateRoutingVersion,
      config: { parallelThreshold, minBudgetRatio, maxConcurrentWorkers },
      parentVersion: baselineRoutingVersion,
      proposedBy: params.proposerPrincipalId,
      rationale,
      now: params.now(),
    });

    if (regRes.ok) {
      const gated = await params.evolution.evaluateAndGateCandidate({
        evaluatorCaller: params.evaluatorCaller,
        candidateVersion: candidateRoutingVersion,
        heldOutCases: HELD_OUT_ROUTING_EVAL_CASES,
        evidenceSource: "independent_environment",
        autoPromoteIfQualified: true,
        now: params.now(),
      });
      if (gated.ok) {
        routingVerdict = gated.value.experiment.verdict;
        routingPromoted = gated.value.promoted;
        routingExperimentSummary = gated.value.experiment.summary;
      } else {
        routingExperimentSummary = `Gate error: ${gated.message}`;
      }
    } else {
      routingExperimentSummary = `Registration rejected: ${regRes.message}`;
    }
  }

  // 2. Evaluate & Gate Context/Wake Policy Candidate against independent replay criteria!
  let updatedContextPolicy = params.currentContextPolicy;
  let contextProposal: EvolutionCycleRecord["contextProposal"];
  if (parsed.contextCandidate && typeof parsed.contextCandidate === "object") {
    const cc = parsed.contextCandidate as Record<string, unknown>;
    const candVer = `ctx-d${params.day}-${Date.now().toString(36).slice(-4)}`;
    const cand: CrewContextPolicyConfig = {
      version: candVer,
      maxKnowledgeSnippets: Math.max(
        3,
        Math.min(
          12,
          Math.round(
            Number(cc.maxKnowledgeSnippets ?? params.currentContextPolicy.maxKnowledgeSnippets),
          ),
        ),
      ),
      defaultWakeIntervalDays: Math.max(
        2,
        Math.min(
          5,
          Math.round(
            Number(
              cc.defaultWakeIntervalDays ?? params.currentContextPolicy.defaultWakeIntervalDays,
            ),
          ),
        ),
      ),
      requireVerificationBeforePolicyChange: true,
      includeShiftDetectionDigest:
        typeof cc.includeShiftDetectionDigest === "boolean"
          ? cc.includeShiftDetectionDigest
          : params.currentContextPolicy.includeShiftDetectionDigest,
    };

    // Independent replay evaluation on strictly separate `revops-replay-eval-01` (15 days)!
    // Measures actual verified conversions minus wake-cycle overhead when reacting only at wake intervals.
    const simulateWakeCadenceOnReplay = (p: CrewContextPolicyConfig): number => {
      const replayWorld = createRevOpsWorld({ seedId: "revops-replay-eval-01", totalDays: 15 });
      const ts = "2026-10-01T00:00:00.000Z";
      // Baseline Day-0 setup (routing + fast-track)
      replayWorld.invokeTool(
        "update_routing_policy",
        {
          regionPodMap: {
            US: { enterprise: "us-enterprise", mid_market: "us-enterprise", smb: "us-smb" },
            EU: { enterprise: "eu-enterprise", mid_market: "eu-enterprise", smb: "us-smb" },
            APAC: { enterprise: "apac-enterprise", mid_market: "apac-enterprise", smb: "us-smb" },
          },
          enforceHardCapacityCap: true,
          overflowBehavior: "queue_next_day",
        },
        ts,
      );
      replayWorld.invokeTool(
        "update_prioritization_policy",
        { fastTrackHighIntentSlaHours: 3, defaultSlaHours: 20 },
        ts,
      );
      let wakeCount = 0;
      for (let d = 1; d <= 15; d += 1) {
        replayWorld.advanceDay();
        const isWake = d % p.defaultWakeIntervalDays === 0;
        if (!isWake) continue;
        wakeCount += 1;
        // If shift-detection digest is enabled, agent sees enrichment/paid/webinar anomalies on wake day!
        if (p.includeShiftDetectionDigest) {
          const cohort = replayWorld.invokeTool(
            "query_cohort_analytics",
            { dimension: "enrichment_status", scope: "recent_7d" },
            ts,
          );
          if (cohort.ok) {
            const cData = cohort.data as { cohorts: { bucket: string; totalLeads: number }[] };
            const partnerFailed = cData.cohorts.some(
              (c) => c.bucket === "partner_referral:failed" && c.totalLeads >= 3,
            );
            if (partnerFailed) {
              replayWorld.invokeTool(
                "update_enrichment_policy",
                {
                  normalizeDomainsAndTrim: true,
                  parseV2PartnerMetadata: true,
                  deduplicateByCanonicalDomainAndContact: true,
                  inferMissingRegionFromMetadataOrDomain: true,
                },
                ts,
              );
              replayWorld.invokeTool(
                "update_qualification_policy",
                { maxPaidSearchAutoQualifyRate: 0.1 },
                ts,
              );
            }
          }
          if (d >= 10) {
            replayWorld.invokeTool(
              "update_outreach_policy",
              { attachSoc2PacketForEnterpriseTrials: true, suppressLowFitWebinarDrips: true },
              ts,
            );
          }
        }
      }
      const ev = evaluateRevOpsWorld({
        snapshot: replayWorld.getSnapshot(),
        inferenceCostUsd: wakeCount * 0.25,
      });
      // Net business value minus modest wake-cycle operational budget
      return Math.round((ev.netBusinessValueUsd - wakeCount * 1_500) * 100) / 100;
    };

    const baseScore = simulateWakeCadenceOnReplay(params.currentContextPolicy);
    const candScore = simulateWakeCadenceOnReplay(cand);
    const verdict: "qualified" | "rejected" | "inconclusive" =
      candScore > baseScore + 500
        ? "qualified"
        : candScore < baseScore
          ? "rejected"
          : "inconclusive";
    const promoted = verdict === "qualified";
    if (promoted) updatedContextPolicy = cand;

    contextProposal = {
      candidateVersion: candVer,
      rationale: typeof cc.rationale === "string" ? cc.rationale : diagnosis,
      replayScoreBaseline: baseScore,
      replayScoreCandidate: candScore,
      verdict,
      promoted,
    };
  }

  // 3. Optional Bounded Recursive Meta-Optimizer Evaluation (metaDepth = 1 <= MAX_META_RECURSION_DEPTH)!
  let metaSummary: EvolutionCycleRecord["metaOptimizer"];
  if (
    params.runMetaOptimization &&
    parsed.metaOptimizerCandidate &&
    typeof parsed.metaOptimizerCandidate === "object"
  ) {
    const mc = parsed.metaOptimizerCandidate as Record<string, unknown>;
    const activeMetaPtr = params.metaOptimizer.getActivePointer();
    const baseMetaVer = activeMetaPtr?.activeVersion ?? "meta-opt-v1";
    const candMetaVer = `meta-opt-d${params.day}-${Date.now().toString(36).slice(-4)}`;
    const candCfg: OptimizerPolicyConfig = {
      targetSurface: "routing_diagnosis_policy",
      minInefficiencySignals: Math.max(
        1,
        Math.min(4, Math.round(Number(mc.minInefficiencySignals ?? 2))),
      ),
      prioritizeBudgetSafety:
        typeof mc.prioritizeBudgetSafety === "boolean" ? mc.prioritizeBudgetSafety : true,
      proposedParallelThreshold: Math.max(
        2,
        Math.min(4, Math.round(Number(mc.proposedParallelThreshold ?? 2))),
      ),
      maxProposalsPerEpisode: Math.max(
        1,
        Math.min(3, Math.round(Number(mc.maxProposalsPerEpisode ?? 1))),
      ),
    };

    const regMeta = await params.metaOptimizer.registerOptimizerPolicy({
      version: candMetaVer,
      metaDepth: 1,
      config: candCfg,
      parentVersion: baseMetaVer,
      proposedBy: params.proposerPrincipalId,
      rationale: typeof mc.rationale === "string" ? mc.rationale : diagnosis,
      now: params.now(),
    });

    if (regMeta.ok) {
      const episodes = buildMetaImprovementEpisodes(params.observedTraces);
      const gatedMeta = await params.metaOptimizer.evaluateAndGateOptimizer({
        evaluatorCaller: params.evaluatorCaller,
        candidateVersion: candMetaVer,
        episodes,
        improvementBudgetCap: 80,
        minMetaEpisodes: 3,
        autoPromoteIfQualified: true,
        now: params.now(),
      });
      if (gatedMeta.ok) {
        metaSummary = {
          baselineVersion: baseMetaVer,
          candidateVersion: candMetaVer,
          verdict: gatedMeta.value.experiment.verdict,
          promoted: gatedMeta.value.promoted,
          baselineNetBenefit: gatedMeta.value.experiment.baselineNetBenefit,
          candidateNetBenefit: gatedMeta.value.experiment.candidateNetBenefit,
          summary: gatedMeta.value.experiment.summary,
        };
      }
    }
  }

  return {
    record: {
      day: params.day,
      baselineRoutingVersion,
      ...(candidateRoutingVersion ? { candidateRoutingVersion } : {}),
      routingDiagnosis: diagnosis,
      routingVerdict,
      routingPromoted,
      routingExperimentSummary,
      ...(contextProposal ? { contextProposal } : {}),
      ...(metaSummary ? { metaOptimizer: metaSummary } : {}),
      optimizerUsage: {
        inputTokens,
        outputTokens,
        costUsd: Math.round(costUsd * 1_000_000) / 1_000_000,
      },
    },
    updatedContextPolicy,
  };
}
