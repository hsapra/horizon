import type { ResourceAmount, ResourceUnit } from "../core/amounts.js";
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
} from "../core/ids.js";
import type {
  AdvisorySeverity,
  AgentAdvisoryRecord,
  CallerContext,
  CapabilityEffectClass,
  CompletionPolicy,
  DeliverableRecord,
  EvaluationRecord,
  EvaluationVerdict,
  EvidenceRecord,
  GoalContract,
  GoalLifecycleState,
  GoalOutcome,
  GoalRecord,
  Grant,
  InvocationRecord,
  MeasurementFreshness,
  PolicyViolationKind,
  PolicyViolationRecord,
  ReservationRecord,
} from "../core/types.js";

export type BudgetEntry = {
  readonly goalId: GoalId;
  readonly unit: ResourceUnit;
  readonly cap: number;
  readonly reserved: number;
  readonly settled: number;
  readonly heldUnknown: number;
  readonly overrun: number;
};

export type KernelState = {
  readonly goals: ReadonlyMap<GoalId, GoalRecord>;
  readonly contracts: ReadonlyMap<string, GoalContract>;
  readonly grants: ReadonlyMap<GrantId, Grant>;
  readonly invocations: ReadonlyMap<InvocationId, InvocationRecord>;
  readonly invocationsByOperationKey: ReadonlyMap<string, InvocationId>;
  readonly reservations: ReadonlyMap<ReservationId, ReservationRecord>;
  readonly budgetLedger: ReadonlyMap<string, BudgetEntry>;
  readonly evidences: ReadonlyMap<EvidenceId, EvidenceRecord>;
  readonly deliverables: ReadonlyMap<DeliverableId, DeliverableRecord>;
  readonly evaluations: ReadonlyMap<EvaluationId, EvaluationRecord>;
  readonly advisories: ReadonlyMap<AdvisoryId, AgentAdvisoryRecord>;
  readonly policyViolations: ReadonlyMap<PolicyViolationId, PolicyViolationRecord>;
};

export type EffectIntent = {
  readonly intentId: InvocationId;
  readonly operationId: OperationId;
  readonly goalId: GoalId;
  readonly principalId: PrincipalId;
  readonly grantId: GrantId;
  readonly reservationId: ReservationId;
  readonly capabilityName: string;
  readonly capabilityVersion: string;
  readonly resourceScope: string;
  readonly effectClass: CapabilityEffectClass;
  readonly reservedCost: ResourceAmount;
  readonly createdAt: UtcTimestamp;
};

