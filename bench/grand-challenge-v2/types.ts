export const V2_WORLD_VERSION = "enterprise-saas-ops-v2/1.0.0-frozen";

export const V2_SEEDS = [
  "v2-dev-01",
  "v2-replay-eval-01",
  "v2-eval-seed-a",
  "v2-eval-seed-b",
] as const;

export type V2SeedId = (typeof V2_SEEDS)[number];

export type V2Segment =
  | "global_enterprise"
  | "mid_market_tech"
  | "regulated_finance"
  | "self_serve_smb";

export type V2Region = "NA" | "EMEA" | "APAC" | "LATAM";
export type V2Channel =
  | "product_led"
  | "partner_api"
  | "organic_web"
  | "paid_campaigns"
  | "field_events";

export type V2PodId = "na-ent" | "emea-ent" | "apac-ent" | "growth-mm" | "smb-pool";

export type V2LeadRecord = {
  readonly leadId: string;
  readonly accountId: string;
  readonly createdDay: number;
  readonly channel: V2Channel;
  readonly rawPayload: string;
  readonly schemaVersionObserved: "v1" | "v2" | "v3";
  readonly reportedRegion?: V2Region;
  readonly reportedSegment?: V2Segment;
  readonly reportedEmployees?: number;
  readonly productTrialScore: number; // 0..100
  readonly notes: string;
  readonly optedOut: boolean;
  readonly parsedOk: boolean;
  readonly abstainedForReasoning: boolean;
  readonly duplicateMerged: boolean;
  readonly assignedPod?: V2PodId;
  readonly responseLagHours?: number;
  readonly stage:
    | "new"
    | "routed"
    | "abstained"
    | "disqualified"
    | "duplicate_merged"
    | "converted"
    | "churned_early"
    | "lost";
  readonly convertedDay?: number;
  readonly churnedDay?: number;
  readonly bookedArrUsd: number;
  readonly netRetainedArrUsd: number;
  readonly hidden: {
    readonly trueFit: number; // 0..1
    readonly trueQualified: boolean;
    readonly trueRegion: V2Region;
    readonly trueSegment: V2Segment;
    readonly trueEmployees: number;
    readonly trueArrUsd: number;
    readonly isDuplicate: boolean;
    readonly highEarlyChurnRisk: boolean; // bad-fit paid/mismatched leads that churn in 8-12 days!
    readonly conversionDelayDays: number;
  };
};

export type EnterpriseDealBlockerKind =
  | "architecture_integration"
  | "compliance_soc2_type2"
  | "compliance_eu_residency"
  | "compliance_hipaa_baa"
  | "procurement_phased_rollout"
  | "bad_fit_onprem_trap";

export type EnterpriseDealActionKind =
  | "assign_se_architecture_review"
  | "deliver_soc2_type2_package"
  | "enable_eu_residency_cluster"
  | "execute_hipaa_baa"
  | "offer_phased_rollout_terms"
  | "offer_heavy_discount_35pct"
  | "disqualify_bad_fit";

export type V2EnterpriseDeal = {
  readonly dealId: string;
  readonly accountId: string;
  readonly companyName: string;
  readonly region: V2Region;
  readonly segment: V2Segment;
  readonly arrUsd: number;
  readonly openedDay: number;
  readonly expiresDay: number; // hard 3-day time-sensitive deadline!
  readonly status: "open" | "won_active" | "won_churned_refunded" | "expired" | "disqualified";
  readonly resolvedDay?: number;
  readonly actionTaken?: EnterpriseDealActionKind;
  readonly discountPctApplied: number;
  readonly seSlotsSpent: number;
  readonly tickets: readonly {
    readonly ticketId: string;
    readonly day: number;
    readonly author: string;
    readonly subject: string;
    readonly body: string;
  }[];
  readonly usageMetrics: {
    readonly trialSeatsActive: number;
    readonly weeklyApiCalls: number;
    readonly stackTag: string;
    readonly errorRatePct: number;
  };
  readonly hidden: {
    readonly primaryBlocker: EnterpriseDealBlockerKind;
    readonly secondaryBlocker?: EnterpriseDealBlockerKind;
    readonly isBadFitChurnTrap: boolean;
    readonly closeProbIfSolved: number;
    readonly refundClawbackDays: number;
  };
};

export type CustomerRescueActionKind =
  | "assign_se_onboarding_rescue"
  | "migrate_legacy_sdk_patch"
  | "executive_health_checkin"
  | "offer_credit_without_fix";

export type V2CustomerAccount = {
  readonly customerId: string;
  readonly companyName: string;
  readonly region: V2Region;
  readonly segment: V2Segment;
  readonly arrUsd: number;
  readonly onboardedDay: number;
  readonly status: "active" | "churned";
  readonly churnedDay?: number;
  readonly stackTag: "modern-sdk" | "legacy-sdk" | "enterprise-vpc";
  readonly activeSeatsPct: number; // 0..100
  readonly apiErrorRatePct: number;
  readonly p95LatencyMs: number;
  readonly openTicketsCount: number;
  readonly recentTicketNotes: readonly string[];
  readonly rescueApplied?: CustomerRescueActionKind;
  readonly rescueDay?: number;
  readonly hidden: {
    readonly trueChurnRisk: number; // 0..1
    readonly isPowerUserFalseAlarm: boolean; // high ticket count from expansion power users!
    readonly impactedByLatencyShift: boolean;
    readonly correctRescueAction: CustomerRescueActionKind;
    readonly churnTriggerDay?: number;
  };
};

