import type { ResourceAmount } from "./amounts.js";
import type {
  AdvisoryId,
  DeliverableId,
  EvaluationId,
  EvidenceId,
  GoalId,
  GrantId,
  InvocationId,
  OperationId,
  PolicyViolationId,
  PrincipalId,
  ReservationId,
  UtcTimestamp,
} from "./ids.js";

export const PRINCIPAL_KINDS = [
  "human_owner",
  "agent_worker",
  "executor",
  "evaluator",
  "scheduler",
] as const;

export type PrincipalKind = (typeof PRINCIPAL_KINDS)[number];

/**
 * Trusted transport identity stamped by host wrappers (CLI, worker runner,
 * executor, grader, scheduler). Never derived from untrusted command payloads.
 */
export type CallerContext = {
  readonly principalId: PrincipalId;
  readonly principalKind: PrincipalKind;
};

/**
 * Narrow-waist operational goal states (see ADR-001).
 * Represents operational reality, never cognitive/workflow phases.
 */
export const GOAL_LIFECYCLE_STATES = ["draft", "active", "paused", "cancelling", "closed"] as const;

export type GoalLifecycleState = (typeof GOAL_LIFECYCLE_STATES)[number];

export const GOAL_HEALTH_STATES = ["unknown", "on_track", "at_risk", "guard_breached"] as const;

export type GoalHealth = (typeof GOAL_HEALTH_STATES)[number];

export const WORK_AVAILABILITY_STATES = ["runnable", "waiting_for_event", "blocked"] as const;

export type WorkAvailability = (typeof WORK_AVAILABILITY_STATES)[number];

export const GOAL_OUTCOMES = ["achieved", "partially_achieved", "failed", "cancelled"] as const;

export type GoalOutcome = (typeof GOAL_OUTCOMES)[number];

export const COMPLETION_POLICIES = ["close_on_accept", "keep_active"] as const;
export type CompletionPolicy = (typeof COMPLETION_POLICIES)[number];

export const HEALTH_SIGNAL_SOURCES = [
  "none",
  "agent_advisory",
  "independent_evaluation",
  "deterministic_policy",
] as const;

export type HealthSignalSource = (typeof HEALTH_SIGNAL_SOURCES)[number];

export const ADVISORY_SEVERITIES = ["info", "at_risk"] as const;
export type AdvisorySeverity = (typeof ADVISORY_SEVERITIES)[number];

export const POLICY_VIOLATION_KINDS = ["guard_breach", "budget_overrun"] as const;
export type PolicyViolationKind = (typeof POLICY_VIOLATION_KINDS)[number];

export const CAPABILITY_EFFECT_CLASSES = [
  "read_only",
  "idempotent_write",
  "non_idempotent_write",
] as const;

export type CapabilityEffectClass = (typeof CAPABILITY_EFFECT_CLASSES)[number];

export const INVOCATION_STATES = [
  "proposed",
  "authorized",
  "denied",
  "queued",
  "dispatching",
  "confirmed",
  "failed_known",
  "unknown",
  "reconciled",
  "cancelled",
] as const;

export type InvocationState = (typeof INVOCATION_STATES)[number];

export const RESERVATION_STATES = ["active", "settled", "released", "held_unknown"] as const;

export type ReservationState = (typeof RESERVATION_STATES)[number];

export const MEASUREMENT_FRESHNESS_STATES = ["fresh", "stale", "unmeasured"] as const;
export type MeasurementFreshness = (typeof MEASUREMENT_FRESHNESS_STATES)[number];

export const EVALUATION_VERDICTS = ["accepted", "rejected", "inconclusive", "unmeasured"] as const;

export type EvaluationVerdict = (typeof EVALUATION_VERDICTS)[number];

