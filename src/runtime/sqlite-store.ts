import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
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
  InvocationState,
  MeasurementFreshness,
  PolicyViolationKind,
  PolicyViolationRecord,
  PrincipalKind,
  ReservationRecord,
  ReservationState,
  Result,
} from "../core/types.js";
import { operationKey } from "../kernel/state.js";
import { transition } from "../kernel/transition.js";
import type {
  BudgetEntry,
  EffectIntent,
  KernelCommand,
  KernelEvent,
  KernelState,
  KernelTransition,
} from "../kernel/types.js";
import { applySqliteMigrations, getAppliedMigrationVersions } from "./sqlite-migrations.js";
import type { OperationalStore, SemanticOperationBinding } from "./store.js";
import type { DeniedRequestRecord, InvocationTraceRecord } from "./types.js";

export type SqliteOperationalStore = OperationalStore & {
  readonly dbPath: string;
  readonly db: DatabaseSync;
  readonly getAppliedMigrations: () => readonly number[];
  readonly backupTo: (destPath: string) => Promise<void>;
  readonly close: () => void;
};

export type OpenSqliteOperationalStoreOptions = {
  readonly dbPath: string;
  readonly nowIso?: () => string;
};

function loadKernelStateFromDb(db: DatabaseSync): KernelState {
  const goals = new Map<GoalId, GoalRecord>();
  for (const row of db.prepare("SELECT * FROM goals").all() as Record<string, unknown>[]) {
    const goalId = row.goal_id as GoalId;
    goals.set(goalId, {
      goalId,
      contractVersion: Number(row.contract_version),
      lifecycleState: row.lifecycle_state as GoalLifecycleState,
      ...(row.outcome !== null ? { outcome: row.outcome as GoalOutcome } : {}),
      ...(row.outcome_reason !== null ? { outcomeReason: String(row.outcome_reason) } : {}),
      version: Number(row.version),
      createdAt: row.created_at as UtcTimestamp,
      updatedAt: row.updated_at as UtcTimestamp,
    });
  }

  const contracts = new Map<string, GoalContract>();
  for (const row of db.prepare("SELECT * FROM contracts").all() as Record<string, unknown>[]) {
    contracts.set(String(row.contract_key), {
      goalId: row.goal_id as GoalId,
      contractVersion: Number(row.contract_version),
      objective: String(row.objective),
      workspaceScope: String(row.workspace_scope),
      acceptanceRef: String(row.acceptance_ref),
      completionPolicy: row.completion_policy as CompletionPolicy,
      budgets: JSON.parse(String(row.budgets_json)) as readonly ResourceAmount[],
      ...(row.deadline_at !== null ? { deadlineAt: row.deadline_at as UtcTimestamp } : {}),
      createdBy: row.created_by as PrincipalId,
      createdAt: row.created_at as UtcTimestamp,
    });
  }

  const grants = new Map<GrantId, Grant>();
  for (const row of db.prepare("SELECT * FROM grants").all() as Record<string, unknown>[]) {
    const grantId = row.grant_id as GrantId;
    grants.set(grantId, {
      grantId,
      goalId: row.goal_id as GoalId,
      principalId: row.principal_id as PrincipalId,
      ...(row.parent_grant_id !== null ? { parentGrantId: row.parent_grant_id as GrantId } : {}),
      allowedCapabilities: JSON.parse(String(row.allowed_capabilities_json)) as readonly string[],
      allowedScopes: JSON.parse(String(row.allowed_scopes_json)) as readonly string[],
      allowedEffectClasses: JSON.parse(
        String(row.allowed_effect_classes_json),
      ) as readonly CapabilityEffectClass[],
      revoked: Number(row.revoked) !== 0,
      ...(row.expires_at !== null ? { expiresAt: row.expires_at as UtcTimestamp } : {}),
    });
  }

  const invocations = new Map<InvocationId, InvocationRecord>();
  const invocationsByOperationKey = new Map<string, InvocationId>();
  for (const row of db.prepare("SELECT * FROM invocations").all() as Record<string, unknown>[]) {
    const invocationId = row.invocation_id as InvocationId;
    invocations.set(invocationId, {
      invocationId,
      operationId: row.operation_id as OperationId,
      goalId: row.goal_id as GoalId,
      principalId: row.principal_id as PrincipalId,
      grantId: row.grant_id as GrantId,
      capabilityName: String(row.capability_name),
      capabilityVersion: String(row.capability_version),
      effectClass: row.effect_class as CapabilityEffectClass,
      state: row.state as InvocationState,
      ...(row.reservation_id !== null
        ? { reservationId: row.reservation_id as ReservationId }
        : {}),
      ...(row.receipt_hash !== null ? { receiptHash: String(row.receipt_hash) } : {}),
      ...(row.error_code !== null ? { errorCode: String(row.error_code) } : {}),
      createdAt: row.created_at as UtcTimestamp,
      updatedAt: row.updated_at as UtcTimestamp,
    });
    invocationsByOperationKey.set(String(row.operation_key), invocationId);
  }

  const reservations = new Map<ReservationId, ReservationRecord>();
  for (const row of db.prepare("SELECT * FROM reservations").all() as Record<string, unknown>[]) {
    const reservationId = row.reservation_id as ReservationId;
    reservations.set(reservationId, {
      reservationId,
      goalId: row.goal_id as GoalId,
      invocationId: row.invocation_id as InvocationId,
      reserved: {
        unit: row.reserved_unit as ResourceUnit,
        value: Number(row.reserved_value),
      },
      ...(row.settled_unit !== null && row.settled_value !== null
        ? {
            settled: {
              unit: row.settled_unit as ResourceUnit,
              value: Number(row.settled_value),
            },
          }
        : {}),
      state: row.state as ReservationState,
      createdAt: row.created_at as UtcTimestamp,
      updatedAt: row.updated_at as UtcTimestamp,
    });
  }

  const budgetLedger = new Map<string, BudgetEntry>();
  for (const row of db.prepare("SELECT * FROM budget_ledger").all() as Record<string, unknown>[]) {
    budgetLedger.set(String(row.budget_key), {
      goalId: row.goal_id as GoalId,
      unit: row.unit as ResourceUnit,
      cap: Number(row.cap),
      reserved: Number(row.reserved),
      settled: Number(row.settled),
      heldUnknown: Number(row.held_unknown),
      overrun: Number(row.overrun),
    });
  }

  const evidences = new Map<EvidenceId, EvidenceRecord>();
  for (const row of db.prepare("SELECT * FROM evidences").all() as Record<string, unknown>[]) {
    const evidenceId = row.evidence_id as EvidenceId;
    evidences.set(evidenceId, {
      evidenceId,
      goalId: row.goal_id as GoalId,
      ...(row.invocation_id !== null ? { invocationId: row.invocation_id as InvocationId } : {}),
      sourceKind: row.source_kind as EvidenceRecord["sourceKind"],
      contentHash: String(row.content_hash),
      observedAt: row.observed_at as UtcTimestamp,
      learnedAt: row.learned_at as UtcTimestamp,
    });
  }

  const deliverables = new Map<DeliverableId, DeliverableRecord>();
  for (const row of db.prepare("SELECT * FROM deliverables").all() as Record<string, unknown>[]) {
    const deliverableId = row.deliverable_id as DeliverableId;
    deliverables.set(deliverableId, {
      deliverableId,
      goalId: row.goal_id as GoalId,
      submittedBy: row.submitted_by as PrincipalId,
      artifactHash: String(row.artifact_hash),
      evidenceIds: JSON.parse(String(row.evidence_ids_json)) as readonly EvidenceId[],
      submittedAt: row.submitted_at as UtcTimestamp,
    });
  }

  const evaluations = new Map<EvaluationId, EvaluationRecord>();
  for (const row of db.prepare("SELECT * FROM evaluations ORDER BY seq ASC").all() as Record<
    string,
    unknown
  >[]) {
    const evaluationId = row.evaluation_id as EvaluationId;
    evaluations.set(evaluationId, {
      evaluationId,
      goalId: row.goal_id as GoalId,
      contractVersion: Number(row.contract_version),
      evaluatorPrincipalId: row.evaluator_principal_id as PrincipalId,
      evaluatorPrincipalKind: row.evaluator_principal_kind as Extract<
        PrincipalKind,
        "evaluator" | "human_owner"
      >,
      verdict: row.verdict as EvaluationVerdict,
      freshness: row.freshness as MeasurementFreshness,
      guardBreached: Number(row.guard_breached) !== 0,
      evidenceIds: JSON.parse(String(row.evidence_ids_json)) as readonly EvidenceId[],
      ...(row.resolves_violation_ids_json !== null
        ? {
            resolvesViolationIds: JSON.parse(
              String(row.resolves_violation_ids_json),
            ) as readonly PolicyViolationId[],
          }
        : {}),
      ...(row.score !== null ? { score: Number(row.score) } : {}),
      ...(row.max_score !== null ? { maxScore: Number(row.max_score) } : {}),
      summary: String(row.summary),
      observedAt: row.observed_at as UtcTimestamp,
      recordedAt: row.recorded_at as UtcTimestamp,
    });
  }

  const advisories = new Map<AdvisoryId, AgentAdvisoryRecord>();
  for (const row of db.prepare("SELECT * FROM advisories ORDER BY seq ASC").all() as Record<
    string,
    unknown
  >[]) {
    const advisoryId = row.advisory_id as AdvisoryId;
    advisories.set(advisoryId, {
      advisoryId,
      goalId: row.goal_id as GoalId,
      reportedBy: row.reported_by as PrincipalId,
      severity: row.severity as AdvisorySeverity,
      summary: String(row.summary),
      evidenceIds: JSON.parse(String(row.evidence_ids_json)) as readonly EvidenceId[],
      reportedAt: row.reported_at as UtcTimestamp,
    });
  }

  const policyViolations = new Map<PolicyViolationId, PolicyViolationRecord>();
  for (const row of db.prepare("SELECT * FROM policy_violations ORDER BY seq ASC").all() as Record<
    string,
    unknown
  >[]) {
    const violationId = row.violation_id as PolicyViolationId;
    policyViolations.set(violationId, {
      violationId,
      goalId: row.goal_id as GoalId,
      kind: row.kind as PolicyViolationKind,
      sourceRefId: String(row.source_ref_id),
      summary: String(row.summary),
      resolved: Number(row.resolved) !== 0,
      ...(row.resolved_by_evaluation_id !== null
        ? { resolvedByEvaluationId: row.resolved_by_evaluation_id as EvaluationId }
        : {}),
      detectedAt: row.detected_at as UtcTimestamp,
      ...(row.resolved_at !== null ? { resolvedAt: row.resolved_at as UtcTimestamp } : {}),
    });
  }

  return {
    goals,
    contracts,
    grants,
    invocations,
    invocationsByOperationKey,
    reservations,
    budgetLedger,
    evidences,
    deliverables,
    evaluations,
    advisories,
    policyViolations,
  };
}

