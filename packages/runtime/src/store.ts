import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { SavedTimerEntry } from "@horizon/core";

export type { SavedTimerEntry };

export type OutboxStatus = "pending" | "sent" | "retryable" | "uncertain_reconcile";

export interface OutboxRecord {
  readonly idempotencyKey: string;
  readonly runId: string;
  readonly stepKey: string;
  readonly actionType: string;
  readonly idempotent: boolean;
  readonly status: OutboxStatus;
  readonly result?: unknown;
  readonly error?: string;
  readonly updatedAt: number;
}

export interface SpendRecord {
  readonly crewId: string;
  readonly amountUsd: number;
  readonly timestampMs: number;
  readonly source?: string;
}

export interface RuntimeStore {
  getStep(runId: string, stepKey: string): { readonly found: boolean; readonly value?: unknown };
  saveStep(runId: string, stepKey: string, value: unknown): void;
  getOutbox(idempotencyKey: string): OutboxRecord | undefined;
  saveOutbox(record: OutboxRecord): void;
  recordSpend(crewId: string, amountUsd: number, timestampMs: number, source?: string): void;
  spentSince(crewId: string, sinceMs: number): number;
  /** Authoritative total spend across ALL crews and background work since `sinceMs`. */
  spentTotalSince(sinceMs: number): number;
  listTimers(crewId?: string): readonly SavedTimerEntry[];
  upsertTimer(entry: SavedTimerEntry): void;
  removeTimer(crewId: string, triggerId: string, workItemId?: string): void;
  removeTimersForCrew(crewId: string): void;
  removeTimersForWorkItem(crewId: string, workItemId: string): void;
}

export function utcDayStartMs(nowMs: number): number {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

export function utcMonthStartMs(nowMs: number): number {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

interface PersistedState {
  steps: Record<string, unknown>;
  outbox: Record<string, OutboxRecord>;
  spend: SpendRecord[];
  timers: SavedTimerEntry[];
}

function timerIdentityMatches(
  entry: SavedTimerEntry,
  crewId: string,
  triggerId: string,
  workItemId?: string,
): boolean {
  return (
    entry.crewId === crewId &&
    entry.triggerId === triggerId &&
    (entry.workItemId ?? "") === (workItemId ?? "")
  );
}

/**
 * Lightweight RuntimeStore supporting pure in-memory tests or atomic disk persistence
 * (write temp file + rename) to verify crash recovery across process restarts.
 */
export function createRuntimeStore(filePath?: string): RuntimeStore {
  const state = loadInitial(filePath);

  function flush(): void {
    if (!filePath) {
      return;
    }
    mkdirSync(dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(state), "utf8");
    renameSync(tmp, filePath);
  }

  function pruneTimers(keep: (t: SavedTimerEntry) => boolean): void {
    const before = state.timers.length;
    state.timers = state.timers.filter(keep);
    if (state.timers.length !== before) {
      flush();
    }
  }

  return {
    getStep(runId, stepKey) {
      const key = `${runId}::${stepKey}`;
      if (!Object.prototype.hasOwnProperty.call(state.steps, key)) {
        return { found: false };
      }
      return { found: true, value: state.steps[key] };
    },
    saveStep(runId, stepKey, value) {
      state.steps[`${runId}::${stepKey}`] = value;
      flush();
    },
    getOutbox(idempotencyKey) {
      return state.outbox[idempotencyKey];
    },
    saveOutbox(record) {
      state.outbox[record.idempotencyKey] = record;
      flush();
    },
    recordSpend(crewId, amountUsd, timestampMs, source) {
      if (!Number.isFinite(amountUsd) || amountUsd <= 0) {
        return;
      }
      state.spend.push({
        crewId,
        amountUsd,
        timestampMs,
        ...(source ? { source } : {}),
      });
      flush();
    },
    spentSince(crewId, sinceMs) {
      let total = 0;
      for (const entry of state.spend) {
        if (entry.crewId === crewId && entry.timestampMs >= sinceMs) {
          total += entry.amountUsd;
        }
      }
      return Number(total.toFixed(6));
    },
    spentTotalSince(sinceMs) {
      let total = 0;
      for (const entry of state.spend) {
        if (entry.timestampMs >= sinceMs) {
          total += entry.amountUsd;
        }
      }
      return Number(total.toFixed(6));
    },
    listTimers(crewId) {
      const items = crewId ? state.timers.filter((t) => t.crewId === crewId) : state.timers;
      return [...items].sort((a, b) => a.dueAt - b.dueAt);
    },
    upsertTimer(entry) {
      if (!Number.isFinite(entry.dueAt)) {
        return;
      }
      const idx = state.timers.findIndex((t) =>
        timerIdentityMatches(t, entry.crewId, entry.triggerId, entry.workItemId),
      );
      if (idx >= 0) {
        state.timers[idx] = entry;
      } else {
        state.timers.push(entry);
      }
      flush();
    },
    removeTimer(crewId, triggerId, workItemId) {
      pruneTimers((t) => !timerIdentityMatches(t, crewId, triggerId, workItemId));
    },
    removeTimersForCrew(crewId) {
      pruneTimers((t) => t.crewId !== crewId);
    },
    removeTimersForWorkItem(crewId, workItemId) {
      pruneTimers((t) => !(t.crewId === crewId && t.workItemId === workItemId));
    },
  };
}

function loadInitial(filePath?: string): PersistedState {
  if (filePath && existsSync(filePath)) {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<PersistedState>;
    return {
      steps: parsed.steps ?? {},
      outbox: parsed.outbox ?? {},
      spend: Array.isArray(parsed.spend) ? parsed.spend : [],
      timers: Array.isArray(parsed.timers)
        ? parsed.timers.filter((t): t is SavedTimerEntry =>
            Boolean(
              t &&
                typeof t === "object" &&
                typeof t.crewId === "string" &&
                typeof t.triggerId === "string" &&
                typeof t.dueAt === "number" &&
                Number.isFinite(t.dueAt) &&
                t.trigger &&
                typeof t.trigger === "object" &&
                t.trigger.kind === "schedule",
            ),
          )
        : [],
    };
  }
  return { steps: {}, outbox: {}, spend: [], timers: [] };
}
