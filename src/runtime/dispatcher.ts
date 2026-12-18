import { type ResourceAmount, createResourceAmount } from "../core/amounts.js";
import {
  type EvidenceId,
  type InvocationId,
  type UtcTimestamp,
  compareUtcTimestamps,
  parseEvidenceId,
} from "../core/ids.js";
import type { CallerContext } from "../core/types.js";
import { isGrantActive } from "../kernel/state.js";
import type { CapabilityGateway } from "./gateway.js";
import type { CapabilityRegistry } from "./registry.js";
import type { OperationalStore } from "./store.js";
import type {
  AdapterDispatchContext,
  CostObservation,
  EffectObservation,
  GatewayResult,
  InvocationTraceRecord,
  ReconciliationObservation,
} from "./types.js";

function isScopePermitted(requested: string, allowedScopes: readonly string[]): boolean {
  if (!requested || requested.includes("..")) return false;
  const cleanReq = requested.replace(/\/+$/, "");
  return allowedScopes.some((allowed) => {
    if (allowed === "*") return true;
    const cleanAllowed = allowed.replace(/\/+$/, "");
    return cleanReq === cleanAllowed || cleanReq.startsWith(`${cleanAllowed}/`);
  });
}

function extractSettledAmount(
  cost: CostObservation,
  expectedUnit: ResourceAmount["unit"],
): ResourceAmount | undefined {
  if (cost.kind !== "known" || cost.actual.length !== 1) {
    return undefined;
  }
  const candidate = cost.actual[0];
  if (!candidate) return undefined;
  const validated = createResourceAmount(candidate.unit, candidate.value);
  if (!validated.ok || validated.value.unit !== expectedUnit) {
    return undefined;
  }
  return validated.value;
}

export type DispatchOutcome = {
  readonly invocationId: InvocationId;
  readonly outcome: "confirmed" | "failed_known" | "unknown";
  readonly outputValid: boolean;
  readonly validatedOutput?: unknown;
  readonly outputValidationError?: string;
  readonly trace: InvocationTraceRecord;
};

export type ReconcileOutcome = {
  readonly invocationId: InvocationId;
  readonly resolved: boolean;
  readonly status: "executed" | "not_executed" | "still_unknown";
  readonly trace: InvocationTraceRecord;
};

export type TrustedDispatcher = {
  readonly dispatchInvocation: (
    invocationId: InvocationId,
  ) => Promise<GatewayResult<DispatchOutcome>>;
  readonly reconcileInvocation: (
    invocationId: InvocationId,
    options?: { readonly caller?: CallerContext },
  ) => Promise<GatewayResult<ReconcileOutcome>>;
};

export type CreateTrustedDispatcherOptions = {
  readonly store: OperationalStore;
  readonly registry: CapabilityRegistry;
  readonly gateway: CapabilityGateway;
  readonly executorCaller: CallerContext;
  readonly clock: () => UtcTimestamp;
  readonly nextEvidenceId?: () => EvidenceId;
};

