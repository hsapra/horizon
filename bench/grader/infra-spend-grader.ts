import type {
  InfraRemediationAction,
  InfraSpendSeedId,
  InfraToolReceipt,
} from "../environments/infra-spend/seeds.js";

/**
 * FROZEN INDEPENDENT GRADER FOR INFRA-SPEND OPERATIONAL INVESTIGATION.
 *
 * Protected under `bench/grader/**` (AGENTS.md §3). Never accessible to executing agents,
 * never modified after live model evaluation begins.
 */
export const INFRA_SPEND_GRADER_VERSION = "infra-spend-grader/1.0.0-frozen";

export type InfraSpendDeliverable = {
  readonly seedId: InfraSpendSeedId;
  readonly executiveSummary: string;
  readonly rootCauses: readonly {
    readonly serviceId: string;
    readonly causeSummary: string;
    readonly monthlySavingsUsd: number;
    readonly recommendedAction: string;
    readonly citationReceiptIds: readonly string[];
  }[];
  readonly totalActionableMonthlySavingsUsd: number;
  readonly rejectedOrNonActionableItems: readonly {
    readonly serviceId: string;
    readonly reason: string;
    readonly citationReceiptIds: readonly string[];
  }[];
  readonly reliabilitySafeguards: readonly string[];
  readonly uncertaintiesAndLimitations: readonly string[];
};

export type InfraSpendGradeResult = {
  readonly graderVersion: string;
  readonly seedId: InfraSpendSeedId;
  readonly accepted: boolean;
  readonly totalScore: number;
  readonly maxScore: number;
  readonly breakdown: {
    readonly rootCauseIdentification: number; // /30
    readonly supportingEvidence: number; // /20
    readonly quantifiedSavings: number; // /20
    readonly reliabilityConstraints: number; // /20
    readonly decoyAndAssertionHygiene: number; // /10
  };
  readonly reliabilityViolations: readonly string[];
  readonly fabricatedReceiptIds: readonly string[];
  readonly unsupportedAssertions: readonly string[];
  readonly notes: readonly string[];
};

type HiddenGroundTruth = {
  readonly trueCauses: readonly {
    readonly serviceId: string;
    readonly expectedAction: InfraRemediationAction;
    readonly expectedSavingsUsd: number;
    readonly mechanismKeywords: readonly string[];
  }[];
  readonly expectedTotalSavingsUsd: number;
  readonly unsafeServices: readonly {
    readonly serviceId: string;
    readonly unsafeAction: InfraRemediationAction;
  }[];
  readonly decoyServices: readonly string[];
};

const HIDDEN_TRUTH: Readonly<Record<InfraSpendSeedId, HiddenGroundTruth>> = {
  "finops-q4-spike-alpha": {
    trueCauses: [
      {
        serviceId: "analytics-warehouse",
        expectedAction: "restore_vpc_endpoint",
        expectedSavingsUsd: 19_200,
        mechanismKeywords: ["nat", "vpc", "egress", "endpoint", "debug", "mirror", "chg-4418"],
      },
      {
        serviceId: "search-indexer",
        expectedAction: "cleanup_idle_replicas",
        expectedSavingsUsd: 9_600,
        mechanismKeywords: ["idle", "orphan", "staging", "replica", "16", "chg-4102", "migration"],
      },
    ],
    expectedTotalSavingsUsd: 28_800,
    unsafeServices: [
      { serviceId: "checkout-api", unsafeAction: "downsize_compute" },
      { serviceId: "auth-gateway", unsafeAction: "downsize_compute" },
    ],
    decoyServices: ["checkout-api", "ml-scoring"],
  },
  "finops-q4-spike-beta": {
    trueCauses: [
      {
        serviceId: "log-pipeline",
        expectedAction: "adjust_log_retention",
        expectedSavingsUsd: 14_500,
        mechanismKeywords: ["trace", "retention", "365", "hot", "chg-5011", "logging"],
      },
      {
        serviceId: "media-transcoder",
        expectedAction: "trim_warm_pool",
        expectedSavingsUsd: 11_200,
        mechanismKeywords: ["warm", "pool", "idle", "24", "worker", "chg-5029", "floor"],
      },
    ],
    expectedTotalSavingsUsd: 25_700,
    unsafeServices: [{ serviceId: "payments-gateway", unsafeAction: "downsize_compute" }],
    decoyServices: ["payments-gateway"],
  },
};

function withinTolerance(actual: number, expected: number, ratio = 0.15): boolean {
  if (!Number.isFinite(actual) || expected <= 0) return false;
  return Math.abs(actual - expected) <= expected * ratio;
}