function rowToIntent(row: Record<string, unknown>): EffectIntent {
  return {
    intentId: row.invocation_id as InvocationId,
    operationId: row.operation_id as OperationId,
    goalId: row.goal_id as GoalId,
    principalId: row.principal_id as PrincipalId,
    grantId: row.grant_id as GrantId,
    reservationId: row.reservation_id as ReservationId,
    capabilityName: String(row.capability_name),
    capabilityVersion: String(row.capability_version),
    resourceScope: String(row.resource_scope),
    effectClass: row.effect_class as CapabilityEffectClass,
    reservedCost: {
      unit: row.reserved_unit as ResourceUnit,
      value: Number(row.reserved_value),
    },
    createdAt: row.created_at as UtcTimestamp,
  };
}

function rowToBinding(row: Record<string, unknown>): SemanticOperationBinding {
  return {
    goalId: row.goal_id as GoalId,
    principalId: row.principal_id as PrincipalId,
    grantId: row.grant_id as GrantId,
    operationId: row.operation_id as OperationId,
    invocationId: row.invocation_id as InvocationId,
    capabilityId: String(row.capability_id),
    capabilityVersion: String(row.capability_version),
    normalizedInput: JSON.parse(String(row.normalized_input_json)) as unknown,
    inputFingerprint: String(row.input_fingerprint),
    resourceScope: String(row.resource_scope),
  };
}

