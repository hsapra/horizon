import {
  type SavedTimerEntry,
  type ScheduleTrigger,
  computeNextTriggerFireMs,
  isRecurringScheduleTrigger,
  normalizeTrigger,
} from "@horizon/core";
import type { RuntimeStore } from "./store.js";

/** Maximum signed 32-bit delay accepted by Node's setTimeout (~24.85 days). */
const MAX_SAFE_TIMEOUT_MS = 2_147_483_647;

export interface ScheduleDuePayload {
  readonly crewId: string;
  readonly triggerId: string;
  readonly dueAt: number;
  readonly trigger?: ScheduleTrigger;
  readonly workItemId?: string;
  readonly programId?: string;
  readonly label?: string;
  readonly exhausted?: boolean;
  readonly payload?: Readonly<Record<string, unknown>>;
}

export function parseScheduleDuePayload(raw: Record<string, unknown>): ScheduleDuePayload | null {
  const crewId = typeof raw.crewId === "string" ? raw.crewId : "";
  const triggerId = typeof raw.triggerId === "string" ? raw.triggerId : "";
  if (!crewId || !triggerId) {
    return null;
  }
  const normalized = raw.trigger ? normalizeTrigger(raw.trigger) : null;
  const trigger = normalized && normalized.kind === "schedule" ? normalized : undefined;
  const payload =
    raw.payload && typeof raw.payload === "object" && !Array.isArray(raw.payload)
      ? (raw.payload as Readonly<Record<string, unknown>>)
      : undefined;
  return {
    crewId,
    triggerId,
    dueAt: typeof raw.dueAt === "number" && Number.isFinite(raw.dueAt) ? raw.dueAt : Date.now(),
    ...(trigger ? { trigger } : {}),
    ...(typeof raw.workItemId === "string" && raw.workItemId ? { workItemId: raw.workItemId } : {}),
    ...(typeof raw.programId === "string" && raw.programId ? { programId: raw.programId } : {}),
    ...(typeof raw.label === "string" && raw.label ? { label: raw.label } : {}),
    ...(raw.exhausted === true ? { exhausted: true } : {}),
    ...(payload ? { payload } : {}),
  };
}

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
  /** Optional gate; when false, skips flushing and leaves no timeout armed while keeping entries persisted until `arm()` or `flushDue()` runs. */
  readonly canFire?: () => boolean;
  /** Optional per-entry gate (e.g. skip paused crews without deleting or burning `maxRuns`). */
  readonly canFireEntry?: (entry: SavedTimerEntry) => boolean;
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

/** Creates a durable scheduler over `options.store` that publishes `schedule.due` events and catches up overdue entries on `start()` per `missedPolicy`. */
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

  function isEligible(entry: SavedTimerEntry): boolean {
    if (entry.exhausted) {
      return false;
    }
    return options.canFireEntry ? options.canFireEntry(entry) : true;
  }

  function advanceOrRemoveEntry(
    entry: SavedTimerEntry,
    now: number,
    countedFire: boolean,
  ): boolean {
    const nextRunCount = (entry.runCount ?? 0) + (countedFire ? 1 : 0);
    const maxRunsReached =
      entry.trigger.maxRuns !== undefined && nextRunCount >= entry.trigger.maxRuns;
    if (!isRecurringScheduleTrigger(entry.trigger)) {
      options.store.removeTimer(entry.crewId, entry.triggerId, entry.workItemId);
      return false;
    }
    const nextDue = maxRunsReached ? null : computeNextTriggerFireMs(entry.trigger, now);
    if (nextDue === null) {
      if (entry.workItemId) {
        options.store.removeTimer(entry.crewId, entry.triggerId, entry.workItemId);
      } else {
        options.store.upsertTimer({
          ...entry,
          runCount: nextRunCount,
          exhausted: true,
        });
      }
      return true;
    }
    options.store.upsertTimer({
      ...entry,
      dueAt: nextDue,
      runCount: nextRunCount,
    });
    return false;
  }

  async function runFlush(isCatchUp: boolean): Promise<number> {
    if (!running || (options.canFire && !options.canFire())) {
      return 0;
    }
    const now = nowMs();
    const dueEntries = options.store
      .listTimers()
      .filter((entry) => isEligible(entry) && entry.dueAt <= now);
    let fired = 0;

    try {
      for (const entry of dueEntries) {
        if (!running || (options.canFire && !options.canFire())) {
          break;
        }
        const stillLive = options.store
          .listTimers(entry.crewId)
          .some(
            (cur) =>
              cur.triggerId === entry.triggerId &&
              (cur.workItemId ?? "") === (entry.workItemId ?? "") &&
              cur.dueAt === entry.dueAt &&
              isEligible(cur),
          );
        if (!stillLive) {
          continue;
        }
        if (isCatchUp && entry.trigger.missedPolicy === "skip") {
          advanceOrRemoveEntry(entry, now, false);
          continue;
        }
        const exhausted = advanceOrRemoveEntry(entry, now, true);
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
            ...(exhausted ? { exhausted: true } : {}),
            ...(entry.payload ? { payload: entry.payload } : {}),
          },
        });
      }
    } finally {
      arm();
    }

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
    if (!running || (options.canFire && !options.canFire())) {
      return;
    }
    const earliest = options.store.listTimers().find((entry) => isEligible(entry));
    if (!earliest) {
      return;
    }
    const delay = Math.min(MAX_SAFE_TIMEOUT_MS, Math.max(0, Math.ceil(earliest.dueAt - nowMs())));
    timerHandle = setTimeout(() => {
      timerHandle = null;
      if (!running) {
        return;
      }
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
      const earliest = options.store.listTimers().find((entry) => isEligible(entry));
      return earliest ? earliest.dueAt : null;
    },
  };
}
