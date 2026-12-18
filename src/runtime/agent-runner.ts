import { createHash } from "node:crypto";
import type { ResourceAmount } from "../core/amounts.js";
import {
  type AdvisoryId,
  type DeliverableId,
  type EvidenceId,
  type GoalId,
  type GrantId,
  type UtcTimestamp,
  parseAdvisoryId,
  parseDeliverableId,
  parseEvidenceId,
  parseUtcTimestamp,
} from "../core/ids.js";
import {
  contractKey,
  deriveGoalHealth,
  deriveGoalWorkAvailability,
  isGrantActive,
  listUnresolvedObligations,
} from "../kernel/state.js";
import type {
  ActivationRecord,
  ActivationStatus,
  ActivationStore,
  WakeConditionRecord,
} from "./activation-store.js";
import type { TrustedDispatcher } from "./dispatcher.js";
import type { CapabilityGateway } from "./gateway.js";
import {
  type ActivationTurnSummary,
  type ModelPromptContext,
  type RuntimeModelProvider,
  parseAndValidateModelAction,
} from "./model-provider.js";
import type { OperationalStore } from "./store.js";
import type { CapabilityMetadata, TrustedExecutionContext } from "./types.js";

export type KnowledgeContextSnippet = {
  readonly claimId: string;
  readonly version: number;
  readonly statement: string;
};

export type RunBoundedActivationOptions = {
  readonly store: OperationalStore;
  readonly activationStore: ActivationStore;
  readonly gateway: CapabilityGateway;
  readonly dispatcher: TrustedDispatcher;
  readonly modelProvider: RuntimeModelProvider;
  readonly ctx: TrustedExecutionContext;
  readonly clock: () => UtcTimestamp;
  readonly maxTurns?: number;
  readonly maxMalformedTurns?: number;
  readonly policyVersion?: string;
  readonly knowledgeSnippets?: readonly KnowledgeContextSnippet[];
  /** Optional explicit activation ID for deterministic replay/resume testing. */
  readonly activationId?: string;
};

export type BoundedActivationResult =
  | {
      readonly ok: true;
      readonly activation: ActivationRecord;
      readonly wakeCondition?: WakeConditionRecord;
      readonly deliverableIds: readonly DeliverableId[];
      readonly advisoryIds: readonly AdvisoryId[];
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
    };

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function discoverAuthorizedCapabilities(
  allCaps: readonly CapabilityMetadata[],
  allowedCapabilities: readonly string[],
  allowedEffectClasses: readonly string[],
  lifecycleState: string,
): readonly CapabilityMetadata[] {
  return allCaps.filter((cap) => {
    const capAllowed = allowedCapabilities.includes("*") || allowedCapabilities.includes(cap.id);
    const effectAllowed = allowedEffectClasses.includes(cap.effectClass);
    const draftAllowed = lifecycleState !== "draft" || cap.effectClass === "read_only";
    return capAllowed && effectAllowed && draftAllowed;
  });
}

function computeRemainingBudgets(
  store: OperationalStore,
  goalId: GoalId,
): readonly ResourceAmount[] {
  const remaining: ResourceAmount[] = [];
  for (const entry of store.getState().budgetLedger.values()) {
    if (entry.goalId !== goalId) continue;
    const used = entry.reserved + entry.settled + entry.heldUnknown;
    remaining.push({
      unit: entry.unit,
      value: Math.max(0, entry.cap - used),
    });
  }
  return remaining;
}