export function openSqliteOperationalStore(
  options: OpenSqliteOperationalStoreOptions,
): SqliteOperationalStore {
  if (options.dbPath !== ":memory:") {
    mkdirSync(dirname(options.dbPath), { recursive: true });
  }

  const db = new DatabaseSync(options.dbPath);
  if (options.dbPath !== ":memory:") {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = FULL;");
  }
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");

  applySqliteMigrations(db, options.nowIso);

  let currentState: KernelState = loadKernelStateFromDb(db);
  let inTransaction = false;
  let queueTail: Promise<void> = Promise.resolve();

  // Prepared statements for delta persistence of authoritative operational tables.
  const upsertGoal = db.prepare(`
    INSERT INTO goals (
      goal_id, contract_version, lifecycle_state, outcome, outcome_reason, version, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(goal_id) DO UPDATE SET
      contract_version = excluded.contract_version,
      lifecycle_state = excluded.lifecycle_state,
      outcome = excluded.outcome,
      outcome_reason = excluded.outcome_reason,
      version = excluded.version,
      updated_at = excluded.updated_at
  `);

  const upsertContract = db.prepare(`
    INSERT INTO contracts (
      contract_key, goal_id, contract_version, objective, workspace_scope, acceptance_ref,
      completion_policy, budgets_json, deadline_at, created_by, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(contract_key) DO UPDATE SET
      objective = excluded.objective,
      workspace_scope = excluded.workspace_scope,
      acceptance_ref = excluded.acceptance_ref,
      completion_policy = excluded.completion_policy,
      budgets_json = excluded.budgets_json,
      deadline_at = excluded.deadline_at
  `);

  const upsertGrant = db.prepare(`
    INSERT INTO grants (
      grant_id, goal_id, principal_id, parent_grant_id, allowed_capabilities_json,
      allowed_scopes_json, allowed_effect_classes_json, revoked, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(grant_id) DO UPDATE SET
      revoked = excluded.revoked,
      expires_at = excluded.expires_at
  `);

  const upsertInvocation = db.prepare(`
    INSERT INTO invocations (
      invocation_id, operation_key, operation_id, goal_id, principal_id, grant_id,
      capability_name, capability_version, effect_class, state, reservation_id,
      receipt_hash, error_code, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(invocation_id) DO UPDATE SET
      state = excluded.state,
      reservation_id = excluded.reservation_id,
      receipt_hash = excluded.receipt_hash,
      error_code = excluded.error_code,
      updated_at = excluded.updated_at
  `);

  const upsertReservation = db.prepare(`
    INSERT INTO reservations (
      reservation_id, goal_id, invocation_id, reserved_unit, reserved_value,
      settled_unit, settled_value, state, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(reservation_id) DO UPDATE SET
      settled_unit = excluded.settled_unit,
      settled_value = excluded.settled_value,
      state = excluded.state,
      updated_at = excluded.updated_at
  `);

  const upsertBudget = db.prepare(`
    INSERT INTO budget_ledger (
      budget_key, goal_id, unit, cap, reserved, settled, held_unknown, overrun
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(budget_key) DO UPDATE SET
      cap = excluded.cap,
      reserved = excluded.reserved,
      settled = excluded.settled,
      held_unknown = excluded.held_unknown,
      overrun = excluded.overrun
  `);

  const upsertEvidence = db.prepare(`
    INSERT INTO evidences (
      evidence_id, goal_id, invocation_id, source_kind, content_hash, observed_at, learned_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(evidence_id) DO NOTHING
  `);

  const upsertDeliverable = db.prepare(`
    INSERT INTO deliverables (
      deliverable_id, goal_id, submitted_by, artifact_hash, evidence_ids_json, submitted_at
    ) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(deliverable_id) DO NOTHING
  `);

  const upsertEvaluation = db.prepare(`
    INSERT INTO evaluations (
      evaluation_id, goal_id, contract_version, evaluator_principal_id, evaluator_principal_kind,
      verdict, freshness, guard_breached, evidence_ids_json, resolves_violation_ids_json,
      score, max_score, summary, observed_at, recorded_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(evaluation_id) DO NOTHING
  `);

  const upsertAdvisory = db.prepare(`
    INSERT INTO advisories (
      advisory_id, goal_id, reported_by, severity, summary, evidence_ids_json, reported_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(advisory_id) DO NOTHING
  `);

  const upsertViolation = db.prepare(`
    INSERT INTO policy_violations (
      violation_id, goal_id, kind, source_ref_id, summary, resolved,
      resolved_by_evaluation_id, detected_at, resolved_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(violation_id) DO UPDATE SET
      resolved = excluded.resolved,
      resolved_by_evaluation_id = excluded.resolved_by_evaluation_id,
      resolved_at = excluded.resolved_at
  `);

  const insertIntent = db.prepare(`
    INSERT INTO accepted_intents (
      invocation_id, operation_id, goal_id, principal_id, grant_id, reservation_id,
      capability_name, capability_version, resource_scope, effect_class,
      reserved_unit, reserved_value, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(invocation_id) DO NOTHING
  `);

  const insertEvent = db.prepare(`
    INSERT INTO events (goal_id, kind, event_json, at) VALUES (?, ?, ?, ?)
  `);

  const upsertBinding = db.prepare(`
    INSERT INTO operation_bindings (
      op_key, invocation_id, goal_id, principal_id, grant_id, operation_id,
      capability_id, capability_version, normalized_input_json, input_fingerprint, resource_scope
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(op_key) DO NOTHING
  `);

  const upsertTrace = db.prepare(`
    INSERT INTO invocation_traces (invocation_id, goal_id, principal_id, trace_json, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(invocation_id) DO UPDATE SET
      trace_json = excluded.trace_json,
      updated_at = excluded.updated_at
  `);

  const insertDenied = db.prepare(`
    INSERT INTO denied_requests (goal_id, principal_id, record_json, at) VALUES (?, ?, ?, ?)
  `);

  function persistDelta(
    prev: KernelState,
    next: KernelState,
    events: readonly KernelEvent[],
    intents: readonly EffectIntent[],
  ): void {
    for (const [k, v] of next.goals) {
      if (prev.goals.get(k) !== v) {
        upsertGoal.run(
          v.goalId,
          v.contractVersion,
          v.lifecycleState,
          v.outcome ?? null,
          v.outcomeReason ?? null,
          v.version,
          v.createdAt,
          v.updatedAt,
        );
      }
    }
    for (const [k, v] of next.contracts) {
      if (prev.contracts.get(k) !== v) {
        upsertContract.run(
          k,
          v.goalId,
          v.contractVersion,
          v.objective,
          v.workspaceScope,
          v.acceptanceRef,
          v.completionPolicy,
          JSON.stringify(v.budgets),
          v.deadlineAt ?? null,
          v.createdBy,
          v.createdAt,
        );
      }
    }
    for (const [k, v] of next.grants) {
      if (prev.grants.get(k) !== v) {
        upsertGrant.run(
          v.grantId,
          v.goalId,
          v.principalId,
          v.parentGrantId ?? null,
          JSON.stringify(v.allowedCapabilities),
          JSON.stringify(v.allowedScopes),
          JSON.stringify(v.allowedEffectClasses),
          v.revoked ? 1 : 0,
          v.expiresAt ?? null,
        );
      }
    }
    for (const [k, v] of next.invocations) {
      if (prev.invocations.get(k) !== v) {
        upsertInvocation.run(
          v.invocationId,
          operationKey(v.goalId, v.operationId),
          v.operationId,
          v.goalId,
          v.principalId,
          v.grantId,
          v.capabilityName,
          v.capabilityVersion,
          v.effectClass,
          v.state,
          v.reservationId ?? null,
          v.receiptHash ?? null,
          v.errorCode ?? null,
          v.createdAt,
          v.updatedAt,
        );
      }
    }
    for (const [k, v] of next.reservations) {
      if (prev.reservations.get(k) !== v) {
        upsertReservation.run(
          v.reservationId,
          v.goalId,
          v.invocationId,
          v.reserved.unit,
          v.reserved.value,
          v.settled ? v.settled.unit : null,
          v.settled ? v.settled.value : null,
          v.state,
          v.createdAt,
          v.updatedAt,
        );
      }
    }
    for (const [k, v] of next.budgetLedger) {
      if (prev.budgetLedger.get(k) !== v) {
        upsertBudget.run(
          k,
          v.goalId,
          v.unit,
          v.cap,
          v.reserved,
          v.settled,
          v.heldUnknown,
          v.overrun,
        );
      }
    }
    for (const [k, v] of next.evidences) {
      if (prev.evidences.get(k) !== v) {
        upsertEvidence.run(
          v.evidenceId,
          v.goalId,
          v.invocationId ?? null,
          v.sourceKind,
          v.contentHash,
          v.observedAt,
          v.learnedAt,
        );
      }
    }
    for (const [k, v] of next.deliverables) {
      if (prev.deliverables.get(k) !== v) {
        upsertDeliverable.run(
          v.deliverableId,
          v.goalId,
          v.submittedBy,
          v.artifactHash,
          JSON.stringify(v.evidenceIds),
          v.submittedAt,
        );
      }
    }
    for (const [k, v] of next.evaluations) {
      if (prev.evaluations.get(k) !== v) {
        upsertEvaluation.run(
          v.evaluationId,
          v.goalId,
          v.contractVersion,
          v.evaluatorPrincipalId,
          v.evaluatorPrincipalKind,
          v.verdict,
          v.freshness,
          v.guardBreached ? 1 : 0,
          JSON.stringify(v.evidenceIds),
          v.resolvesViolationIds ? JSON.stringify(v.resolvesViolationIds) : null,
          v.score ?? null,
          v.maxScore ?? null,
          v.summary,
          v.observedAt,
          v.recordedAt,
        );
      }
    }
    for (const [k, v] of next.advisories) {
      if (prev.advisories.get(k) !== v) {
        upsertAdvisory.run(
          v.advisoryId,
          v.goalId,
          v.reportedBy,
          v.severity,
          v.summary,
          JSON.stringify(v.evidenceIds),
          v.reportedAt,
        );
      }
    }
    for (const [k, v] of next.policyViolations) {
      if (prev.policyViolations.get(k) !== v) {
        upsertViolation.run(
          v.violationId,
          v.goalId,
          v.kind,
          v.sourceRefId,
          v.summary,
          v.resolved ? 1 : 0,
          v.resolvedByEvaluationId ?? null,
          v.detectedAt,
          v.resolvedAt ?? null,
        );
      }
    }
    for (const intent of intents) {
      insertIntent.run(
        intent.intentId,
        intent.operationId,
        intent.goalId,
        intent.principalId,
        intent.grantId,
        intent.reservationId,
        intent.capabilityName,
        intent.capabilityVersion,
        intent.resourceScope,
        intent.effectClass,
        intent.reservedCost.unit,
        intent.reservedCost.value,
        intent.createdAt,
      );
    }
    for (const ev of events) {
      insertEvent.run(ev.goalId, ev.kind, JSON.stringify(ev), ev.at);
    }
  }

  function withImmediateTx<T>(fn: () => T): T {
    if (inTransaction) {
      return fn();
    }
    db.exec("BEGIN IMMEDIATE");
    inTransaction = true;
    try {
      // Reload fresh state at transaction boundary so cross-process writes are visible.
      currentState = loadKernelStateFromDb(db);
      const result = fn();
      db.exec("COMMIT");
      inTransaction = false;
      return result;
    } catch (err) {
      inTransaction = false;
      try {
        db.exec("ROLLBACK");
      } catch {
        // SQLite may already have rolled back on I/O failure.
      }
      currentState = loadKernelStateFromDb(db);
      throw err;
    }
  }

  function applyCommand(command: KernelCommand): Result<KernelTransition> {
    return withImmediateTx(() => {
      const prevState = currentState;
      const result = transition(prevState, command);
      if (!result.ok) {
        return result;
      }
      persistDelta(prevState, result.value.nextState, result.value.events, result.value.intents);
      currentState = result.value.nextState;
      return result;
    });
  }

  function runSerialized<T>(work: () => T): Promise<T> {
    const run = queueTail.then(() => withImmediateTx(work));
    queueTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function getState(): Readonly<KernelState> {
    if (!inTransaction) {
      currentState = loadKernelStateFromDb(db);
    }
    return currentState;
  }

  function getEvents(): readonly KernelEvent[] {
    const rows = db.prepare("SELECT event_json FROM events ORDER BY seq ASC").all() as {
      readonly event_json: string;
    }[];
    return rows.map((row) => JSON.parse(row.event_json) as KernelEvent);
  }

  function getAcceptedIntent(invocationId: InvocationId): EffectIntent | undefined {
    const row = db
      .prepare("SELECT * FROM accepted_intents WHERE invocation_id = ?")
      .get(invocationId) as Record<string, unknown> | undefined;
    return row ? rowToIntent(row) : undefined;
  }

  function listAcceptedIntents(goalId?: GoalId): readonly EffectIntent[] {
    const rows = (
      goalId
        ? db.prepare("SELECT * FROM accepted_intents WHERE goal_id = ?").all(goalId)
        : db.prepare("SELECT * FROM accepted_intents").all()
    ) as Record<string, unknown>[];
    return rows.map(rowToIntent);
  }

  function getOperationBindingByKey(opKey: string): SemanticOperationBinding | undefined {
    const row = db.prepare("SELECT * FROM operation_bindings WHERE op_key = ?").get(opKey) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToBinding(row) : undefined;
  }

  function getOperationBindingByInvocationId(
    invocationId: InvocationId,
  ): SemanticOperationBinding | undefined {
    const row = db
      .prepare("SELECT * FROM operation_bindings WHERE invocation_id = ?")
      .get(invocationId) as Record<string, unknown> | undefined;
    return row ? rowToBinding(row) : undefined;
  }

  function saveOperationBinding(opKey: string, binding: SemanticOperationBinding): void {
    withImmediateTx(() => {
      upsertBinding.run(
        opKey,
        binding.invocationId,
        binding.goalId,
        binding.principalId,
        binding.grantId,
        binding.operationId,
        binding.capabilityId,
        binding.capabilityVersion,
        JSON.stringify(binding.normalizedInput),
        binding.inputFingerprint,
        binding.resourceScope,
      );
    });
  }

  function getInvocationTrace(invocationId: InvocationId): InvocationTraceRecord | undefined {
    const row = db
      .prepare("SELECT trace_json FROM invocation_traces WHERE invocation_id = ?")
      .get(invocationId) as { readonly trace_json: string } | undefined;
    return row ? (JSON.parse(row.trace_json) as InvocationTraceRecord) : undefined;
  }

  function saveInvocationTrace(trace: InvocationTraceRecord): void {
    withImmediateTx(() => {
      upsertTrace.run(
        trace.invocationId,
        trace.goalId,
        trace.principalId,
        JSON.stringify(trace),
        trace.dispatchStartedAt ?? trace.authorizedAt,
      );
    });
  }

  function listInvocationTraces(goalId?: GoalId): readonly InvocationTraceRecord[] {
    const rows = (
      goalId
        ? db.prepare("SELECT trace_json FROM invocation_traces WHERE goal_id = ?").all(goalId)
        : db.prepare("SELECT trace_json FROM invocation_traces").all()
    ) as { readonly trace_json: string }[];
    return rows.map((row) => JSON.parse(row.trace_json) as InvocationTraceRecord);
  }

  function recordDeniedRequest(record: DeniedRequestRecord): void {
    withImmediateTx(() => {
      insertDenied.run(record.goalId, record.principalId, JSON.stringify(record), record.at);
    });
  }

  function listDeniedRequests(goalId?: GoalId): readonly DeniedRequestRecord[] {
    const rows = (
      goalId
        ? db
            .prepare("SELECT record_json FROM denied_requests WHERE goal_id = ? ORDER BY seq ASC")
            .all(goalId)
        : db.prepare("SELECT record_json FROM denied_requests ORDER BY seq ASC").all()
    ) as { readonly record_json: string }[];
    return rows.map((row) => JSON.parse(row.record_json) as DeniedRequestRecord);
  }

  function nextSequence(counterName: string): number {
    return withImmediateTx(() => {
      const row = db
        .prepare("SELECT value FROM runtime_counters WHERE name = ?")
        .get(counterName) as { readonly value: number } | undefined;
      const next = (row ? Number(row.value) : 0) + 1;
      db.prepare(
        "INSERT INTO runtime_counters (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value",
      ).run(counterName, next);
      return next;
    });
  }

  async function backupTo(destPath: string): Promise<void> {
    mkdirSync(dirname(destPath), { recursive: true });
    // Run outside an open transaction because SQLite forbids VACUUM INTO inside a transaction,
    // while still serializing via queueTail so no in-process write overlaps.
    const run = queueTail.then(() => {
      db.prepare("VACUUM INTO ?").run(destPath);
    });
    queueTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function close(): void {
    db.close();
  }

  return {
    dbPath: options.dbPath,
    db,
    getState,
    getEvents,
    getAcceptedIntent,
    listAcceptedIntents,
    applyCommand,
    runSerialized,
    getOperationBindingByKey,
    getOperationBindingByInvocationId,
    saveOperationBinding,
    getInvocationTrace,
    saveInvocationTrace,
    listInvocationTraces,
    recordDeniedRequest,
    listDeniedRequests,
    nextSequence,
    getAppliedMigrations: () => getAppliedMigrationVersions(db),
    backupTo,
    close,
  };
}