export const REJECTION_CODES = [
  "INVALID_INPUT",
  "INVALID_ID",
  "INVALID_TIMESTAMP",
  "INVALID_UNIT",
  "INVALID_AMOUNT",
  "UNIT_MISMATCH",
  "AMOUNT_OVERFLOW",
  "BUDGET_EXCEEDED",
  "UNAUTHORIZED_PRINCIPAL",
  "SPOOFED_AUTHORITY_FIELD",
  "INVALID_TRANSITION",
  "DRAFT_MUTATION_DENIED",
  "GOAL_NOT_EXECUTABLE",
  "STALE_OR_UNMEASURED_EVALUATION",
  "EVALUATION_NOT_ACCEPTED",
  "GUARD_BREACHED",
  "NOT_FOUND",
  "ALREADY_EXISTS",
  "STALE_VERSION",
  "DUPLICATE_OPERATION_ID",
  "GRANT_INVALID",
  "GRANT_ESCALATION",
  "SCOPE_DENIED",
  "CAPABILITY_DENIED",
  "EFFECT_CLASS_DENIED",
] as const;

export type RejectionCode = (typeof REJECTION_CODES)[number];

export type Rejection = {
  readonly code: RejectionCode;
  readonly message: string;
};

export type Result<T, E = Rejection> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E };

export type Grant = {
  readonly grantId: GrantId;
  readonly goalId: GoalId;
  readonly principalId: PrincipalId;
  readonly parentGrantId?: GrantId;
  readonly allowedCapabilities: readonly string[];
  readonly allowedScopes: readonly string[];
  readonly allowedEffectClasses: readonly CapabilityEffectClass[];
  readonly revoked: boolean;
  readonly expiresAt?: UtcTimestamp;
};

export type GoalContract = {
  readonly goalId: GoalId;
  readonly contractVersion: number;
  readonly objective: string;
  readonly workspaceScope: string;
  readonly acceptanceRef: string;
  readonly completionPolicy: CompletionPolicy;
  readonly budgets: readonly ResourceAmount[];
  readonly deadlineAt?: UtcTimestamp;
  readonly createdBy: PrincipalId;
  readonly createdAt: UtcTimestamp;
};

/**
 * Operational goal record. Health and WorkAvailability are pure projections
 * derived from independent signals and operational state (never overwritten in place).
 */
export type GoalRecord = {
  readonly goalId: GoalId;
  readonly contractVersion: number;
  readonly lifecycleState: GoalLifecycleState;
  readonly outcome?: GoalOutcome;
  readonly outcomeReason?: string;
  readonly version: number;
  readonly createdAt: UtcTimestamp;
  readonly updatedAt: UtcTimestamp;
};

export type AgentAdvisoryRecord = {
  readonly advisoryId: AdvisoryId;
  readonly goalId: GoalId;
  readonly reportedBy: PrincipalId;
  readonly severity: AdvisorySeverity;
  readonly summary: string;
  readonly evidenceIds: readonly EvidenceId[];
  readonly reportedAt: UtcTimestamp;
};

export type PolicyViolationRecord = {
  readonly violationId: PolicyViolationId;
  readonly goalId: GoalId;
  readonly kind: PolicyViolationKind;
  readonly sourceRefId: string;
  readonly summary: string;
  readonly resolved: boolean;
  readonly resolvedByEvaluationId?: EvaluationId;
  readonly detectedAt: UtcTimestamp;
  readonly resolvedAt?: UtcTimestamp;
};

export type InvocationRecord = {
  readonly invocationId: InvocationId;
  readonly operationId: OperationId;
  readonly goalId: GoalId;
  readonly principalId: PrincipalId;
  readonly grantId: GrantId;
  readonly capabilityName: string;
  readonly capabilityVersion: string;
  readonly effectClass: CapabilityEffectClass;
  readonly state: InvocationState;
  readonly reservationId?: ReservationId;
  readonly receiptHash?: string;
  readonly errorCode?: string;
  readonly createdAt: UtcTimestamp;
  readonly updatedAt: UtcTimestamp;
};