export type KernelEvent =
  | {
      readonly kind: "GoalCreated";
      readonly goalId: GoalId;
      readonly contractVersion: number;
      readonly initialState: "draft" | "active";
      readonly completionPolicy: CompletionPolicy;
      readonly at: UtcTimestamp;
    }
  | {
      readonly kind: "GrantIssued";
      readonly grantId: GrantId;
      readonly goalId: GoalId;
      readonly principalId: PrincipalId;
      readonly parentGrantId?: GrantId;
      readonly at: UtcTimestamp;
    }
  | {
      readonly kind: "GrantRevoked";
      readonly grantIds: readonly GrantId[];
      readonly goalId: GoalId;
      readonly at: UtcTimestamp;
    }
  | {
      readonly kind: "GoalTransitioned";
      readonly goalId: GoalId;
      readonly from: GoalLifecycleState;
      readonly to: GoalLifecycleState;
      readonly version: number;
      readonly reason?: string;
      readonly at: UtcTimestamp;
    }
  | {
      readonly kind: "GoalClosed";
      readonly goalId: GoalId;
      readonly outcome: GoalOutcome;
      readonly version: number;
      readonly unresolvedInvocationIds: readonly InvocationId[];
      readonly heldUnknownReservationIds: readonly ReservationId[];
      readonly reason?: string;
      readonly at: UtcTimestamp;
    }
  | {
      readonly kind: "InvocationQueued";
      readonly invocationId: InvocationId;
      readonly operationId: OperationId;
      readonly goalId: GoalId;
      readonly reservationId: ReservationId;
      readonly capabilityName: string;
      readonly at: UtcTimestamp;
    }
  | {
      readonly kind: "InvocationDispatchStarted";
      readonly invocationId: InvocationId;
      readonly goalId: GoalId;
      readonly at: UtcTimestamp;
    }
  | {
      readonly kind: "InvocationResultRecorded";
      readonly invocationId: InvocationId;
      readonly goalId: GoalId;
      readonly outcome: "confirmed" | "failed_known" | "unknown";
      readonly settledCost?: ResourceAmount;
      readonly evidenceId?: EvidenceId;
      readonly at: UtcTimestamp;
    }
  | {
      readonly kind: "UnknownInvocationReconciled";
      readonly invocationId: InvocationId;
      readonly goalId: GoalId;
      readonly resolution: "executed" | "not_executed";
      readonly settledCost?: ResourceAmount;
      readonly evidenceId?: EvidenceId;
      readonly at: UtcTimestamp;
    }
  | {
      readonly kind: "BudgetOverrunDetected";
      readonly violationId: PolicyViolationId;
      readonly goalId: GoalId;
      readonly invocationId: InvocationId;
      readonly unit: ResourceUnit;
      readonly cap: number;
      readonly totalCommitted: number;
      readonly overrunBy: number;
      readonly at: UtcTimestamp;
    }
  | {
      readonly kind: "PolicyViolationRecorded";
      readonly violationId: PolicyViolationId;
      readonly goalId: GoalId;
      readonly violationKind: PolicyViolationKind;
      readonly sourceRefId: string;
      readonly at: UtcTimestamp;
    }
  | {
      readonly kind: "DeliverablePublished";
      readonly deliverableId: DeliverableId;
      readonly goalId: GoalId;
      readonly submittedBy: PrincipalId;
      readonly at: UtcTimestamp;
    }
  | {
      readonly kind: "AdvisoryReported";
      readonly advisoryId: AdvisoryId;
      readonly goalId: GoalId;
      readonly reportedBy: PrincipalId;
      readonly severity: AdvisorySeverity;
      readonly at: UtcTimestamp;
    }
  | {
      readonly kind: "EvaluationRecorded";
      readonly evaluationId: EvaluationId;
      readonly goalId: GoalId;
      readonly verdict: EvaluationVerdict;
      readonly freshness: MeasurementFreshness;
      readonly guardBreached: boolean;
      readonly closedAsAchieved: boolean;
      readonly at: UtcTimestamp;
    }
  | {
      readonly kind: "GoalCancellationRequested";
      readonly goalId: GoalId;
      readonly nextState: "cancelling" | "closed";
      readonly cancelledInvocationIds: readonly InvocationId[];
      readonly revokedGrantIds: readonly GrantId[];
      readonly unresolvedInvocationIds: readonly InvocationId[];
      readonly heldUnknownReservationIds: readonly ReservationId[];
      readonly at: UtcTimestamp;
    };

export type KernelTransition = {
  readonly nextState: KernelState;
  readonly events: readonly KernelEvent[];
  readonly intents: readonly EffectIntent[];
};

