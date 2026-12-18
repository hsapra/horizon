import type { GoalId, GrantId, InvocationId, OperationId, PrincipalId } from "../core/ids.js";
import type { Result } from "../core/types.js";
import { createEmptyKernelState } from "../kernel/state.js";
import { transition } from "../kernel/transition.js";
import type {
  EffectIntent,
  KernelCommand,
  KernelEvent,
  KernelState,
  KernelTransition,
} from "../kernel/types.js";
import type { DeniedRequestRecord, InvocationTraceRecord } from "./types.js";

export type SemanticOperationBinding = {
  readonly goalId: GoalId;
  readonly principalId: PrincipalId;
  readonly grantId: GrantId;
  readonly operationId: OperationId;
  readonly invocationId: InvocationId;
  readonly capabilityId: string;
  readonly capabilityVersion: string;
  readonly normalizedInput: unknown;
  readonly inputFingerprint: string;
  readonly resourceScope: string;
};

/**
 * Shared operational store contract implemented by both the in-memory serialized store
 * (Session 5) and the durable SQLite-backed store (Session 6).
 *
 * All mutations executed inside `runSerialized` commit or roll back atomically.
 * External I/O must always run outside `runSerialized`.
 */
export type OperationalStore = {
  readonly getState: () => Readonly<KernelState>;
  readonly getEvents: () => readonly KernelEvent[];
  readonly getAcceptedIntent: (invocationId: InvocationId) => EffectIntent | undefined;
  readonly listAcceptedIntents: (goalId?: GoalId) => readonly EffectIntent[];
  readonly applyCommand: (command: KernelCommand) => Result<KernelTransition>;
  readonly runSerialized: <T>(work: () => T) => Promise<T>;
  readonly getOperationBindingByKey: (opKey: string) => SemanticOperationBinding | undefined;
  readonly getOperationBindingByInvocationId: (
    invocationId: InvocationId,
  ) => SemanticOperationBinding | undefined;
  readonly saveOperationBinding: (opKey: string, binding: SemanticOperationBinding) => void;
  readonly getInvocationTrace: (invocationId: InvocationId) => InvocationTraceRecord | undefined;
  readonly saveInvocationTrace: (trace: InvocationTraceRecord) => void;
  readonly listInvocationTraces: (goalId?: GoalId) => readonly InvocationTraceRecord[];
  readonly recordDeniedRequest: (record: DeniedRequestRecord) => void;
  readonly listDeniedRequests: (goalId?: GoalId) => readonly DeniedRequestRecord[];
  readonly nextSequence: (counterName: string) => number;
  readonly close?: () => void;
};

/**
 * Backwards-compatible alias retained from Session 5.
 *
 * Durability limitation: `createInMemoryKernelStore` holds state strictly in process memory.
 * Use `openSqliteOperationalStore` for crash-recoverable persistence.
 */
export type InMemoryKernelStore = OperationalStore;

export function createInMemoryKernelStore(
  initialState: KernelState = createEmptyKernelState(),
): OperationalStore {
  let currentState: KernelState = initialState;
  const events: KernelEvent[] = [];
  const acceptedIntents = new Map<InvocationId, EffectIntent>();
  const bindingsByOpKey = new Map<string, SemanticOperationBinding>();
  const bindingsByInvocationId = new Map<InvocationId, SemanticOperationBinding>();
  const traces = new Map<InvocationId, InvocationTraceRecord>();
  const deniedRequests: DeniedRequestRecord[] = [];
  const counters = new Map<string, number>();
  let queueTail: Promise<void> = Promise.resolve();

  function applyCommand(command: KernelCommand): Result<KernelTransition> {
    const result = transition(currentState, command);
    if (!result.ok) {
      return result;
    }
    currentState = result.value.nextState;
    for (const ev of result.value.events) {
      events.push(ev);
    }
    for (const intent of result.value.intents) {
      acceptedIntents.set(intent.intentId, intent);
    }
    return result;
  }

  function runSerialized<T>(work: () => T): Promise<T> {
    const run = queueTail.then(() => {
      const snapState = currentState;
      const snapEventLen = events.length;
      const snapIntents = new Map(acceptedIntents);
      const snapByOpKey = new Map(bindingsByOpKey);
      const snapByInvId = new Map(bindingsByInvocationId);
      const snapTraces = new Map(traces);
      const snapDeniedLen = deniedRequests.length;
      const snapCounters = new Map(counters);
      try {
        return work();
      } catch (err) {
        currentState = snapState;
        events.length = snapEventLen;
        acceptedIntents.clear();
        for (const [k, v] of snapIntents) acceptedIntents.set(k, v);
        bindingsByOpKey.clear();
        for (const [k, v] of snapByOpKey) bindingsByOpKey.set(k, v);
        bindingsByInvocationId.clear();
        for (const [k, v] of snapByInvId) bindingsByInvocationId.set(k, v);
        traces.clear();
        for (const [k, v] of snapTraces) traces.set(k, v);
        deniedRequests.length = snapDeniedLen;
        counters.clear();
        for (const [k, v] of snapCounters) counters.set(k, v);
        throw err;
      }
    });
    queueTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function listAcceptedIntents(goalId?: GoalId): readonly EffectIntent[] {
    const all = [...acceptedIntents.values()];
    return goalId ? all.filter((intent) => intent.goalId === goalId) : all;
  }

  function saveOperationBinding(opKey: string, binding: SemanticOperationBinding): void {
    bindingsByOpKey.set(opKey, binding);
    bindingsByInvocationId.set(binding.invocationId, binding);
  }

  function listInvocationTraces(goalId?: GoalId): readonly InvocationTraceRecord[] {
    const all = [...traces.values()];
    return goalId ? all.filter((trace) => trace.goalId === goalId) : all;
  }

  function listDeniedRequests(goalId?: GoalId): readonly DeniedRequestRecord[] {
    return goalId ? deniedRequests.filter((rec) => rec.goalId === goalId) : [...deniedRequests];
  }

  function nextSequence(counterName: string): number {
    const next = (counters.get(counterName) ?? 0) + 1;
    counters.set(counterName, next);
    return next;
  }

  return {
    getState: () => currentState,
    getEvents: () => [...events],
    getAcceptedIntent: (invocationId) => acceptedIntents.get(invocationId),
    listAcceptedIntents,
    applyCommand,
    runSerialized,
    getOperationBindingByKey: (opKey) => bindingsByOpKey.get(opKey),
    getOperationBindingByInvocationId: (invocationId) => bindingsByInvocationId.get(invocationId),
    saveOperationBinding,
    getInvocationTrace: (invocationId) => traces.get(invocationId),
    saveInvocationTrace: (trace) => {
      traces.set(trace.invocationId, trace);
    },
    listInvocationTraces,
    recordDeniedRequest: (record) => {
      deniedRequests.push(record);
    },
    listDeniedRequests,
    nextSequence,
  };
}
