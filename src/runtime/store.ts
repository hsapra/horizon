import type { GoalId, InvocationId } from "../core/ids.js";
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

/**
 * In-memory serialized boundary around the pure Session 4 kernel.
 *
 * Durability limitation (Session 5): state, events, and accepted intents live strictly
 * in process memory and do not survive process restarts. Session 6 replaces this boundary
 * with atomic SQLite transactions.
 */
export type InMemoryKernelStore = {
  readonly getState: () => Readonly<KernelState>;
  readonly getEvents: () => readonly KernelEvent[];
  readonly getAcceptedIntent: (invocationId: InvocationId) => EffectIntent | undefined;
  readonly listAcceptedIntents: (goalId?: GoalId) => readonly EffectIntent[];
  readonly applyCommand: (command: KernelCommand) => Result<KernelTransition>;
  readonly runSerialized: <T>(work: () => T) => Promise<T>;
};

export function createInMemoryKernelStore(
  initialState: KernelState = createEmptyKernelState(),
): InMemoryKernelStore {
  let currentState: KernelState = initialState;
  const events: KernelEvent[] = [];
  const acceptedIntents = new Map<InvocationId, EffectIntent>();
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
    const run = queueTail.then(() => work());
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

  return {
    getState: () => currentState,
    getEvents: () => [...events],
    getAcceptedIntent: (invocationId) => acceptedIntents.get(invocationId),
    listAcceptedIntents,
    applyCommand,
    runSerialized,
  };
}
