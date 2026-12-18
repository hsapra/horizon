import type { ResourceAmount } from "./amounts.js";
import type {
  DeliverableId,
  EvaluationId,
  EvidenceId,
  GoalId,
  GrantId,
  InvocationId,
  OperationId,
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

export const GOAL_MODES = ["produce", "achieve"] as const;
export type GoalMode = (typeof GOAL_MODES)[number];

export const GOAL_LIFECYCLE_STATES = [
  "draft",
  "clarifying",
  "awaiting_approval",
  "ready",
  "running",
  "waiting",
  "paused",
  "cancelling",
  "succeeded",
  "failed",
  "cancelled",
] as const;

export type GoalLifecycleState = (typeof GOAL_LIFECYCLE_STATES)[number];

export const GOAL_HEALTH_STATES = ["unknown", "on_track", "at_risk", "guard_breached"] as const;

export type GoalHealth = (typeof GOAL_HEALTH_STATES)[number];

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
  "CLARIFYING_MUTATION_DENIED",
  "GOAL_NOT_EXECUTABLE",
  "STALE_OR_UNMEASURED_EVALUATION",
  "EVALUATION_NOT_ACCEPTED",
  "GUARD_BREACHED",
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
  readonly allowedCapabilities: readonly string[];
  readonly allowedScopes: readonly string[];
  readonly allowedEffectClasses: readonly CapabilityEffectClass[];
  readonly revoked: boolean;
  readonly expiresAt?: UtcTimestamp;
};

export type GoalContract = {
  readonly goalId: GoalId;
  readonly contractVersion: number;
  readonly mode: GoalMode;
  readonly objective: string;
  readonly workspaceScope: string;
  readonly acceptanceRef: string;
  readonly budgets: readonly ResourceAmount[];
  readonly requiresHumanApproval: boolean;
  readonly deadlineAt?: UtcTimestamp;
  readonly createdBy: PrincipalId;
  readonly createdAt: UtcTimestamp;
};

export type GoalRecord = {
  readonly goalId: GoalId;
  readonly contractVersion: number;
  readonly lifecycleState: GoalLifecycleState;
  readonly health: GoalHealth;
  readonly healthReason?: string;
  readonly version: number;
  readonly createdAt: UtcTimestamp;
  readonly updatedAt: UtcTimestamp;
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
  readonly invocationId: InvocationId;
  readonly sourceKind: "tool_receipt" | "test_run" | "grader_check";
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
  readonly score?: number;
  readonly maxScore?: number;
  readonly summary: string;
  readonly observedAt: UtcTimestamp;
  readonly recordedAt: UtcTimestamp;
};