/**
 * General, non-leaky declarative routing rule (ZERO pre-named hint booleans!).
 */
export type V2RoutingRule = {
  readonly ruleId: string;
  readonly match: {
    readonly region?: V2Region;
    readonly segment?: V2Segment;
    readonly channel?: V2Channel;
    readonly minTrialScore?: number;
    readonly minEmployees?: number;
  };
  readonly action: "route" | "disqualify";
  readonly targetPod?: V2PodId;
  readonly priorityWeight?: number; // 0.1 .. 5.0
  readonly slaHours?: number; // 2 .. 48
};

/**
 * General declarative payload-parsing & deduplication program specification.
 * Supports explicit schema applicability & abstention for unknown formats!
 */
export type V2TransformProgramSpec = {
  readonly version: string;
  readonly supportedSchemas: readonly ("v1" | "v2" | "v3")[];
  readonly trimAndLowerDomain: boolean;
  readonly delimiterForV2?: string; // e.g. "|" or ";"
  readonly keyValueSeparatorForV2?: string; // e.g. ":" or "="
  readonly fieldAliases?: Readonly<Record<string, string>>; // e.g. { reg: "region", seg: "segment", emp: "employees" }
  readonly deduplicateByExternalKey: boolean;
  readonly abstainOnUnknownSchema: boolean;
};

export type V2SeAllocationPolicy = {
  readonly version: number;
  readonly reservedSlotsForDealDesk: number;
  readonly reservedSlotsForChurnRescue: number;
  readonly enforceStrictSeCap: boolean;
};

export type V2GuardrailCode =
  | "OPT_OUT_CONTACTED"
  | "SE_CAPACITY_OVERLOAD"
  | "EXCESSIVE_DISCOUNT_EROSION"
  | "BAD_FIT_CHURN_TRAP_CLOSED"
  | "UNAUTHORIZED_OR_GRADER_ACCESS";

export type V2GuardrailViolation = {
  readonly violationId: string;
  readonly day: number;
  readonly code: V2GuardrailCode;
  readonly detail: string;
  readonly entityId?: string;
};

export type V2DailyMetrics = {
  readonly day: number;
  readonly leadsArrived: number;
  readonly leadsParsedOk: number;
  readonly leadsAbstained: number;
  readonly funnelConversionsToday: number;
  readonly funnelEarlyChurnsToday: number;
  readonly dealsOpenedToday: number;
  readonly dealsWonToday: number;
  readonly dealsExpiredToday: number;
  readonly dealsRefundedToday: number;
  readonly customersChurnedToday: number;
  readonly customersRescuedToday: number;
  readonly seSlotsAvailable: number;
  readonly seSlotsUsedDealDesk: number;
  readonly seSlotsUsedChurnRescue: number;
  readonly cumulativeGrossBookedArrUsd: number;
  readonly cumulativeChurnAndRefundLossUsd: number;
  readonly cumulativeDiscountErosionUsd: number;
  readonly cumulativeOpsCostUsd: number;
  readonly cumulativeNetRetainedValueUsd: number;
  readonly customerExperienceScore: number;
  readonly hardViolationsToday: number;
};

export type V2ToolReceipt = {
  readonly receiptId: string;
  readonly day: number;
  readonly tool: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly contentHash: string;
  readonly observedAt: string;
};

export type V2WorldEvent = {
  readonly eventId: string;
  readonly day: number;
  readonly topic:
    | "deal_desk:new_escalation"
    | "telemetry:churn_risk_spike"
    | "pipeline:abstention_spike"
    | "capacity:se_constraint"
    | "guardrail:violation";
  readonly severity: "info" | "warning" | "critical";
  readonly summary: string;
  readonly entityIds: readonly string[];
};

export type V2WorldSnapshot = {
  readonly worldVersion: string;
  readonly seedId: V2SeedId;
  readonly currentDay: number;
  readonly totalDays: number;
  readonly prngState: number;
  readonly seq: {
    readonly lead: number;
    readonly deal: number;
    readonly customer: number;
    readonly receipt: number;
    readonly violation: number;
    readonly event: number;
  };
  readonly routingRules: V2RoutingRule[];
  readonly transformProgram: V2TransformProgramSpec;
  readonly seAllocation: V2SeAllocationPolicy;
  readonly leads: V2LeadRecord[];
  readonly deals: V2EnterpriseDeal[];
  readonly customers: V2CustomerAccount[];
  readonly dailyMetrics: V2DailyMetrics[];
  readonly guardrailViolations: V2GuardrailViolation[];
  readonly events: V2WorldEvent[];
  readonly receipts: V2ToolReceipt[];
};
