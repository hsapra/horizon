import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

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
}

export interface RuntimeStore {
  getStep(runId: string, stepKey: string): { readonly found: boolean; readonly value?: unknown };
  saveStep(runId: string, stepKey: string, value: unknown): void;
  getOutbox(idempotencyKey: string): OutboxRecord | undefined;
  saveOutbox(record: OutboxRecord): void;
  recordSpend(crewId: string, amountUsd: number, timestampMs: number): void;
  spentSince(crewId: string, sinceMs: number): number;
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
    recordSpend(crewId, amountUsd, timestampMs) {
      state.spend.push({ crewId, amountUsd, timestampMs });
      flush();
    },
    spentSince(crewId, sinceMs) {
      let total = 0;
      for (const entry of state.spend) {
        if (entry.crewId === crewId && entry.timestampMs >= sinceMs) {
          total += entry.amountUsd;
        }
      }
      return total;
    },
  };
}

function loadInitial(filePath?: string): PersistedState {
  if (filePath && existsSync(filePath)) {
    return JSON.parse(readFileSync(filePath, "utf8")) as PersistedState;
  }
  return { steps: {}, outbox: {}, spend: [] };
}
