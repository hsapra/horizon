import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

// Old "pending" and "retryable" records may already have reached the provider.
export type OutboxStatus =
  | "awaiting_approval"
  | "pending"
  | "sent"
  | "retryable"
  | "uncertain_reconcile";

export interface OutboxRecord {
  readonly idempotencyKey: string;
  readonly runId: string;
  readonly stepKey: string;
  readonly actionType: string;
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
  };
}

function loadInitial(filePath?: string): PersistedState {
  if (filePath && existsSync(filePath)) {
    return JSON.parse(readFileSync(filePath, "utf8")) as PersistedState;
  }
  return { steps: {}, outbox: {}, spend: [] };
}
