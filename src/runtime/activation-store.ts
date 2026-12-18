import type { DatabaseSync } from "node:sqlite";
import {
  type GoalId,
  type PrincipalId,
  type UtcTimestamp,
  compareUtcTimestamps,
} from "../core/ids.js";
import type { ActivationTurnSummary } from "./model-provider.js";

export type ActivationStatus =
  | "running"
  | "completed"
  | "suspended"
  | "failed"
  | "budget_exhausted"
  | "max_turns_reached";

export type ActivationRecord = {
  readonly activationId: string;
  readonly goalId: GoalId;
  readonly principalId: PrincipalId;
  readonly policyVersion: string;
  readonly capabilityVersions: readonly { readonly id: string; readonly version: string }[];
  readonly knowledgeVersions: readonly { readonly claimId: string; readonly version: number }[];
  readonly status: ActivationStatus;
  readonly turnsExecuted: number;
  readonly maxTurns: number;
  readonly turns: readonly ActivationTurnSummary[];
  readonly finalOutput?: unknown;
  readonly startedAt: UtcTimestamp;
  readonly finishedAt?: UtcTimestamp;
};

export type WakeConditionKind = "timer" | "observation" | "external_event" | "manual";
export type WakeConditionStatus = "pending" | "triggered" | "cancelled";

export type WakeConditionRecord = {
  readonly wakeId: string;
  readonly goalId: GoalId;
  readonly activationId?: string;
  readonly kind: WakeConditionKind;
  readonly wakeAt?: UtcTimestamp;
  readonly eventTopic?: string;
  readonly reason: string;
  readonly status: WakeConditionStatus;
  readonly createdAt: UtcTimestamp;
  readonly triggeredAt?: UtcTimestamp;
};

export type ActivationStore = {
  readonly saveActivation: (record: ActivationRecord) => void;
  readonly getActivation: (activationId: string) => ActivationRecord | undefined;
  readonly listActivations: (goalId?: GoalId) => readonly ActivationRecord[];
  readonly saveWakeCondition: (record: WakeConditionRecord) => void;
  readonly listWakeConditions: (
    goalId?: GoalId,
    status?: WakeConditionStatus,
  ) => readonly WakeConditionRecord[];
  readonly triggerDueWakeConditions: (params: {
    readonly now: UtcTimestamp;
    readonly goalId?: GoalId;
    readonly eventTopic?: string;
  }) => readonly WakeConditionRecord[];
  readonly cancelGoalWakeConditions: (goalId: GoalId) => number;
};

function rowToActivation(row: Record<string, unknown>): ActivationRecord {
  return {
    activationId: String(row.activation_id),
    goalId: row.goal_id as GoalId,
    principalId: row.principal_id as PrincipalId,
    policyVersion: String(row.policy_version),
    capabilityVersions: JSON.parse(String(row.capability_versions_json)) as readonly {
      readonly id: string;
      readonly version: string;
    }[],
    knowledgeVersions: JSON.parse(String(row.knowledge_versions_json)) as readonly {
      readonly claimId: string;
      readonly version: number;
    }[],
    status: row.status as ActivationStatus,
    turnsExecuted: Number(row.turns_executed),
    maxTurns: Number(row.max_turns),
    turns: JSON.parse(String(row.trace_json)) as readonly ActivationTurnSummary[],
    ...(row.final_output_json !== null
      ? { finalOutput: JSON.parse(String(row.final_output_json)) as unknown }
      : {}),
    startedAt: row.started_at as UtcTimestamp,
    ...(row.finished_at !== null ? { finishedAt: row.finished_at as UtcTimestamp } : {}),
  };
}

function rowToWake(row: Record<string, unknown>): WakeConditionRecord {
  return {
    wakeId: String(row.wake_id),
    goalId: row.goal_id as GoalId,
    ...(row.activation_id !== null ? { activationId: String(row.activation_id) } : {}),
    kind: row.kind as WakeConditionKind,
    ...(row.wake_at !== null ? { wakeAt: row.wake_at as UtcTimestamp } : {}),
    ...(row.event_topic !== null ? { eventTopic: String(row.event_topic) } : {}),
    reason: String(row.reason),
    status: row.status as WakeConditionStatus,
    createdAt: row.created_at as UtcTimestamp,
    ...(row.triggered_at !== null ? { triggeredAt: row.triggered_at as UtcTimestamp } : {}),
  };
}

