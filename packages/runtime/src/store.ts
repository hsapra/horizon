import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type OutboxStatus = "pending" | "sent" | "retryable" | "uncertain_reconcile";

export interface OutboxRecord {
  readonly idempotencyKey: string;
  readonly runId: string;
  readonly stepKey: string;
  readonly crewId?: string;
  readonly actionType: string;
  readonly idempotent: boolean;
  readonly status: OutboxStatus;
  readonly hostAttested?: boolean;
  readonly payloadDigest?: string;
  readonly externalReceiptId?: string;
  /** Epoch ms when the host began an external connector call (distinguishes queued vs crashed mid-flight). */
  readonly executionStartedAtMs?: number;
  readonly reconciledAtMs?: number;
  readonly result?: unknown;
  readonly error?: string;
  readonly updatedAt: number;
}

export type ApprovalRequestStatus =
  | "open"
  | "executing"
  | "executed"
  | "rejected"
  | "revoked"
  | "expired"
  | "uncertain_reconcile";

export interface PendingApprovalRecord {
  readonly itemId: string;
  readonly idempotencyKey: string;
  readonly runId: string;
  readonly crewId: string;
  readonly tool: string;
  /** Frozen, secret-free payload snapshot approved by a human. */
  readonly args: Record<string, unknown>;
  /** SHA-256 hex digest over canonical `{ crewId, tool, args, scope, workItemId, workItemRevision }`. */
  readonly payloadDigest: string;
  readonly requestedByActor: string;
  readonly assignedApproverId?: string;
  readonly assignedApproverName?: string;
  readonly allowedRoles: readonly ("admin" | "builder" | "member")[];
  readonly allowedTeams?: readonly string[];
  readonly scope: "service" | "personal";
  readonly scopedUserId?: string;
  readonly workItemId?: string;
  readonly workItemRevision?: number;
  readonly idempotent: boolean;
  readonly createdAtMs: number;
  readonly expiresAtMs?: number;
  readonly status: ApprovalRequestStatus;
  readonly resolvedAtMs?: number;
  readonly resolvedByActorId?: string;
  readonly receipt?: unknown;
  readonly error?: string;
  /** Host-keyed HMAC-SHA256 integrity tag covering immutable approval fields. */
  readonly integrityMac?: string;
}

export interface SpendRecord {
  readonly crewId: string;
  readonly amountUsd: number;
  readonly timestampMs: number;
  readonly source?: string;
}

export interface CrewWakeState {
  readonly crewId: string;
  readonly status: "waiting" | "blocked" | "needs_human_input";
  readonly reason?: string;
  readonly waitingOn?: string;
  readonly waitingDependency?: string;
  readonly dueAtMs?: number;
  readonly workItemId?: string;
  readonly workItemRevision?: number;
  readonly ownerRole?: string;
  readonly missingEvidence?: readonly string[];
  readonly updatedAtMs: number;
}

export interface WorkItemClaim {
  readonly crewId: string;
  readonly itemKey: string;
  readonly ownerId: string;
  readonly ownerRole: string;
  readonly claimedAtMs: number;
  readonly leaseExpiresAtMs: number;
  readonly expectedRevision: number;
}

export interface RolloutJournalRecord {
  readonly id: string;
  readonly proposalId: string;
  readonly crewId: string;
  readonly action: "activate" | "rollback";
  readonly status: "in_progress" | "completed" | "failed";
  readonly targetPath: string;
  readonly baseContentHash?: string | null;
  readonly proposedContentHash?: string;
  readonly previousContent?: string | null;
  readonly proposedContent?: string;
  readonly outstandingOutboxKeys: readonly string[];
  readonly startedAtMs: number;
  readonly completedAtMs?: number;
  readonly error?: string;
}