export function createTrustedDispatcher(
  options: CreateTrustedDispatcherOptions,
): TrustedDispatcher {
  const { store, registry, gateway, executorCaller, clock } = options;
  if (executorCaller.principalKind !== "executor") {
    throw new Error(
      `TrustedDispatcher requires executor principalKind; got "${executorCaller.principalKind}".`,
    );
  }

  const nextEvidenceId =
    options.nextEvidenceId ??
    (() => {
      const evSeq = store.nextSequence("dispatcher_evidence");
      const id = parseEvidenceId(`ev-disp-${evSeq}`);
      if (!id) throw new Error("Failed to generate valid evidenceId.");
      return id;
    });

  async function dispatchInvocation(
    invocationId: InvocationId,
  ): Promise<GatewayResult<DispatchOutcome>> {
    // Linearization point: final authorization recheck + exclusive StartInvocationDispatch claim
    // happen atomically inside the serialized mutation boundary before any adapter I/O runs.
    const claimed = await store.runSerialized(() => {
      const intent = store.getAcceptedIntent(invocationId);
      const binding = gateway.internal.getBindingByInvocationId(invocationId);
      if (!intent || !binding) {
        return {
          ok: false as const,
          error: {
            code: "NOT_FOUND" as const,
            message: `Accepted intent or binding missing for invocation "${invocationId}".`,
          },
        };
      }

      const resolvedDef = registry.resolve(intent.capabilityName, intent.capabilityVersion);
      if (!resolvedDef.ok) {
        return resolvedDef;
      }

      const now = clock();
      const state = store.getState();
      const grant = state.grants.get(intent.grantId);
      if (!grant || !isGrantActive(grant, now)) {
        return {
          ok: false as const,
          error: {
            code: "GRANT_INVALID" as const,
            message: `Grant "${intent.grantId}" is revoked or expired at dispatch time.`,
          },
        };
      }
      if (!isScopePermitted(intent.resourceScope, grant.allowedScopes)) {
        return {
          ok: false as const,
          error: {
            code: "SCOPE_DENIED" as const,
            message: `Resource scope "${intent.resourceScope}" is no longer permitted at dispatch time.`,
          },
        };
      }

      const startResult = store.applyCommand({
        kind: "StartInvocationDispatch",
        caller: executorCaller,
        now,
        invocationId,
      });
      if (!startResult.ok) {
        return { ok: false as const, error: startResult.error };
      }

      gateway.internal.updateTraceRecord(invocationId, (cur) => ({
        ...cur,
        dispatchStartedAt: now,
      }));

      return {
        ok: true as const,
        value: { def: resolvedDef.value, intent, binding, dispatchStartedAt: now },
      };
    });

    if (!claimed.ok) {
      return claimed;
    }

    const { def, intent, binding, dispatchStartedAt } = claimed.value;
    const dispatchCtx: AdapterDispatchContext = {
      invocationId,
      operationId: intent.operationId,
      goalId: intent.goalId,
      capabilityId: def.id,
      capabilityVersion: def.version,
      resourceScope: intent.resourceScope,
      idempotencyKey: `${intent.goalId}:${intent.operationId}`,
      now: dispatchStartedAt,
    };

    // External adapter I/O runs STRICTLY OUTSIDE the serialized mutation lock.
    let observation: EffectObservation;
    try {
      observation = await def.implementation.execute(binding.normalizedInput, dispatchCtx);
    } catch {
      // Conservative classification: an exception after dispatch is NOT proof of non-execution!
      observation = {
        kind: "unknown",
        reason: "ADAPTER_EXCEPTION_AFTER_DISPATCH",
        cost: { kind: "unknown" },
      };
    }

    // Validate output (for confirmed effects) without erasing a confirmed external effect!
    let outputValid = false;
    let validatedOutput: unknown;
    let outputValidationError: string | undefined;
    if (observation.kind === "confirmed") {
      const check = def.validateOutput(observation.output);
      if (check.ok) {
        outputValid = true;
        validatedOutput = check.value;
      } else {
        outputValid = false;
        outputValidationError = check.message;
      }
    }

    // Record authoritative observation and cost settlement atomically in the kernel.
    return store.runSerialized<GatewayResult<DispatchOutcome>>(() => {
      const resultNow = clock();
      const settledCost = extractSettledAmount(observation.cost, intent.reservedCost.unit);

      if (observation.kind === "confirmed") {
        const evidenceId = nextEvidenceId();
        const observedAt =
          compareUtcTimestamps(observation.receipt.observedAt, resultNow) <= 0
            ? observation.receipt.observedAt
            : resultNow;

        const kernelRes = store.applyCommand({
          kind: "RecordInvocationResult",
          caller: executorCaller,
          now: resultNow,
          invocationId,
          outcome: "confirmed",
          ...(settledCost ? { actualCost: settledCost } : {}),
          receiptHash: observation.receipt.contentHash,
          evidence: {
            evidenceId,
            sourceKind: observation.receipt.sourceKind,
            contentHash: observation.receipt.contentHash,
            observedAt,
          },
        });
        if (!kernelRes.ok) {
          return { ok: false, error: kernelRes.error };
        }

        const trace = gateway.internal.updateTraceRecord(invocationId, (cur) => ({
          ...cur,
          effectObservation: {
            kind: "confirmed",
            externalRef: observation.receipt.externalRef,
            contentHash: observation.receipt.contentHash,
          },
          costObservation: settledCost
            ? { kind: "known", actual: [settledCost] }
            : { kind: "unknown" },
          evidenceId,
          outputValidation: outputValid
            ? { status: "valid" }
            : { status: "invalid", error: outputValidationError ?? "Invalid capability output." },
          ...(outputValid ? { validatedOutput } : {}),
        }));
        if (!trace) {
          return {
            ok: false,
            error: { code: "NOT_FOUND", message: `Trace missing for "${invocationId}".` },
          };
        }

        return {
          ok: true,
          value: {
            invocationId,
            outcome: "confirmed",
            outputValid,
            ...(outputValid ? { validatedOutput } : {}),
            ...(outputValidationError ? { outputValidationError } : {}),
            trace,
          },
        };
      }

      if (observation.kind === "failed_known") {
        const kernelRes = store.applyCommand({
          kind: "RecordInvocationResult",
          caller: executorCaller,
          now: resultNow,
          invocationId,
          outcome: "failed_known",
          ...(settledCost ? { actualCost: settledCost } : {}),
          errorCode: observation.errorCode,
        });
        if (!kernelRes.ok) {
          return { ok: false, error: kernelRes.error };
        }

        const trace = gateway.internal.updateTraceRecord(invocationId, (cur) => ({
          ...cur,
          effectObservation: {
            kind: "failed_known",
            errorCode: observation.errorCode,
            message: observation.message,
          },
          costObservation: settledCost
            ? { kind: "known", actual: [settledCost] }
            : { kind: "unknown" },
        }));
        if (!trace) {
          return {
            ok: false,
            error: { code: "NOT_FOUND", message: `Trace missing for "${invocationId}".` },
          };
        }

        return {
          ok: true,
          value: { invocationId, outcome: "failed_known", outputValid: false, trace },
        };
      }

      const kernelRes = store.applyCommand({
        kind: "RecordInvocationResult",
        caller: executorCaller,
        now: resultNow,
        invocationId,
        outcome: "unknown",
        errorCode: observation.reason,
      });
      if (!kernelRes.ok) {
        return { ok: false, error: kernelRes.error };
      }

      const trace = gateway.internal.updateTraceRecord(invocationId, (cur) => ({
        ...cur,
        effectObservation: {
          kind: "unknown",
          reason: observation.reason,
          ...(observation.externalRef ? { externalRef: observation.externalRef } : {}),
        },
        costObservation: { kind: "unknown" },
      }));
      if (!trace) {
        return {
          ok: false,
          error: { code: "NOT_FOUND", message: `Trace missing for "${invocationId}".` },
        };
      }

      return {
        ok: true,
        value: { invocationId, outcome: "unknown", outputValid: false, trace },
      };
    });
  }

  async function reconcileInvocation(
    invocationId: InvocationId,
    reconcileOptions?: { readonly caller?: CallerContext },
  ): Promise<GatewayResult<ReconcileOutcome>> {
    const reconcileCaller = reconcileOptions?.caller ?? executorCaller;
    if (
      reconcileCaller.principalKind !== "executor" &&
      reconcileCaller.principalKind !== "human_owner"
    ) {
      return {
        ok: false,
        error: {
          code: "UNAUTHORIZED_PRINCIPAL",
          message: `Principal kind "${reconcileCaller.principalKind}" is not authorized to reconcile invocations.`,
        },
      };
    }

    const prepared = await store.runSerialized(() => {
      const state = store.getState();
      const inv = state.invocations.get(invocationId);
      if (!inv) {
        return {
          ok: false as const,
          error: { code: "NOT_FOUND" as const, message: `Invocation "${invocationId}" not found.` },
        };
      }
      const reservation = inv.reservationId ? state.reservations.get(inv.reservationId) : undefined;
      const hasUnresolved = inv.state === "unknown" || reservation?.state === "held_unknown";
      if (!hasUnresolved || !reservation) {
        return {
          ok: false as const,
          error: {
            code: "INVALID_TRANSITION" as const,
            message: `Invocation "${invocationId}" has no unresolved effect or held_unknown reservation to reconcile.`,
          },
        };
      }

      const intent = store.getAcceptedIntent(invocationId);
      const trace = gateway.internal.getTraceRecord(invocationId);
      if (!intent || !trace) {
        return {
          ok: false as const,
          error: {
            code: "NOT_FOUND" as const,
            message: `Intent or trace missing for invocation "${invocationId}".`,
          },
        };
      }

      const resolvedDef = registry.resolve(inv.capabilityName, inv.capabilityVersion);
      if (!resolvedDef.ok) return resolvedDef;
      if (!resolvedDef.value.implementation.reconcile) {
        return {
          ok: false as const,
          error: {
            code: "RECONCILIATION_UNSUPPORTED" as const,
            message: `Capability "${inv.capabilityName}@${inv.capabilityVersion}" does not implement reconciliation.`,
          },
        };
      }

      const externalRef =
        trace.effectObservation && "externalRef" in trace.effectObservation
          ? trace.effectObservation.externalRef
          : undefined;

      return {
        ok: true as const,
        value: {
          inv,
          intent,
          reconcileFn: resolvedDef.value.implementation.reconcile,
          externalRef,
        },
      };
    });

    if (!prepared.ok) {
      return prepared;
    }

    const { inv, intent, reconcileFn, externalRef } = prepared.value;
    const probeCtx = {
      invocationId,
      operationId: intent.operationId,
      goalId: intent.goalId,
      capabilityId: intent.capabilityName,
      capabilityVersion: intent.capabilityVersion,
      resourceScope: intent.resourceScope,
      idempotencyKey: `${intent.goalId}:${intent.operationId}`,
      now: clock(),
      ...(externalRef ? { externalRef } : {}),
    };

    // Read-only reconciliation probe runs OUTSIDE the mutation lock.
    let probeObs: ReconciliationObservation;
    try {
      probeObs = await reconcileFn(probeCtx);
    } catch {
      probeObs = { kind: "still_unknown", reason: "RECONCILIATION_PROBE_UNAVAILABLE" };
    }

    return store.runSerialized<GatewayResult<ReconcileOutcome>>(() => {
      const now = clock();
      if (probeObs.kind === "still_unknown") {
        const trace = gateway.internal.updateTraceRecord(invocationId, (cur) => ({
          ...cur,
          reconciliationHistory: [
            ...cur.reconciliationHistory,
            {
              attemptedAt: now,
              outcome: "still_unknown",
              reason: probeObs.reason,
              cost: { kind: "unknown" },
            },
          ],
        }));
        if (!trace) {
          return {
            ok: false,
            error: { code: "NOT_FOUND", message: `Trace missing for "${invocationId}".` },
          };
        }
        return {
          ok: true,
          value: { invocationId, resolved: false, status: "still_unknown", trace },
        };
      }

      const settledCost = extractSettledAmount(probeObs.cost, intent.reservedCost.unit);

      // If invocation effect is already resolved (confirmed/failed_known/reconciled) and ONLY
      // held_unknown accounting remains, keep status unresolved if cost is still unknown.
      const currentInv = store.getState().invocations.get(invocationId);
      if (currentInv && currentInv.state !== "unknown" && !settledCost) {
        const trace = gateway.internal.updateTraceRecord(invocationId, (cur) => ({
          ...cur,
          reconciliationHistory: [
            ...cur.reconciliationHistory,
            {
              attemptedAt: now,
              outcome: "still_unknown",
              reason: "ACCOUNTING_COST_STILL_UNKNOWN",
              cost: { kind: "unknown" },
            },
          ],
        }));
        if (!trace) {
          return {
            ok: false,
            error: { code: "NOT_FOUND", message: `Trace missing for "${invocationId}".` },
          };
        }
        return {
          ok: true,
          value: { invocationId, resolved: false, status: "still_unknown", trace },
        };
      }

      let evidenceId: EvidenceId | undefined;
      let evidencePayload:
        | {
            readonly evidenceId: EvidenceId;
            readonly sourceKind: "tool_receipt" | "test_run" | "grader_check" | "observation";
            readonly contentHash: string;
            readonly observedAt: UtcTimestamp;
          }
        | undefined;
      if (probeObs.kind === "executed") {
        evidenceId = nextEvidenceId();
        const observedAt =
          compareUtcTimestamps(probeObs.receipt.observedAt, now) <= 0
            ? probeObs.receipt.observedAt
            : now;
        evidencePayload = {
          evidenceId,
          sourceKind: probeObs.receipt.sourceKind,
          contentHash: probeObs.receipt.contentHash,
          observedAt,
        };
      }

      const kernelRes = store.applyCommand({
        kind: "ReconcileUnknownInvocation",
        caller: reconcileCaller,
        now,
        invocationId,
        resolution: probeObs.kind,
        ...(settledCost ? { actualCost: settledCost } : {}),
        ...(probeObs.kind === "executed" ? { receiptHash: probeObs.receipt.contentHash } : {}),
        ...(evidencePayload ? { evidence: evidencePayload } : {}),
      });
      if (!kernelRes.ok) {
        return { ok: false, error: kernelRes.error };
      }

      const trace = gateway.internal.updateTraceRecord(invocationId, (cur) => ({
        ...cur,
        ...(settledCost ? { costObservation: { kind: "known", actual: [settledCost] } } : {}),
        ...(evidenceId ? { evidenceId } : {}),
        reconciliationHistory: [
          ...cur.reconciliationHistory,
          {
            attemptedAt: now,
            outcome: probeObs.kind,
            ...(probeObs.kind === "not_executed" ? { reason: probeObs.reason } : {}),
            ...(probeObs.kind === "executed" ? { externalRef: probeObs.receipt.externalRef } : {}),
            cost: settledCost ? { kind: "known", actual: [settledCost] } : { kind: "unknown" },
            ...(evidenceId ? { evidenceId } : {}),
          },
        ],
      }));
      if (!trace) {
        return {
          ok: false,
          error: { code: "NOT_FOUND", message: `Trace missing for "${invocationId}".` },
        };
      }

      // Preserve effect status truthfully (resolved=true once kernel reconciled the state/cost).
      const finalRes = inv.reservationId
        ? store.getState().reservations.get(inv.reservationId)
        : undefined;
      const fullySettled = finalRes?.state !== "held_unknown";

      return {
        ok: true,
        value: {
          invocationId,
          resolved: fullySettled,
          status: probeObs.kind,
          trace,
        },
      };
    });
  }

  return { dispatchInvocation, reconcileInvocation };
}