export function assembleActivationContext(params: {
  readonly store: OperationalStore;
  readonly gateway: CapabilityGateway;
  readonly ctx: TrustedExecutionContext;
  readonly activationId: string;
  readonly turn: number;
  readonly maxTurns: number;
  readonly policyVersion: string;
  readonly priorTurns: readonly ActivationTurnSummary[];
  readonly knowledgeSnippets: readonly KnowledgeContextSnippet[];
  readonly pinnedCapabilities: readonly CapabilityMetadata[];
  readonly now: UtcTimestamp;
}): ModelPromptContext | undefined {
  const state = params.store.getState();
  const goal = state.goals.get(params.ctx.goalId);
  if (!goal) return undefined;
  const contract = state.contracts.get(contractKey(goal.goalId, goal.contractVersion));
  if (!contract) return undefined;

  const knownEvidenceIds: EvidenceId[] = [];
  for (const ev of state.evidences.values()) {
    if (ev.goalId === goal.goalId) knownEvidenceIds.push(ev.evidenceId);
  }

  return {
    activationId: params.activationId,
    turn: params.turn,
    maxTurns: params.maxTurns,
    policyVersion: params.policyVersion,
    goalId: goal.goalId,
    principalId: params.ctx.caller.principalId,
    objective: contract.objective,
    workspaceScope: contract.workspaceScope,
    acceptanceRef: contract.acceptanceRef,
    lifecycleState: goal.lifecycleState,
    health: deriveGoalHealth(state, goal.goalId),
    workAvailability: deriveGoalWorkAvailability(state, goal.goalId, params.now),
    unresolvedObligations: listUnresolvedObligations(state, goal.goalId),
    remainingBudgets: computeRemainingBudgets(params.store, goal.goalId),
    availableCapabilities: params.pinnedCapabilities,
    knownEvidenceIds,
    priorTurns: params.priorTurns,
    knowledgeSnippets: params.knowledgeSnippets,
    now: params.now,
  };
}

/**
 * Executes a single bounded, version-pinned agent activation.
 *
 * The model is free to choose any legal next operation (invoke capability, publish deliverable,
 * report advisory, suspend on wake condition, or stop). There is NO hardcoded research -> plan ->
 * execute workflow, and every consequential action flows through the protected gateway & kernel.
 */