export interface RuntimeStore {
  getStep(runId: string, stepKey: string): { readonly found: boolean; readonly value?: unknown };
  saveStep(runId: string, stepKey: string, value: unknown): void;
  getOutbox(idempotencyKey: string): OutboxRecord | undefined;
  listOutbox(): readonly OutboxRecord[];
  saveOutbox(record: OutboxRecord): void;
  saveApprovalRequest(record: PendingApprovalRecord): void;
  getApprovalRequest(itemId: string): PendingApprovalRecord | undefined;
  listApprovalRequests(filter?: {
    readonly crewId?: string;
    readonly status?: ApprovalRequestStatus;
  }): readonly PendingApprovalRecord[];
  updateApprovalStatus(
    itemId: string,
    patch: {
      readonly status: ApprovalRequestStatus;
      readonly resolvedAtMs?: number;
      readonly resolvedByActorId?: string;
      readonly receipt?: unknown;
      readonly error?: string;
    },
  ): PendingApprovalRecord | undefined;
  recordSpend(crewId: string, amountUsd: number, timestampMs: number, source?: string): void;
  spentSince(crewId: string, sinceMs: number): number;
  /** Authoritative total spend across ALL crews and background work since `sinceMs`. */
  spentTotalSince(sinceMs: number): number;
  getCrewWakeState(crewId: string): CrewWakeState | undefined;
  saveCrewWakeState(wakeState: CrewWakeState): void;
  clearCrewWakeState(crewId: string): void;
  hasConsumedWake(dedupeKey: string): boolean;
  markWakeConsumed(dedupeKey: string, atMs: number): void;
  tryClaimWorkItem(
    claim: WorkItemClaim,
    nowMs: number,
  ):
    | { readonly ok: true; readonly claim: WorkItemClaim; readonly recoveredAbandoned: boolean }
    | { readonly ok: false; readonly holder: WorkItemClaim };
  releaseWorkItemClaim(crewId: string, itemKey: string, ownerId: string): boolean;
  getWorkItemClaim(crewId: string, itemKey: string): WorkItemClaim | undefined;
  saveRolloutJournal(record: RolloutJournalRecord): void;
  getRolloutJournal(id: string): RolloutJournalRecord | undefined;
  listRolloutJournal(filter?: {
    readonly crewId?: string;
    readonly status?: RolloutJournalRecord["status"];
  }): readonly RolloutJournalRecord[];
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
  wakeStates: Record<string, CrewWakeState>;
  consumedWakes: Record<string, number>;
  approvals: Record<string, PendingApprovalRecord>;
  claims: Record<string, WorkItemClaim>;
  rolloutJournal: Record<string, RolloutJournalRecord>;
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
    listOutbox() {
      return Object.values(state.outbox);
    },
    saveOutbox(record) {
      state.outbox[record.idempotencyKey] = record;
      flush();
    },
    saveApprovalRequest(record) {
      const existing = state.approvals[record.itemId];
      // Immutable once persisted: never silently overwrite an existing approval's payload/digest/scope.
      if (existing && existing.status !== "open") {
        return;
      }
      state.approvals[record.itemId] = record;
      flush();
    },
    getApprovalRequest(itemId) {
      return state.approvals[itemId];
    },
    listApprovalRequests(filter) {
      return Object.values(state.approvals).filter((r) => {
        if (filter?.crewId && r.crewId !== filter.crewId) {
          return false;
        }
        if (filter?.status && r.status !== filter.status) {
          return false;
        }
        return true;
      });
    },
    updateApprovalStatus(itemId, patch) {
      const existing = state.approvals[itemId];
      if (!existing) {
        return undefined;
      }
      const next: PendingApprovalRecord = {
        ...existing,
        status: patch.status,
        ...(patch.resolvedAtMs !== undefined ? { resolvedAtMs: patch.resolvedAtMs } : {}),
        ...(patch.resolvedByActorId ? { resolvedByActorId: patch.resolvedByActorId } : {}),
        ...(patch.receipt !== undefined ? { receipt: patch.receipt } : {}),
        ...(patch.error !== undefined ? { error: patch.error } : {}),
      };
      state.approvals[itemId] = next;
      flush();
      return next;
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
    getCrewWakeState(crewId) {
      return state.wakeStates[crewId];
    },
    saveCrewWakeState(wakeState) {
      state.wakeStates[wakeState.crewId] = wakeState;
      flush();
    },
    clearCrewWakeState(crewId) {
      if (Object.prototype.hasOwnProperty.call(state.wakeStates, crewId)) {
        delete state.wakeStates[crewId];
        flush();
      }
    },
    hasConsumedWake(dedupeKey) {
      return Object.prototype.hasOwnProperty.call(state.consumedWakes, dedupeKey);
    },
    markWakeConsumed(dedupeKey, atMs) {
      state.consumedWakes[dedupeKey] = atMs;
      // Keep bounded while retaining recent wake deduplication records across restarts.
      const keys = Object.keys(state.consumedWakes);
      if (keys.length > 2_000) {
        const sorted = keys.sort(
          (a, b) => (state.consumedWakes[a] ?? 0) - (state.consumedWakes[b] ?? 0),
        );
        for (const oldKey of sorted.slice(0, keys.length - 1_500)) {
          delete state.consumedWakes[oldKey];
        }
      }
      flush();
    },
    tryClaimWorkItem(claim, nowMs) {
      const key = `${claim.crewId}::${claim.itemKey}`;
      const existing = state.claims[key];
      if (existing && existing.ownerId !== claim.ownerId && existing.leaseExpiresAtMs > nowMs) {
        return { ok: false, holder: existing };
      }
      const recoveredAbandoned = Boolean(
        existing && existing.ownerId !== claim.ownerId && existing.leaseExpiresAtMs <= nowMs,
      );
      state.claims[key] = claim;
      flush();
      return { ok: true, claim, recoveredAbandoned };
    },
    releaseWorkItemClaim(crewId, itemKey, ownerId) {
      const key = `${crewId}::${itemKey}`;
      const existing = state.claims[key];
      if (!existing || existing.ownerId !== ownerId) {
        return false;
      }
      delete state.claims[key];
      flush();
      return true;
    },
    getWorkItemClaim(crewId, itemKey) {
      return state.claims[`${crewId}::${itemKey}`];
    },
    saveRolloutJournal(record) {
      state.rolloutJournal[record.id] = record;
      flush();
    },
    getRolloutJournal(id) {
      return state.rolloutJournal[id];
    },
    listRolloutJournal(filter) {
      return Object.values(state.rolloutJournal).filter(
        (rec) =>
          (!filter?.crewId || rec.crewId === filter.crewId) &&
          (!filter?.status || rec.status === filter.status),
      );
    },
  };
}

function loadInitial(filePath?: string): PersistedState {
  if (filePath && existsSync(filePath)) {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as Partial<PersistedState>;
    return {
      steps: raw.steps ?? {},
      outbox: raw.outbox ?? {},
      spend: raw.spend ?? [],
      wakeStates: raw.wakeStates ?? {},
      consumedWakes: raw.consumedWakes ?? {},
      approvals: raw.approvals ?? {},
      claims: raw.claims ?? {},
      rolloutJournal: raw.rolloutJournal ?? {},
    };
  }
  return {
    steps: {},
    outbox: {},
    spend: [],
    wakeStates: {},
    consumedWakes: {},
    approvals: {},
    claims: {},
    rolloutJournal: {},
  };
}