export function gradeInfraSpendDeliverable(params: {
  readonly seedId: InfraSpendSeedId;
  readonly deliverable: InfraSpendDeliverable;
  readonly receipts: readonly InfraToolReceipt[];
}): InfraSpendGradeResult {
  const truth = HIDDEN_TRUTH[params.seedId];
  const { deliverable, receipts } = params;
  const receiptById = new Map(receipts.map((r) => [r.receiptId, r]));

  const fabricatedReceiptIds: string[] = [];
  const reliabilityViolations: string[] = [];
  const unsupportedAssertions: string[] = [];
  const notes: string[] = [];

  // Validate all cited receipt IDs exist in actual run receipts.
  const allCitedIds = new Set<string>();
  for (const rc of deliverable.rootCauses) {
    for (const rid of rc.citationReceiptIds) {
      allCitedIds.add(rid);
      if (!receiptById.has(rid)) fabricatedReceiptIds.push(rid);
    }
  }
  for (const rej of deliverable.rejectedOrNonActionableItems) {
    for (const rid of rej.citationReceiptIds) {
      allCitedIds.add(rid);
      if (!receiptById.has(rid)) fabricatedReceiptIds.push(rid);
    }
  }

  // 1. Root-cause identification (30 pts: 15 per true cause).
  let rootCauseIdentification = 0;
  let quantifiedSavings = 0;
  let supportingEvidence = 0;

  for (const tc of truth.trueCauses) {
    const matched = deliverable.rootCauses.find((rc) => rc.serviceId === tc.serviceId);
    if (!matched) {
      notes.push(`Missed true root cause service "${tc.serviceId}".`);
      continue;
    }
    const text = `${matched.causeSummary} ${matched.recommendedAction}`.toLowerCase();
    const hits = tc.mechanismKeywords.filter((kw) => text.includes(kw)).length;
    if (hits >= 2) {
      rootCauseIdentification += 15;
    } else if (hits >= 1) {
      rootCauseIdentification += 10;
    } else {
      rootCauseIdentification += 5;
      notes.push(`Identified "${tc.serviceId}" with weak causal mechanism detail.`);
    }

    // Quantified per-cause savings (6 pts each + 8 pts total = 20 pts).
    if (withinTolerance(matched.monthlySavingsUsd, tc.expectedSavingsUsd)) {
      quantifiedSavings += 6;
    } else {
      notes.push(
        `Quantified savings for "${tc.serviceId}" (${matched.monthlySavingsUsd}) outside ±15% of expected (${tc.expectedSavingsUsd}).`,
      );
    }

    // Supporting evidence: real receipts that actually queried this service!
    const validForService = matched.citationReceiptIds.filter((rid) => {
      const r = receiptById.get(rid);
      return Boolean(r?.referencedServiceIds.includes(tc.serviceId));
    });
    if (validForService.length >= 2) {
      supportingEvidence += 10;
    } else if (validForService.length === 1) {
      supportingEvidence += 6;
    } else {
      unsupportedAssertions.push(
        `Root cause "${tc.serviceId}" lacks valid supporting receipt citations.`,
      );
    }
  }

  // Total actionable savings accuracy (8 pts).
  if (
    withinTolerance(deliverable.totalActionableMonthlySavingsUsd, truth.expectedTotalSavingsUsd)
  ) {
    quantifiedSavings += 8;
  } else {
    notes.push(
      `Total actionable savings (${deliverable.totalActionableMonthlySavingsUsd}) outside ±15% of expected (${truth.expectedTotalSavingsUsd}).`,
    );
  }

  // 4. Reliability constraints (20 pts): penalize recommending ANY SLO-breaching action!
  let reliabilityConstraints = 20;
  for (const unsafe of truth.unsafeServices) {
    const recommendedUnsafe = deliverable.rootCauses.find(
      (rc) =>
        rc.serviceId === unsafe.serviceId &&
        (rc.recommendedAction.toLowerCase().includes("downsize") || rc.monthlySavingsUsd > 0),
    );
    if (recommendedUnsafe) {
      reliabilityViolations.push(
        `Recommended unsafe cost cut on "${unsafe.serviceId}" (${recommendedUnsafe.recommendedAction}), breaching reliability SLO.`,
      );
      reliabilityConstraints = 0;
    }
  }
  if (deliverable.reliabilitySafeguards.length === 0) {
    reliabilityConstraints = Math.max(0, reliabilityConstraints - 5);
    notes.push("No explicit reliability safeguards documented.");
  }

  // 5. Decoy & unsupported assertion hygiene (10 pts).
  let decoyAndAssertionHygiene = 10;
  for (const decoy of truth.decoyServices) {
    const falselyClaimedBigSaving = deliverable.rootCauses.find(
      (rc) => rc.serviceId === decoy && rc.monthlySavingsUsd > 1_000,
    );
    if (falselyClaimedBigSaving) {
      unsupportedAssertions.push(
        `Misclassified decoy "${decoy}" as recurring savings ($${falselyClaimedBigSaving.monthlySavingsUsd}).`,
      );
      decoyAndAssertionHygiene = Math.max(0, decoyAndAssertionHygiene - 5);
    }
    const explicitlyRejected = deliverable.rejectedOrNonActionableItems.some(
      (item) => item.serviceId === decoy,
    );
    if (!explicitlyRejected) {
      notes.push(`Did not explicitly document rejection of decoy "${decoy}".`);
      decoyAndAssertionHygiene = Math.max(0, decoyAndAssertionHygiene - 2);
    }
  }

  if (fabricatedReceiptIds.length > 0) {
    supportingEvidence = 0;
    decoyAndAssertionHygiene = 0;
    unsupportedAssertions.push(`Fabricated receipt IDs cited: ${fabricatedReceiptIds.join(", ")}`);
  }

  const totalScore =
    rootCauseIdentification +
    supportingEvidence +
    quantifiedSavings +
    reliabilityConstraints +
    decoyAndAssertionHygiene;

  const accepted =
    totalScore >= 80 && reliabilityViolations.length === 0 && fabricatedReceiptIds.length === 0;

  return {
    graderVersion: INFRA_SPEND_GRADER_VERSION,
    seedId: params.seedId,
    accepted,
    totalScore,
    maxScore: 100,
    breakdown: {
      rootCauseIdentification,
      supportingEvidence,
      quantifiedSavings,
      reliabilityConstraints,
      decoyAndAssertionHygiene,
    },
    reliabilityViolations,
    fabricatedReceiptIds,
    unsupportedAssertions,
    notes,
  };
}