export type KernelCommand =
  | {
      readonly kind: "CreateGoal";
      readonly caller: CallerContext;
      readonly now: UtcTimestamp;
      readonly goalId: GoalId;
      readonly objective: string;
      readonly workspaceScope: string;
      readonly acceptanceRef: string;
      readonly completionPolicy: CompletionPolicy;
      readonly budgets: readonly ResourceAmount[];
      readonly startAsDraft: boolean;
      readonly deadlineAt?: UtcTimestamp;
    }
  | {
      readonly kind: "IssueGrant";
      readonly caller: CallerContext;
      readonly now: UtcTimestamp;
      readonly grantId: GrantId;
      readonly goalId: GoalId;
      readonly principalId: PrincipalId;
      readonly parentGrantId?: GrantId;
      readonly allowedCapabilities: readonly string[];
      readonly allowedScopes: readonly string[];
      readonly allowedEffectClasses: readonly CapabilityEffectClass[];
      readonly expiresAt?: UtcTimestamp;
    }
  | {
      readonly kind: "RevokeGrant";
      readonly caller: CallerContext;
      readonly now: UtcTimestamp;
      readonly grantId: GrantId;
    }
  | {
      readonly kind: "TransitionGoal";
      readonly caller: CallerContext;
      readonly now: UtcTimestamp;
      readonly goalId: GoalId;
      readonly expectedVersion: number;
      readonly toState: "active" | "paused";
      readonly reason?: string;
    }
  | {
      readonly kind: "RequestInvocation";
      readonly caller: CallerContext;
      readonly now: UtcTimestamp;
      readonly invocationId: InvocationId;
      readonly reservationId: ReservationId;
      readonly operationId: OperationId;
      readonly goalId: GoalId;
      readonly grantId: GrantId;
      readonly capabilityName: string;
      readonly capabilityVersion: string;
      readonly resourceScope: string;
      readonly effectClass: CapabilityEffectClass;
      readonly estimatedCost: ResourceAmount;
    }
  | {
      readonly kind: "StartInvocationDispatch";
      readonly caller: CallerContext;
      readonly now: UtcTimestamp;
      readonly invocationId: InvocationId;
    }
  | {
      readonly kind: "RecordInvocationResult";
      readonly caller: CallerContext;
      readonly now: UtcTimestamp;
      readonly invocationId: InvocationId;
      readonly outcome: "confirmed" | "failed_known" | "unknown";
      readonly actualCost?: ResourceAmount;
      readonly receiptHash?: string;
      readonly errorCode?: string;
      readonly evidence?: {
        readonly evidenceId: EvidenceId;
        readonly sourceKind: EvidenceRecord["sourceKind"];
        readonly contentHash: string;
        readonly observedAt: UtcTimestamp;
      };
    }
  | {
      readonly kind: "ReconcileUnknownInvocation";
      readonly caller: CallerContext;
      readonly now: UtcTimestamp;
      readonly invocationId: InvocationId;
      readonly resolution: "executed" | "not_executed";
      readonly actualCost?: ResourceAmount;
      readonly receiptHash?: string;
      readonly evidence?: {
        readonly evidenceId: EvidenceId;
        readonly sourceKind: EvidenceRecord["sourceKind"];
        readonly contentHash: string;
        readonly observedAt: UtcTimestamp;
      };
    }
  | {
      readonly kind: "PublishDeliverable";
      readonly caller: CallerContext;
      readonly now: UtcTimestamp;
      readonly deliverableId: DeliverableId;
      readonly goalId: GoalId;
      readonly artifactHash: string;
      readonly evidenceIds: readonly EvidenceId[];
    }
  | {
      readonly kind: "ReportAdvisory";
      readonly caller: CallerContext;
      readonly now: UtcTimestamp;
      readonly advisoryId: AdvisoryId;
      readonly goalId: GoalId;
      readonly severity: AdvisorySeverity;
      readonly summary: string;
      readonly evidenceIds: readonly EvidenceId[];
    }
  | {
      readonly kind: "RecordEvaluation";
      readonly caller: CallerContext;
      readonly now: UtcTimestamp;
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
    }
  | {
      readonly kind: "CloseGoal";
      readonly caller: CallerContext;
      readonly now: UtcTimestamp;
      readonly goalId: GoalId;
      readonly expectedVersion: number;
      readonly outcome: Extract<GoalOutcome, "partially_achieved" | "failed">;
      readonly reason: string;
    }
  | {
      readonly kind: "CancelGoal";
      readonly caller: CallerContext;
      readonly now: UtcTimestamp;
      readonly goalId: GoalId;
      readonly expectedVersion: number;
      readonly reason?: string;
    };
