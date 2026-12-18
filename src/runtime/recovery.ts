import type { InvocationId, ReservationId, UtcTimestamp } from "../core/ids.js";
import type { CallerContext } from "../core/types.js";
import type { OperationalStore } from "./store.js";

export type RecoveryReport = {
  /** Invocations found in `dispatching` on restart and conservatively transitioned to `unknown`. */
  readonly recoveredUnknownIds: readonly InvocationId[];
  /** Invocations still `queued` (never reached dispatch before crash; eligible for normal dispatch recheck). */
  readonly stillQueuedIds: readonly InvocationId[];
  /** All invocations currently in `unknown` requiring reconciliation. */
  readonly unresolvedUnknownIds: readonly InvocationId[];
  /** All reservations currently held under `held_unknown`. */
  readonly heldUnknownReservationIds: readonly ReservationId[];
};

export type RecoverOutstandingWorkOptions = {
  readonly store: OperationalStore;
  readonly executorCaller: CallerContext;
  readonly clock: () => UtcTimestamp;
};

/**
 * Startup crash-recovery routine executed before dispatching new work on a reopened store.
 *
 * Conservative operational invariant:
 * - Any invocation left in `dispatching` across a crash/restart CANNOT be assumed unexecuted
 *   and MUST NOT become automatically runnable again.
 * - It is transitioned to `unknown` (`PROCESS_CRASH_RECOVERY`) with omitted actualCost so its
 *   reservation transitions to `held_unknown` until authoritative reconciliation runs.
 * - Invocations left in `queued` (persisted before dispatch linearization) remain `queued` and
 *   will undergo normal dispatch-time grant/scope/lifecycle rechecks when dispatched.
 */
export async function recoverOutstandingWork(
  options: RecoverOutstandingWorkOptions,
): Promise<RecoveryReport> {
  const { store, executorCaller, clock } = options;
  if (executorCaller.principalKind !== "executor") {
    throw new Error(
      `recoverOutstandingWork requires executor principalKind; got "${executorCaller.principalKind}".`,
    );
  }

  return store.runSerialized<RecoveryReport>(() => {
    const recoveredUnknownIds: InvocationId[] = [];
    const now = clock();

    const initialInvocations = [...store.getState().invocations.values()];
    for (const inv of initialInvocations) {
      if (inv.state !== "dispatching") continue;

      const res = store.applyCommand({
        kind: "RecordInvocationResult",
        caller: executorCaller,
        now,
        invocationId: inv.invocationId,
        outcome: "unknown",
        errorCode: "PROCESS_CRASH_RECOVERY",
      });
      if (!res.ok) {
        throw new Error(
          `Crash recovery failed transitioning dispatching invocation "${inv.invocationId}" to unknown: ${res.error.code} (${res.error.message})`,
        );
      }

      const trace = store.getInvocationTrace(inv.invocationId);
      if (trace) {
        store.saveInvocationTrace({
          ...trace,
          effectObservation: {
            kind: "unknown",
            reason: "PROCESS_CRASH_RECOVERY",
          },
          costObservation: { kind: "unknown" },
        });
      }

      recoveredUnknownIds.push(inv.invocationId);
    }

    const finalState = store.getState();
    const stillQueuedIds: InvocationId[] = [];
    const unresolvedUnknownIds: InvocationId[] = [];
    for (const inv of finalState.invocations.values()) {
      if (inv.state === "queued") stillQueuedIds.push(inv.invocationId);
      if (inv.state === "unknown") unresolvedUnknownIds.push(inv.invocationId);
    }

    const heldUnknownReservationIds: ReservationId[] = [];
    for (const res of finalState.reservations.values()) {
      if (res.state === "held_unknown") heldUnknownReservationIds.push(res.reservationId);
    }

    return {
      recoveredUnknownIds,
      stillQueuedIds,
      unresolvedUnknownIds,
      heldUnknownReservationIds,
    };
  });
}
