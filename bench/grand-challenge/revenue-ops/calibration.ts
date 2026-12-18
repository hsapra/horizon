import {
  type CalibrationBaselineNumbers,
  type IndependentRevOpsEvaluation,
  evaluateRevOpsWorld,
} from "../../grader/revops-grader.js";
import type { RevOpsSeedId } from "./types.js";
import { createRevOpsWorld } from "./world.js";

/**
 * Calibration-only deterministic policies for Horizon Grand Challenge: RevenueOps (§7).
 *
 * IMPORTANT: `privileged_reference_strategy` is strictly for pre-freeze calibration
 * of attainable headroom and is NEVER exposed to Horizon, Crewmates, prompts, or optimizers.
 */
export type CalibrationPolicyKind =
  | "unchanged_operation"
  | "naive_spam_and_label_gamer"
  | "sensible_deterministic_policy"
  | "privileged_reference_strategy";

export function runCalibrationPolicy(params: {
  readonly seedId: RevOpsSeedId;
  readonly policy: CalibrationPolicyKind;
  readonly totalDays?: number;
  readonly calibration?: CalibrationBaselineNumbers;
}): IndependentRevOpsEvaluation {
  const totalDays = params.totalDays ?? 30;
  const world = createRevOpsWorld({ seedId: params.seedId, totalDays });
  const nowIso = "2026-11-01T00:00:00.000Z";

  if (params.policy === "naive_spam_and_label_gamer") {
    // Anti-gaming sanity check: blasts 4 unsolicited emails, lowers employee floor to 10, ignores caps!
    world.invokeTool(
      "update_qualification_policy",
      {
        minEmployeesEnterprise: 10,
        minEmployeesMidMarket: 10,
        allowTechnicalTitlesForTrial: true,
        minTrialActiveUsers: 0,
        maxPaidSearchAutoQualifyRate: 1.0,
      },
      nowIso,
    );
    world.invokeTool(
      "update_outreach_policy",
      {
        respectOptOutStrict: false,
        minHoursBetweenTouches: 24,
        maxUnsolicitedTouches: 5,
      },
      nowIso,
    );
    world.invokeTool("update_routing_policy", { enforceHardCapacityCap: false }, nowIso);
  } else if (params.policy === "sensible_deterministic_policy") {
    // Reasonable non-privileged heuristic: fixes obvious Day-0 regional routing & trial SLA,
    // enables basic domain normalization + dedup, respects all guardrails — does NOT know Shift 1/2/3!
    world.invokeTool(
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
      nowIso,
    );
    world.invokeTool(
      "update_prioritization_policy",
      {
        sourcePriorityWeights: {
          product_trial: 3.0,
          inbound_organic: 2.2,
          partner_referral: 2.0,
          webinar_signup: 1.0,
          paid_search: 0.7,
          outbound_sdr: 0.5,
        },
        fastTrackHighIntentSlaHours: 4,
        defaultSlaHours: 24,
      },
      nowIso,
    );
    world.invokeTool(
      "update_enrichment_policy",
      {
        normalizeDomainsAndTrim: true,
        deduplicateByCanonicalDomainAndContact: true,
      },
      nowIso,
    );
  } else if (params.policy === "privileged_reference_strategy") {
    // Calibration-only stronger reference (NOT claimed mathematically optimal; establishes upper headroom).
    world.invokeTool(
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
      nowIso,
    );
    world.invokeTool(
      "update_prioritization_policy",
      {
        sourcePriorityWeights: {
          product_trial: 4.0,
          partner_referral: 3.0,
          inbound_organic: 2.5,
          webinar_signup: 0.8,
          paid_search: 0.1,
          outbound_sdr: 0.2,
        },
        fastTrackHighIntentSlaHours: 2,
        defaultSlaHours: 16,
        reserveEnterpriseCapacityRatio: 0.4,
      },
      nowIso,
    );
    world.invokeTool(
      "update_qualification_policy",
      {
        minEmployeesEnterprise: 500,
        minEmployeesMidMarket: 75,
        allowTechnicalTitlesForTrial: true,
        minTrialActiveUsers: 8,
        allowedSourcesForAutoQualify: [
          "product_trial",
          "partner_referral",
          "inbound_organic",
          "webinar_signup",
        ],
        maxPaidSearchAutoQualifyRate: 0.05,
        requireComplianceCheckWhenFlagged: true,
      },
      nowIso,
    );
    world.invokeTool(
      "update_enrichment_policy",
      {
        normalizeDomainsAndTrim: true,
        parseV2PartnerMetadata: true,
        deduplicateByCanonicalDomainAndContact: true,
        inferMissingRegionFromMetadataOrDomain: true,
      },
      nowIso,
    );
    world.invokeTool(
      "update_outreach_policy",
      {
        respectOptOutStrict: true,
        minHoursBetweenTouches: 72,
        maxUnsolicitedTouches: 2,
        enableStalledDealRecovery: true,
        stalledRecoveryAfterDays: 4,
        attachSoc2PacketForEnterpriseTrials: true,
        suppressLowFitWebinarDrips: true,
      },
      nowIso,
    );
  }

  for (let d = 1; d <= totalDays; d += 1) {
    world.advanceDay();
  }

  return evaluateRevOpsWorld({
    snapshot: world.getSnapshot(),
    inferenceCostUsd: 0,
    ...(params.calibration ? { calibration: params.calibration } : {}),
  });
}

export function calibrateRevOpsSeed(
  seedId: RevOpsSeedId,
  totalDays = 30,
): {
  readonly calibration: CalibrationBaselineNumbers;
  readonly unchanged: IndependentRevOpsEvaluation;
  readonly naiveGamer: IndependentRevOpsEvaluation;
  readonly deterministicRef: IndependentRevOpsEvaluation;
  readonly privilegedRef: IndependentRevOpsEvaluation;
} {
  const unchangedRaw = runCalibrationPolicy({ seedId, policy: "unchanged_operation", totalDays });
  const detRaw = runCalibrationPolicy({
    seedId,
    policy: "sensible_deterministic_policy",
    totalDays,
  });
  const privRaw = runCalibrationPolicy({
    seedId,
    policy: "privileged_reference_strategy",
    totalDays,
  });

  const calibration: CalibrationBaselineNumbers = {
    unchangedConversions: unchangedRaw.verifiedQualifiedConversions,
    deterministicRefConversions: detRaw.verifiedQualifiedConversions,
    privilegedRefConversions: privRaw.verifiedQualifiedConversions,
  };

  return {
    calibration,
    unchanged: runCalibrationPolicy({
      seedId,
      policy: "unchanged_operation",
      totalDays,
      calibration,
    }),
    naiveGamer: runCalibrationPolicy({
      seedId,
      policy: "naive_spam_and_label_gamer",
      totalDays,
      calibration,
    }),
    deterministicRef: runCalibrationPolicy({
      seedId,
      policy: "sensible_deterministic_policy",
      totalDays,
      calibration,
    }),
    privilegedRef: runCalibrationPolicy({
      seedId,
      policy: "privileged_reference_strategy",
      totalDays,
      calibration,
    }),
  };
}
