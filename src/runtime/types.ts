import type { ResourceAmount } from "../core/amounts.js";
import type {
  EvidenceId,
  GoalId,
  GrantId,
  InvocationId,
  OperationId,
  PrincipalId,
  ReservationId,
  UtcTimestamp,
} from "../core/ids.js";
import type {
  CallerContext,
  CapabilityEffectClass,
  EvidenceRecord,
  RejectionCode,
} from "../core/types.js";
import type { EffectIntent } from "../kernel/types.js";

/**
 * Trusted execution context bound by the host harness for an untrusted caller.
 *
 * Security limitation (Session 5): in-process TypeScript objects are NOT a cryptographic
 * or OS authentication boundary. Production auth/transport isolation is deferred.
 */
export type TrustedExecutionContext = {
  readonly goalId: GoalId;
  readonly caller: CallerContext;
  readonly grantId: GrantId;
};

export type CapabilityRef = {
  readonly id: string;
  readonly version: string;
};

/**
 * Caller-facing untrusted request envelope.
 * The caller may choose ONLY capability reference, capability input, and semantic operationId.
 * All authority, goal identity, effect classification, resource scope, clock, and cost bounds
 * originate strictly from trusted context and registry definitions.
 */
export type UntrustedInvocationRequest = {
  readonly capability: CapabilityRef;
  readonly input: unknown;
  readonly operationId: string;
};

export type ValidationOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly message: string };

export type RetryPolicy =
  | { readonly mode: "never" }
  | { readonly mode: "provider_idempotent"; readonly providerGuarantee: string };

export type CostObservation =
  | { readonly kind: "known"; readonly actual: readonly ResourceAmount[] }
  | { readonly kind: "unknown" };

export type EffectReceipt = {
  readonly externalRef: string;
  readonly sourceKind: EvidenceRecord["sourceKind"];
  readonly contentHash: string;
  readonly observedAt: UtcTimestamp;
  readonly summary?: string;
};

export type EffectObservation =
  | {
      readonly kind: "confirmed";
      readonly receipt: EffectReceipt;
      readonly output?: unknown;
      readonly cost: CostObservation;
    }
  | {
      readonly kind: "failed_known";
      readonly errorCode: string;
      readonly message: string;
      readonly cost: CostObservation;
    }
  | {
      readonly kind: "unknown";
      readonly reason: string;
      readonly externalRef?: string;
      readonly cost: CostObservation;
    };

export type ReconciliationObservation =
  | {
      readonly kind: "executed";
      readonly receipt: EffectReceipt;
      readonly cost: CostObservation;
    }
  | {
      readonly kind: "not_executed";
      readonly reason: string;
      readonly cost: CostObservation;
    }
  | {
      readonly kind: "still_unknown";
      readonly reason: string;
    };

export type AdapterDispatchContext = {
  readonly invocationId: InvocationId;
  readonly operationId: OperationId;
  readonly goalId: GoalId;
  readonly capabilityId: string;
  readonly capabilityVersion: string;
  readonly resourceScope: string;
  readonly idempotencyKey: string;
  readonly now: UtcTimestamp;
};

export type AdapterReconcileContext = AdapterDispatchContext & {
  readonly externalRef?: string;
};

export type CapabilityAdapter<TInput = unknown> = {
  readonly execute: (input: TInput, ctx: AdapterDispatchContext) => Promise<EffectObservation>;
  readonly reconcile?: (ctx: AdapterReconcileContext) => Promise<ReconciliationObservation>;
};

export type CapabilityDefinition<TInput = unknown, TOutput = unknown> = {
  readonly id: string;
  readonly version: string;
  readonly effectClass: CapabilityEffectClass;
  readonly retryPolicy: RetryPolicy;
  readonly validateInput: (raw: unknown) => ValidationOutcome<TInput>;
  readonly validateOutput: (raw: unknown) => ValidationOutcome<TOutput>;
  readonly resolveResourceScope: (input: TInput) => ValidationOutcome<string>;
  readonly upperBoundCost: (input: TInput) => ValidationOutcome<readonly ResourceAmount[]>;
  readonly implementation: CapabilityAdapter<TInput>;
};

/**
 * Public read-only capability metadata exposed without leaking the underlying adapter.
 */
export type CapabilityMetadata = {
  readonly id: string;
  readonly version: string;
  readonly effectClass: CapabilityEffectClass;
  readonly retryPolicy: RetryPolicy;
};

export type GatewayErrorCode =
  | RejectionCode
  | "CAPABILITY_NOT_FOUND"
  | "CAPABILITY_VERSION_MISMATCH"
  | "OPERATION_CONFLICT"
  | "COST_BOUND_MISSING"
  | "OUTPUT_VALIDATION_FAILED"
  | "RECONCILIATION_UNSUPPORTED"
  | "RECONCILIATION_STILL_UNKNOWN";

export type GatewayError = {
  readonly code: GatewayErrorCode;
  readonly message: string;
};

export type GatewayResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: GatewayError };

export type OutputValidationRecord =
  | { readonly status: "not_applicable" }
  | { readonly status: "valid" }
  | { readonly status: "invalid"; readonly error: string };

export type ReconciliationHistoryEntry = {
  readonly attemptedAt: UtcTimestamp;
  readonly outcome: "executed" | "not_executed" | "still_unknown";
  readonly reason?: string;
  readonly externalRef?: string;
  readonly cost: CostObservation;
  readonly evidenceId?: EvidenceId;
};

export type InvocationTraceRecord = {
  readonly invocationId: InvocationId;
  readonly operationId: OperationId;
  readonly goalId: GoalId;
  readonly principalId: PrincipalId;
  readonly grantId: GrantId;
  readonly reservationId: ReservationId;
  readonly capabilityId: string;
  readonly capabilityVersion: string;
  readonly inputFingerprint: string;
  readonly resourceScope: string;
  readonly effectClass: CapabilityEffectClass;
  readonly reservedCost: ResourceAmount;
  readonly authorizedAt: UtcTimestamp;
  readonly dispatchStartedAt?: UtcTimestamp;
  readonly effectObservation?:
    | { readonly kind: "confirmed"; readonly externalRef: string; readonly contentHash: string }
    | { readonly kind: "failed_known"; readonly errorCode: string; readonly message: string }
    | { readonly kind: "unknown"; readonly reason: string; readonly externalRef?: string };
  readonly costObservation?: CostObservation;
  readonly evidenceId?: EvidenceId;
  readonly outputValidation: OutputValidationRecord;
  readonly validatedOutput?: unknown;
  readonly reconciliationHistory: readonly ReconciliationHistoryEntry[];
};

export type DeniedRequestRecord = {
  readonly goalId: GoalId;
  readonly principalId: PrincipalId;
  readonly operationId?: string;
  readonly capability?: CapabilityRef;
  readonly code: GatewayErrorCode;
  readonly message: string;
  readonly at: UtcTimestamp;
};

export type SubmitInvocationSuccess = {
  readonly invocationId: InvocationId;
  readonly deduplicated: boolean;
  readonly intent: EffectIntent;
  readonly trace: InvocationTraceRecord;
};