export async function runBoundedActivation(
  options: RunBoundedActivationOptions,
): Promise<BoundedActivationResult> {
  const { store, activationStore, gateway, dispatcher, modelProvider, ctx, clock } = options;
  const maxTurns = options.maxTurns ?? 8;
  const maxMalformedTurns = options.maxMalformedTurns ?? 2;
  const policyVersion = options.policyVersion ?? "single-agent-v1";
  const knowledgeSnippets = options.knowledgeSnippets ?? [];

  const startNow = clock();
  const initialState = store.getState();
  const goal = initialState.goals.get(ctx.goalId);
  if (!goal) {
    return { ok: false, code: "NOT_FOUND", message: `Goal "${ctx.goalId}" not found.` };
  }
  if (goal.lifecycleState !== "draft" && goal.lifecycleState !== "active") {
    return {
      ok: false,
      code: "GOAL_NOT_EXECUTABLE",
      message: `Goal "${ctx.goalId}" is in "${goal.lifecycleState}" state and cannot start an activation.`,
    };
  }
  const grant = initialState.grants.get(ctx.grantId);
  if (!grant || grant.goalId !== ctx.goalId || !isGrantActive(grant, startNow)) {
    return {
      ok: false,
      code: "GRANT_INVALID",
      message: `Grant "${ctx.grantId}" is missing, revoked, or expired.`,
    };
  }
  if (grant.principalId !== ctx.caller.principalId) {
    return {
      ok: false,
      code: "UNAUTHORIZED_PRINCIPAL",
      message: `Grant "${ctx.grantId}" does not belong to principal "${ctx.caller.principalId}".`,
    };
  }

  // Pin discovered capability versions and policy/knowledge versions for the entire activation (I10).
  const pinnedCapabilities = discoverAuthorizedCapabilities(
    gateway.listCapabilities(),
    grant.allowedCapabilities,
    grant.allowedEffectClasses,
    goal.lifecycleState,
  );
  const scopedGateway = gateway.bindCaller(ctx);
  const activationId = options.activationId ?? `act-${store.nextSequence("activation")}`;

  const turns: ActivationTurnSummary[] = [];
  const deliverableIds: DeliverableId[] = [];
  const advisoryIds: AdvisoryId[] = [];
  let wakeCondition: WakeConditionRecord | undefined;
  let finalStatus: ActivationStatus = "running";
  let finalOutput: unknown;
  let malformedCount = 0;

  function persistActivationSnapshot(
    status: ActivationStatus,
    finishedAt?: UtcTimestamp,
  ): ActivationRecord {
    const rec: ActivationRecord = {
      activationId,
      goalId: ctx.goalId,
      principalId: ctx.caller.principalId,
      policyVersion,
      capabilityVersions: pinnedCapabilities.map((c) => ({ id: c.id, version: c.version })),
      knowledgeVersions: knowledgeSnippets.map((k) => ({
        claimId: k.claimId,
        version: k.version,
      })),
      status,
      turnsExecuted: turns.length,
      maxTurns,
      turns: [...turns],
      ...(finalOutput !== undefined ? { finalOutput } : {}),
      startedAt: startNow,
      ...(finishedAt ? { finishedAt } : {}),
    };
    activationStore.saveActivation(rec);
    return rec;
  }

  persistActivationSnapshot("running");

  for (let turn = 1; turn <= maxTurns; turn += 1) {
    // Re-check goal lifecycle before each turn (pause / cancel / close stops execution immediately!).
    const currentGoal = store.getState().goals.get(ctx.goalId);
    if (
      !currentGoal ||
      (currentGoal.lifecycleState !== "draft" && currentGoal.lifecycleState !== "active")
    ) {
      finalStatus = "completed";
      break;
    }

    const turnNow = clock();
    const promptContext = assembleActivationContext({
      store,
      gateway,
      ctx,
      activationId,
      turn,
      maxTurns,
      policyVersion,
      priorTurns: turns,
      knowledgeSnippets,
      pinnedCapabilities,
      now: turnNow,
    });
    if (!promptContext) {
      finalStatus = "failed";
      break;
    }

    // Call model provider strictly outside any DB transaction!
    let rawText: string;
    try {
      const response = await modelProvider.nextTurn(promptContext);
      rawText = response.rawText;
    } catch (err) {
      turns.push({
        turn,
        actionKind: "malformed_output",
        outcome: "provider_error",
        errorCode: "PROVIDER_ERROR",
        summary: err instanceof Error ? err.message : String(err),
      });
      finalStatus = "failed";
      persistActivationSnapshot(finalStatus, clock());
      break;
    }

    const validated = parseAndValidateModelAction(rawText);
    if (!validated.ok) {
      malformedCount += 1;
      turns.push({
        turn,
        actionKind: "malformed_output",
        outcome: "rejected",
        errorCode: validated.code,
        summary: validated.message,
      });
      persistActivationSnapshot("running");
      if (malformedCount >= maxMalformedTurns) {
        finalStatus = "failed";
        break;
      }
      continue;
    }

    malformedCount = 0;
    const decision = validated.decision;

    if (decision.kind === "invoke_capability") {
      // Deterministic, activation-scoped stable operationId so retries/replays deduplicate cleanly.
      const suffix = decision.operationSuffix
        ? decision.operationSuffix.replace(/[^a-zA-Z0-9._-]/g, "_")
        : `turn-${turn}`;
      const operationId = `${activationId}-${suffix}`;

      const submitted = await scopedGateway.submitInvocation({
        capability: decision.capability,
        input: decision.input,
        operationId,
      });
      if (!submitted.ok) {
        turns.push({
          turn,
          actionKind: "invoke_capability",
          capability: decision.capability,
          operationId,
          outcome: "denied",
          errorCode: submitted.error.code,
          summary: submitted.error.message,
        });
        persistActivationSnapshot("running");
        if (submitted.error.code === "BUDGET_EXCEEDED") {
          finalStatus = "budget_exhausted";
          break;
        }
        continue;
      }

      const invId = submitted.value.invocationId;
      // If deduplicated and already finished, reuse recorded trace instead of re-dispatching.
      const existingInv = store.getState().invocations.get(invId);
      if (submitted.value.deduplicated && existingInv && existingInv.state !== "queued") {
        turns.push({
          turn,
          actionKind: "invoke_capability",
          capability: decision.capability,
          operationId,
          invocationId: invId,
          outcome: `deduplicated:${existingInv.state}`,
          summary: `Reused previously bound invocation ${invId} (${existingInv.state}).`,
          ...(submitted.value.trace.validatedOutput !== undefined
            ? { output: submitted.value.trace.validatedOutput }
            : {}),
          ...(submitted.value.trace.evidenceId
            ? { evidenceId: submitted.value.trace.evidenceId }
            : {}),
        });
        persistActivationSnapshot("running");
        continue;
      }

      const dispatched = await dispatcher.dispatchInvocation(invId);
      if (!dispatched.ok) {
        turns.push({
          turn,
          actionKind: "invoke_capability",
          capability: decision.capability,
          operationId,
          invocationId: invId,
          outcome: "dispatch_rejected",
          errorCode: dispatched.error.code,
          summary: dispatched.error.message,
        });
        persistActivationSnapshot("running");
        continue;
      }

      const d = dispatched.value;
      const failedObs =
        d.trace.effectObservation?.kind === "failed_known" ? d.trace.effectObservation : undefined;
      turns.push({
        turn,
        actionKind: "invoke_capability",
        capability: decision.capability,
        operationId,
        invocationId: invId,
        outcome: d.outcome,
        ...(failedObs ? { errorCode: failedObs.errorCode } : {}),
        summary:
          d.outcome === "confirmed"
            ? d.outputValid
              ? `Confirmed ${decision.capability.id}@${decision.capability.version}.`
              : `Confirmed effect with invalid output: ${d.outputValidationError ?? "schema error"}`
            : failedObs
              ? `Invocation failed (${failedObs.errorCode}): ${failedObs.message}`
              : `Invocation ended with ${d.outcome}.`,
        ...(d.outputValid ? { output: d.validatedOutput } : {}),
        ...(d.trace.evidenceId ? { evidenceId: d.trace.evidenceId } : {}),
      });
      persistActivationSnapshot("running");
      continue;
    }

    if (decision.kind === "publish_deliverable") {
      const deliverableId = parseDeliverableId(`deliv-${store.nextSequence("deliverable")}`);
      if (!deliverableId) {
        finalStatus = "failed";
        break;
      }
      const parsedEvidenceIds: EvidenceId[] = [];
      let badEvidence = false;
      for (const rawEvId of decision.evidenceIds) {
        const parsed = parseEvidenceId(rawEvId);
        if (!parsed) {
          badEvidence = true;
          break;
        }
        parsedEvidenceIds.push(parsed);
      }
      if (badEvidence) {
        turns.push({
          turn,
          actionKind: "publish_deliverable",
          outcome: "rejected",
          errorCode: "INVALID_ID",
          summary: "Invalid evidenceId supplied in publish_deliverable.",
        });
        persistActivationSnapshot("running");
        continue;
      }
      const artifactHash = sha256(JSON.stringify(decision.artifact ?? null));
      const pubRes = await store.runSerialized(() =>
        store.applyCommand({
          kind: "PublishDeliverable",
          caller: ctx.caller,
          now: clock(),
          deliverableId,
          goalId: ctx.goalId,
          artifactHash,
          evidenceIds: parsedEvidenceIds,
        }),
      );
      if (!pubRes.ok) {
        turns.push({
          turn,
          actionKind: "publish_deliverable",
          outcome: "rejected",
          errorCode: pubRes.error.code,
          summary: pubRes.error.message,
        });
        persistActivationSnapshot("running");
        continue;
      }
      deliverableIds.push(deliverableId);
      finalOutput = decision.artifact;
      turns.push({
        turn,
        actionKind: "publish_deliverable",
        outcome: "published",
        summary: `${decision.summary} (deliverable ${deliverableId})`,
        output: { deliverableId, artifactHash },
      });
      persistActivationSnapshot("running");
      continue;
    }

    if (decision.kind === "report_advisory") {
      const advisoryId = parseAdvisoryId(`adv-${store.nextSequence("advisory")}`);
      if (!advisoryId) {
        finalStatus = "failed";
        break;
      }
      const parsedEvidenceIds: EvidenceId[] = [];
      for (const rawEvId of decision.evidenceIds) {
        const parsed = parseEvidenceId(rawEvId);
        if (parsed) parsedEvidenceIds.push(parsed);
      }
      const advRes = await store.runSerialized(() =>
        store.applyCommand({
          kind: "ReportAdvisory",
          caller: ctx.caller,
          now: clock(),
          advisoryId,
          goalId: ctx.goalId,
          severity: decision.severity,
          summary: decision.summary,
          evidenceIds: parsedEvidenceIds,
        }),
      );
      if (!advRes.ok) {
        turns.push({
          turn,
          actionKind: "report_advisory",
          outcome: "rejected",
          errorCode: advRes.error.code,
          summary: advRes.error.message,
        });
        persistActivationSnapshot("running");
        continue;
      }
      advisoryIds.push(advisoryId);
      turns.push({
        turn,
        actionKind: "report_advisory",
        outcome: "recorded",
        summary: `Advisory ${advisoryId} (${decision.severity}): ${decision.summary}`,
      });
      persistActivationSnapshot("running");
      continue;
    }

    if (decision.kind === "suspend") {
      const wakeAt = decision.wakeAt ? parseUtcTimestamp(decision.wakeAt) : undefined;
      if (decision.wakeKind === "timer" && !wakeAt) {
        turns.push({
          turn,
          actionKind: "suspend",
          outcome: "rejected",
          errorCode: "INVALID_TIMESTAMP",
          summary: "Timer wake condition requires a valid ISO-8601 UTC wakeAt timestamp.",
        });
        persistActivationSnapshot("running");
        continue;
      }
      const wakeId = `wake-${store.nextSequence("wake_condition")}`;
      wakeCondition = {
        wakeId,
        goalId: ctx.goalId,
        activationId,
        kind: decision.wakeKind,
        ...(wakeAt ? { wakeAt } : {}),
        ...(decision.eventTopic ? { eventTopic: decision.eventTopic } : {}),
        reason: decision.reason,
        status: "pending",
        createdAt: clock(),
      };
      activationStore.saveWakeCondition(wakeCondition);
      turns.push({
        turn,
        actionKind: "suspend",
        outcome: "suspended",
        summary: `Suspended on ${decision.wakeKind} wake ${wakeId}: ${decision.reason}`,
      });
      finalStatus = "suspended";
      break;
    }

    if (decision.kind === "stop") {
      if (decision.output !== undefined) {
        finalOutput = decision.output;
      }
      turns.push({
        turn,
        actionKind: "stop",
        outcome: "stopped",
        summary: decision.summary,
        ...(decision.output !== undefined ? { output: decision.output } : {}),
      });
      finalStatus = "completed";
      break;
    }
  }

  if (finalStatus === "running") {
    finalStatus = "max_turns_reached";
  }

  const finalRecord = persistActivationSnapshot(finalStatus, clock());
  return {
    ok: true,
    activation: finalRecord,
    ...(wakeCondition ? { wakeCondition } : {}),
    deliverableIds,
    advisoryIds,
  };
}

export function findActiveAgentGrant(
  store: OperationalStore,
  goalId: GoalId,
  now: UtcTimestamp,
):
  | {
      readonly grantId: GrantId;
      readonly principalId: TrustedExecutionContext["caller"]["principalId"];
    }
  | undefined {
  for (const grant of store.getState().grants.values()) {
    if (grant.goalId === goalId && isGrantActive(grant, now)) {
      return { grantId: grant.grantId, principalId: grant.principalId };
    }
  }
  return undefined;
}