export function createSqliteActivationStore(db: DatabaseSync): ActivationStore {
  const upsertActivation = db.prepare(`
    INSERT INTO activations (
      activation_id, goal_id, principal_id, policy_version, capability_versions_json,
      knowledge_versions_json, status, turns_executed, max_turns, trace_json,
      final_output_json, started_at, finished_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(activation_id) DO UPDATE SET
      status = excluded.status,
      turns_executed = excluded.turns_executed,
      trace_json = excluded.trace_json,
      final_output_json = excluded.final_output_json,
      finished_at = excluded.finished_at
  `);

  const upsertWake = db.prepare(`
    INSERT INTO wake_conditions (
      wake_id, goal_id, activation_id, kind, wake_at, event_topic, reason, status, created_at, triggered_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(wake_id) DO UPDATE SET
      status = excluded.status,
      triggered_at = excluded.triggered_at
  `);

  function saveActivation(record: ActivationRecord): void {
    upsertActivation.run(
      record.activationId,
      record.goalId,
      record.principalId,
      record.policyVersion,
      JSON.stringify(record.capabilityVersions),
      JSON.stringify(record.knowledgeVersions),
      record.status,
      record.turnsExecuted,
      record.maxTurns,
      JSON.stringify(record.turns),
      record.finalOutput !== undefined ? JSON.stringify(record.finalOutput) : null,
      record.startedAt,
      record.finishedAt ?? null,
    );
  }

  function getActivation(activationId: string): ActivationRecord | undefined {
    const row = db.prepare("SELECT * FROM activations WHERE activation_id = ?").get(activationId) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToActivation(row) : undefined;
  }

  function listActivations(goalId?: GoalId): readonly ActivationRecord[] {
    const rows = (
      goalId
        ? db
            .prepare("SELECT * FROM activations WHERE goal_id = ? ORDER BY started_at ASC")
            .all(goalId)
        : db.prepare("SELECT * FROM activations ORDER BY started_at ASC").all()
    ) as Record<string, unknown>[];
    return rows.map(rowToActivation);
  }

  function saveWakeCondition(record: WakeConditionRecord): void {
    upsertWake.run(
      record.wakeId,
      record.goalId,
      record.activationId ?? null,
      record.kind,
      record.wakeAt ?? null,
      record.eventTopic ?? null,
      record.reason,
      record.status,
      record.createdAt,
      record.triggeredAt ?? null,
    );
  }

  function listWakeConditions(
    goalId?: GoalId,
    status?: WakeConditionStatus,
  ): readonly WakeConditionRecord[] {
    if (goalId && status) {
      return (
        db
          .prepare(
            "SELECT * FROM wake_conditions WHERE goal_id = ? AND status = ? ORDER BY created_at ASC",
          )
          .all(goalId, status) as Record<string, unknown>[]
      ).map(rowToWake);
    }
    if (goalId) {
      return (
        db
          .prepare("SELECT * FROM wake_conditions WHERE goal_id = ? ORDER BY created_at ASC")
          .all(goalId) as Record<string, unknown>[]
      ).map(rowToWake);
    }
    if (status) {
      return (
        db
          .prepare("SELECT * FROM wake_conditions WHERE status = ? ORDER BY created_at ASC")
          .all(status) as Record<string, unknown>[]
      ).map(rowToWake);
    }
    return (
      db.prepare("SELECT * FROM wake_conditions ORDER BY created_at ASC").all() as Record<
        string,
        unknown
      >[]
    ).map(rowToWake);
  }

  function triggerDueWakeConditions(params: {
    readonly now: UtcTimestamp;
    readonly goalId?: GoalId;
    readonly eventTopic?: string;
  }): readonly WakeConditionRecord[] {
    const pending = listWakeConditions(params.goalId, "pending");
    const triggered: WakeConditionRecord[] = [];
    for (const wake of pending) {
      const timerDue =
        wake.kind === "timer" &&
        wake.wakeAt !== undefined &&
        compareUtcTimestamps(wake.wakeAt, params.now) <= 0;
      const topicMatch =
        (wake.kind === "observation" || wake.kind === "external_event") &&
        params.eventTopic !== undefined &&
        (wake.eventTopic === undefined || wake.eventTopic === params.eventTopic);
      if (timerDue || topicMatch) {
        const updated: WakeConditionRecord = {
          ...wake,
          status: "triggered",
          triggeredAt: params.now,
        };
        saveWakeCondition(updated);
        triggered.push(updated);
      }
    }
    return triggered;
  }

  function cancelGoalWakeConditions(goalId: GoalId): number {
    const res = db
      .prepare(
        "UPDATE wake_conditions SET status = 'cancelled' WHERE goal_id = ? AND status = 'pending'",
      )
      .run(goalId);
    return Number(res.changes ?? 0);
  }

  return {
    saveActivation,
    getActivation,
    listActivations,
    saveWakeCondition,
    listWakeConditions,
    triggerDueWakeConditions,
    cancelGoalWakeConditions,
  };
}

export function createInMemoryActivationStore(): ActivationStore {
  const activations = new Map<string, ActivationRecord>();
  const wakes = new Map<string, WakeConditionRecord>();

  return {
    saveActivation: (record) => {
      activations.set(record.activationId, record);
    },
    getActivation: (id) => activations.get(id),
    listActivations: (goalId) => {
      const all = [...activations.values()];
      return goalId ? all.filter((a) => a.goalId === goalId) : all;
    },
    saveWakeCondition: (record) => {
      wakes.set(record.wakeId, record);
    },
    listWakeConditions: (goalId, status) =>
      [...wakes.values()].filter(
        (w) => (!goalId || w.goalId === goalId) && (!status || w.status === status),
      ),
    triggerDueWakeConditions: ({ now, goalId, eventTopic }) => {
      const triggered: WakeConditionRecord[] = [];
      for (const wake of wakes.values()) {
        if (wake.status !== "pending") continue;
        if (goalId && wake.goalId !== goalId) continue;
        const timerDue =
          wake.kind === "timer" &&
          wake.wakeAt !== undefined &&
          compareUtcTimestamps(wake.wakeAt, now) <= 0;
        const topicMatch =
          (wake.kind === "observation" || wake.kind === "external_event") &&
          eventTopic !== undefined &&
          (wake.eventTopic === undefined || wake.eventTopic === eventTopic);
        if (timerDue || topicMatch) {
          const updated: WakeConditionRecord = {
            ...wake,
            status: "triggered",
            triggeredAt: now,
          };
          wakes.set(wake.wakeId, updated);
          triggered.push(updated);
        }
      }
      return triggered;
    },
    cancelGoalWakeConditions: (goalId) => {
      let count = 0;
      for (const wake of wakes.values()) {
        if (wake.goalId === goalId && wake.status === "pending") {
          wakes.set(wake.wakeId, { ...wake, status: "cancelled" });
          count += 1;
        }
      }
      return count;
    },
  };
}
