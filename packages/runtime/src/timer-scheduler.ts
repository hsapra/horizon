import { computeNextTriggerFireMs, isRecurringScheduleTrigger } from "@horizon/core";
import type { RuntimeStore, SavedTimerEntry } from "./store.js";

/** Maximum signed 32-bit delay accepted by Node's setTimeout (~24.85 days). */
export const MAX_SAFE_TIMEOUT_MS = 2_147_483_647;

export interface TimerEventPublisher {
  publish(input: {
    readonly topic: string;
    readonly sourcePrincipal: string;
    readonly targetScope: string;
    readonly payload: Record<string, unknown>;
  }): Promise<unknown>;
}

export interface TimerSchedulerOptions {
  readonly store: RuntimeStore;
  readonly bus: TimerEventPublisher;
  readonly nowMs?: () => number;
  /** Optional gate; when it returns false, due timers stay armed without firing until ready. */
  readonly canFire?: () => boolean;
}

export interface TimerScheduler {
  start(): void;
  stop(): void;
  arm(): void;
  flushDue(opts?: { readonly isCatchUp?: boolean }): Promise<number>;
  upsert(entry: SavedTimerEntry): void;
  remove(crewId: string, triggerId: string, workItemId?: string): void;
  removeForCrew(crewId: string): void;
  removeForWorkItem(crewId: string, workItemId: string): void;
  list(crewId?: string): readonly SavedTimerEntry[];
  nextDueAt(): number | null;
}

/**
 * Single-timer durable scheduler backed by RuntimeStore's saved timer list.
 * Arms at most ONE `setTimeout` for the earliest entry, guards 24.8-day overflow by re-arming,
 * fires overdue entries once on startup catch-up (respecting `missedPolicy`), re-arms recurring
 * schedules (`every` / `cron` + `tz`, `window`, `until`, `maxRuns`), and publishes typed
 * `schedule.due` events on the Global Event Bus.
 */
export function createTimerScheduler(options: TimerSchedulerOptions): TimerScheduler {
  const nowMs = options.nowMs ?? (() => Date.now());
  let running = false;
  let timerHandle: ReturnType<typeof setTimeout> | null = null;
  let flushing: Promise<number> | null = null;

  function clearHandle(): void {
    if (timerHandle !== null) {
      clearTimeout(timerHandle);
      timerHandle = null;
    }
  }

  function advanceOrRemoveEntry(entry: SavedTimerEntry, now: number, countedFire: boolean): void {
    const nextRunCount = (entry.runCount ?? 0) + (countedFire ? 1 : 0);
    const maxRunsReached =
      entry.trigger.maxRuns !== undefined && nextRunCount >= entry.trigger.maxRuns;
    if (!isRecurringScheduleTrigger(entry.trigger) || maxRunsReached) {
      options.store.removeTimer(entry.crewId, entry.triggerId, entry.workItemId);
      return;
    }
    const nextDue = computeNextTriggerFireMs(entry.trigger, now);
    if (nextDue === null) {
      options.store.removeTimer(entry.crewId, entry.triggerId, entry.workItemId);
      return;
    }
    options.store.upsertTimer({
      ...entry,
      dueAt: nextDue,
      runCount: nextRunCount,
    });
  }

  async function runFlush(isCatchUp: boolean): Promise<number> {
    if (!running) {
      return 0;
    }
    if (options.canFire && !options.canFire()) {
      return 0;
    }
    const now = nowMs();
    const dueEntries = options.store.listTimers().filter((entry) => entry.dueAt <= now);
    let fired = 0;

    for (const entry of dueEntries) {
      if (!running) {
        break;
      }
      if (isCatchUp && entry.trigger.missedPolicy === "skip") {
        advanceOrRemoveEntry(entry, now, false);
        continue;
      }
      // Advance/remove before publishing so a handler throw or re-arm never double-fires this entry.
      advanceOrRemoveEntry(entry, now, true);
      fired += 1;
      await options.bus.publish({
        topic: "schedule.due",
        sourcePrincipal: "runtime/timer",
        targetScope: entry.crewId,
        payload: {
          crewId: entry.crewId,
          triggerId: entry.triggerId,
          dueAt: entry.dueAt,
          trigger: entry.trigger,
          ...(entry.workItemId ? { workItemId: entry.workItemId } : {}),
          ...(entry.programId ? { programId: entry.programId } : {}),
          ...(entry.label ? { label: entry.label } : {}),
        },
      });
    }

    arm();
    return fired;
  }

  function flushDue(opts?: { readonly isCatchUp?: boolean }): Promise<number> {
    if (flushing) {
      return flushing;
    }
    const promise = runFlush(Boolean(opts?.isCatchUp)).finally(() => {
      flushing = null;
    });
    flushing = promise;
    return promise;
  }

  function arm(): void {
    clearHandle();
    if (!running) {
      return;
    }
    if (options.canFire && !options.canFire()) {
      return;
    }
    const timers = options.store.listTimers();
    const earliest = timers[0];
    if (!earliest) {
      return;
    }
    const remaining = earliest.dueAt - nowMs();
    if (remaining <= 0) {
      timerHandle = setTimeout(() => {
        timerHandle = null;
        void flushDue().catch(() => {
          arm();
        });
      }, 0);
      timerHandle.unref();
      return;
    }
    const delay = Math.min(MAX_SAFE_TIMEOUT_MS, Math.max(1, Math.ceil(remaining)));
    timerHandle = setTimeout(() => {
      timerHandle = null;
      if (!running) {
        return;
      }
      // Guard 24.8-day setTimeout cap: if earliest entry is still in the future, re-arm.
      if (nowMs() < earliest.dueAt) {
        arm();
        return;
      }
      void flushDue().catch(() => {
        arm();
      });
    }, delay);
    timerHandle.unref();
  }

  return {
    start() {
      if (running) {
        return;
      }
      running = true;
      void flushDue({ isCatchUp: true }).catch(() => {
        arm();
      });
    },

    stop() {
      running = false;
      clearHandle();
    },

    arm,

    flushDue,

    upsert(entry) {
      options.store.upsertTimer(entry);
      arm();
    },

    remove(crewId, triggerId, workItemId) {
      options.store.removeTimer(crewId, triggerId, workItemId);
      arm();
    },

    removeForCrew(crewId) {
      options.store.removeTimersForCrew(crewId);
      arm();
    },

    removeForWorkItem(crewId, workItemId) {
      options.store.removeTimersForWorkItem(crewId, workItemId);
      arm();
    },

    list(crewId) {
      return options.store.listTimers(crewId);
    },

    nextDueAt() {
      const earliest = options.store.listTimers()[0];
      return earliest ? earliest.dueAt : null;
    },
  };
}