export type ReservationRecord = {
  readonly reservationId: ReservationId;
  readonly goalId: GoalId;
  readonly invocationId: InvocationId;
  readonly reserved: ResourceAmount;
  readonly settled?: ResourceAmount;
  readonly state: ReservationState;
  readonly createdAt: UtcTimestamp;
  readonly updatedAt: UtcTimestamp;
};

export type EvidenceRecord = {
  readonly evidenceId: EvidenceId;
  readonly goalId: GoalId;
  readonly invocationId?: InvocationId;
  readonly sourceKind: "tool_receipt" | "test_run" | "grader_check" | "observation";
  readonly contentHash: string;
  readonly observedAt: UtcTimestamp;
  readonly learnedAt: UtcTimestamp;
};

export type DeliverableRecord = {
  readonly deliverableId: DeliverableId;
  readonly goalId: GoalId;
  readonly submittedBy: PrincipalId;
  readonly artifactHash: string;
  readonly evidenceIds: readonly EvidenceId[];
  readonly submittedAt: UtcTimestamp;
};

export type EvaluationRecord = {
  readonly evaluationId: EvaluationId;
  readonly goalId: GoalId;
  readonly contractVersion: number;
  readonly evaluatorPrincipalId: PrincipalId;
  readonly evaluatorPrincipalKind: Extract<PrincipalKind, "evaluator" | "human_owner">;
  readonly verdict: EvaluationVerdict;
  readonly freshness: MeasurementFreshness;
  readonly guardBreached: boolean;
  readonly evidenceIds: readonly EvidenceId[];
  readonly resolvesViolationIds?: readonly PolicyViolationId[];
  readonly score?: number;
  readonly maxScore?: number;
  readonly summary: string;
  readonly observedAt: UtcTimestamp;
  readonly recordedAt: UtcTimestamp;
};

export type DerivedGoalHealth = {
  readonly status: GoalHealth;
  readonly source: HealthSignalSource;
  readonly reason?: string;
  readonly activePolicyViolations: readonly PolicyViolationRecord[];
  readonly latestEvaluation?: EvaluationRecord;
  readonly latestAdvisory?: AgentAdvisoryRecord;
};

export type UnresolvedObligations = {
  readonly unresolvedInvocationIds: readonly InvocationId[];
  readonly heldUnknownReservations: readonly ReservationRecord[];
  readonly unresolvedPolicyViolations: readonly PolicyViolationRecord[];
};

export type ValidatedCreateGoalInput = {
  readonly goalId: GoalId;
  readonly objective: string;
  readonly workspaceScope: string;
  readonly acceptanceRef: string;
  readonly completionPolicy: CompletionPolicy;
  readonly budgets: readonly ResourceAmount[];
  readonly startAsDraft: boolean;
  readonly deadlineAt?: UtcTimestamp;
};

export type ValidatedInvocationRequestInput = {
  readonly goalId: GoalId;
  readonly grantId: GrantId;
  readonly operationId: OperationId;
  readonly capabilityName: string;
  readonly capabilityVersion: string;
  readonly effectClass: CapabilityEffectClass;
  readonly estimatedCost: ResourceAmount;
};

export type ValidatedEvaluationInput = {
  readonly evaluationId: EvaluationId;
  readonly goalId: GoalId;
  readonly contractVersion: number;
  readonly verdict: EvaluationVerdict;
  readonly freshness: MeasurementFreshness;
  readonly guardBreached: boolean;
  readonly evidenceIds: readonly EvidenceId[];
  readonly resolvesViolationIds?: readonly PolicyViolationId[];
  readonly summary: string;
  readonly observedAt: UtcTimestamp;
  readonly score?: number;
  readonly maxScore?: number;
};

export type ValidatedAdvisoryInput = {
  readonly advisoryId: AdvisoryId;
  readonly goalId: GoalId;
  readonly severity: AdvisorySeverity;
  readonly summary: string;
  readonly evidenceIds: readonly EvidenceId[];
};
