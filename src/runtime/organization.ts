import type { DatabaseSync } from "node:sqlite";
import {
  type EvidenceId,
  type GoalId,
  type GrantId,
  type PrincipalId,
  type UtcTimestamp,
  compareUtcTimestamps,
  parseGrantId,
  parseUtcTimestamp,
} from "../core/ids.js";
import type { CallerContext, CapabilityEffectClass } from "../core/types.js";
import type { OperationalStore } from "./store.js";

export type OrganizationPattern = "single_agent" | "director_bounded_workers";

/**
 * Reusable, versioned organization policy — strictly separate from live task & strategy state.
 * Default pattern is `single_agent`; director-worker delegation is chosen only when justified.
 */
export type OrganizationPolicy = {
  readonly policyId: string;
  readonly version: string;
  readonly defaultPattern: OrganizationPattern;
  readonly maxActiveSlots: number;
  readonly maxConcurrentWorkers: number;
  readonly maxDelegationDepth: number;
  readonly leaseDurationSeconds: number;
  /** Minimum independent parallelizable hypotheses before opting into director_bounded_workers. */
  readonly parallelThreshold: number;
};

export const DEFAULT_ORGANIZATION_POLICY: OrganizationPolicy = {
  policyId: "org-policy-default",
  version: "1.0.0",
  defaultPattern: "single_agent",
  maxActiveSlots: 3,
  maxConcurrentWorkers: 3,
  maxDelegationDepth: 2,
  leaseDurationSeconds: 60,
  parallelThreshold: 2,
};

export function selectOrganizationPattern(
  policy: OrganizationPolicy,
  signals: {
    readonly independentHypothesisCount: number;
    readonly remainingBudgetRatio: number;
  },
): OrganizationPattern {
  if (
    signals.independentHypothesisCount >= policy.parallelThreshold &&
    signals.remainingBudgetRatio >= 0.35 &&
    policy.maxConcurrentWorkers >= 2
  ) {
    return "director_bounded_workers";
  }
  return policy.defaultPattern;
}

export type StrategyRecord = {
  readonly strategyId: string;
  readonly goalId: GoalId;
  readonly version: number;
  readonly policyId: string;
  readonly policyVersion: string;
  readonly pattern: OrganizationPattern;
  readonly rationale: string;
  readonly status: "active" | "revised" | "abandoned";
  readonly createdAt: UtcTimestamp;
  readonly updatedAt: UtcTimestamp;
};

export type HypothesisStatus = "open" | "supported" | "refuted" | "abandoned";

export type HypothesisRecord = {
  readonly hypothesisId: string;
  readonly goalId: GoalId;
  readonly strategyId: string;
  readonly statement: string;
  readonly status: HypothesisStatus;
  readonly evidenceIds: readonly EvidenceId[];
  readonly updatedAt: UtcTimestamp;
};

export type TaskStatus =
  | "pending"
  | "leased"
  | "waiting_children"
  | "completed"
  | "failed"
  | "cancelled";

export type TaskRecord = {
  readonly taskId: string;
  readonly goalId: GoalId;
  readonly parentTaskId?: string;
  readonly hypothesisId?: string;
  readonly depth: number;
  readonly title: string;
  readonly scope: string;
  readonly dependsOn: readonly string[];
  readonly status: TaskStatus;
  readonly assignedPrincipalId?: PrincipalId;
  readonly workerGrantId?: GrantId;
  readonly leaseId?: string;
  readonly fencingToken: number;
  readonly leaseExpiresAt?: UtcTimestamp;
  readonly createdAt: UtcTimestamp;
  readonly updatedAt: UtcTimestamp;
};

export type FindingRecord = {
  readonly findingId: string;
  readonly goalId: GoalId;
  readonly taskId: string;
  readonly hypothesisId?: string;
  readonly authorPrincipalId: PrincipalId;
  readonly fencingToken: number;
  readonly summary: string;
  readonly evidenceIds: readonly EvidenceId[];
  readonly verdict: "supports" | "refutes" | "neutral";
  readonly createdAt: UtcTimestamp;
};

export type OrgErrorCode =
  | "NOT_FOUND"
  | "LEASE_CONFLICT"
  | "STALE_FENCING_TOKEN"
  | "DEPENDENCY_UNMET"
  | "CAPACITY_EXHAUSTED"
  | "DELEGATION_BOUND_EXCEEDED"
  | "INVALID_STATE"
  | "KERNEL_REJECTED";

export type OrgResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: OrgErrorCode; readonly message: string };

function addSecondsUtc(ts: UtcTimestamp, seconds: number): UtcTimestamp {
  const out = parseUtcTimestamp(new Date(Date.parse(ts) + seconds * 1_000).toISOString());
  if (!out) throw new Error("Failed to compute lease expiry timestamp.");
  return out;
}

function rowToStrategy(row: Record<string, unknown>): StrategyRecord {
  return {
    strategyId: String(row.strategy_id),
    goalId: row.goal_id as GoalId,
    version: Number(row.version),
    policyId: String(row.policy_id),
    policyVersion: String(row.policy_version),
    pattern: row.pattern as OrganizationPattern,
    rationale: String(row.rationale),
    status: row.status as StrategyRecord["status"],
    createdAt: row.created_at as UtcTimestamp,
    updatedAt: row.updated_at as UtcTimestamp,
  };
}

function rowToHypothesis(row: Record<string, unknown>): HypothesisRecord {
  return {
    hypothesisId: String(row.hypothesis_id),
    goalId: row.goal_id as GoalId,
    strategyId: String(row.strategy_id),
    statement: String(row.statement),
    status: row.status as HypothesisStatus,
    evidenceIds: JSON.parse(String(row.evidence_ids_json)) as readonly EvidenceId[],
    updatedAt: row.updated_at as UtcTimestamp,
  };
}

function rowToTask(row: Record<string, unknown>): TaskRecord {
  return {
    taskId: String(row.task_id),
    goalId: row.goal_id as GoalId,
    ...(row.parent_task_id !== null ? { parentTaskId: String(row.parent_task_id) } : {}),
    ...(row.hypothesis_id !== null ? { hypothesisId: String(row.hypothesis_id) } : {}),
    depth: Number(row.depth),
    title: String(row.title),
    scope: String(row.scope),
    dependsOn: JSON.parse(String(row.depends_on_json)) as readonly string[],
    status: row.status as TaskStatus,
    ...(row.assigned_principal_id !== null
      ? { assignedPrincipalId: row.assigned_principal_id as PrincipalId }
      : {}),
    ...(row.worker_grant_id !== null ? { workerGrantId: row.worker_grant_id as GrantId } : {}),
    ...(row.lease_id !== null ? { leaseId: String(row.lease_id) } : {}),
    fencingToken: Number(row.fencing_token),
    ...(row.lease_expires_at !== null
      ? { leaseExpiresAt: row.lease_expires_at as UtcTimestamp }
      : {}),
    createdAt: row.created_at as UtcTimestamp,
    updatedAt: row.updated_at as UtcTimestamp,
  };
}

function rowToFinding(row: Record<string, unknown>): FindingRecord {
  return {
    findingId: String(row.finding_id),
    goalId: row.goal_id as GoalId,
    taskId: String(row.task_id),
    ...(row.hypothesis_id !== null ? { hypothesisId: String(row.hypothesis_id) } : {}),
    authorPrincipalId: row.author_principal_id as PrincipalId,
    fencingToken: Number(row.fencing_token),
    summary: String(row.summary),
    evidenceIds: JSON.parse(String(row.evidence_ids_json)) as readonly EvidenceId[],
    verdict: row.verdict as FindingRecord["verdict"],
    createdAt: row.created_at as UtcTimestamp,
  };
}

export type OrganizationManager = {
  readonly policy: OrganizationPolicy;
  readonly createStrategy: (params: {
    readonly goalId: GoalId;
    readonly pattern: OrganizationPattern;
    readonly rationale: string;
    readonly now: UtcTimestamp;
  }) => Promise<StrategyRecord>;
  readonly addHypothesis: (params: {
    readonly goalId: GoalId;
    readonly strategyId: string;
    readonly statement: string;
    readonly now: UtcTimestamp;
  }) => Promise<HypothesisRecord>;
  readonly updateHypothesisStatus: (params: {
    readonly hypothesisId: string;
    readonly status: HypothesisStatus;
    readonly evidenceIds?: readonly EvidenceId[];
    readonly now: UtcTimestamp;
  }) => Promise<OrgResult<HypothesisRecord>>;
  readonly createTask: (params: {
    readonly goalId: GoalId;
    readonly title: string;
    readonly scope: string;
    readonly hypothesisId?: string;
    readonly dependsOn?: readonly string[];
    readonly now: UtcTimestamp;
  }) => Promise<TaskRecord>;
  readonly delegateSubtask: (params: {
    readonly caller: CallerContext;
    readonly parentTaskId: string;
    readonly parentGrantId: GrantId;
    readonly workerPrincipalId: PrincipalId;
    readonly title: string;
    readonly scope: string;
    readonly hypothesisId?: string;
    readonly dependsOn?: readonly string[];
    readonly allowedCapabilities: readonly string[];
    readonly allowedScopes: readonly string[];
    readonly allowedEffectClasses: readonly CapabilityEffectClass[];
    readonly expiresAt?: UtcTimestamp;
    readonly now: UtcTimestamp;
  }) => Promise<OrgResult<{ readonly task: TaskRecord; readonly grantId: GrantId }>>;
  readonly claimTaskLease: (params: {
    readonly taskId: string;
    readonly principalId: PrincipalId;
    readonly now: UtcTimestamp;
    readonly leaseDurationSeconds?: number;
  }) => Promise<OrgResult<TaskRecord>>;
  readonly suspendParentForChildren: (params: {
    readonly parentTaskId: string;
    readonly principalId: PrincipalId;
    readonly fencingToken: number;
    readonly now: UtcTimestamp;
  }) => Promise<OrgResult<TaskRecord>>;
  readonly recordFinding: (params: {
    readonly taskId: string;
    readonly principalId: PrincipalId;
    readonly fencingToken: number;
    readonly summary: string;
    readonly evidenceIds: readonly EvidenceId[];
    readonly verdict: "supports" | "refutes" | "neutral";
    readonly now: UtcTimestamp;
  }) => Promise<OrgResult<FindingRecord>>;
  readonly completeTask: (params: {
    readonly taskId: string;
    readonly principalId: PrincipalId;
    readonly fencingToken: number;
    readonly status?: "completed" | "failed";
    readonly now: UtcTimestamp;
  }) => Promise<OrgResult<TaskRecord>>;
  readonly reviseStrategy: (params: {
    readonly caller: CallerContext;
    readonly goalId: GoalId;
    readonly newPattern: OrganizationPattern;
    readonly rationale: string;
    readonly abandonHypothesisIds?: readonly string[];
    readonly cancelTaskIds?: readonly string[];
    readonly reassignTaskIds?: readonly {
      readonly taskId: string;
      readonly newPrincipalId: PrincipalId;
    }[];
    readonly now: UtcTimestamp;
  }) => Promise<
    OrgResult<{ readonly strategy: StrategyRecord; readonly revokedGrantIds: readonly GrantId[] }>
  >;
  readonly cancelTaskSubtree: (params: {
    readonly caller: CallerContext;
    readonly taskId: string;
    readonly now: UtcTimestamp;
  }) => Promise<
    OrgResult<{
      readonly cancelledTaskIds: readonly string[];
      readonly revokedGrantIds: readonly GrantId[];
    }>
  >;
  readonly getTask: (taskId: string) => TaskRecord | undefined;
  readonly listTasks: (goalId: GoalId) => readonly TaskRecord[];
  readonly listStrategies: (goalId: GoalId) => readonly StrategyRecord[];
  readonly listHypotheses: (goalId: GoalId) => readonly HypothesisRecord[];
  readonly listFindings: (goalId: GoalId) => readonly FindingRecord[];
  readonly getActiveLeaseCount: (goalId: GoalId, now: UtcTimestamp) => number;
};

/**
 * Durable SQLite adaptive organization manager implementing exclusive fenced task leases (I04),
 * waiting-parent capacity release, bounded delegation with kernel-attenuated child grants (I02),
 * history-preserving strategy revision & reassignment (I13), and recursive parent cancellation.
 *
 * Cognitive strategy and task state lives completely outside the protected 5-state kernel (ADR-001).
 */
export function createSqliteOrganizationManager(params: {
  readonly store: OperationalStore;
  readonly db: DatabaseSync;
  readonly policy?: OrganizationPolicy;
}): OrganizationManager {
  const { store, db } = params;
  const policy = params.policy ?? DEFAULT_ORGANIZATION_POLICY;

  function getTask(taskId: string): TaskRecord | undefined {
    const row = db.prepare("SELECT * FROM tasks WHERE task_id = ?").get(taskId) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToTask(row) : undefined;
  }

  function listTasks(goalId: GoalId): readonly TaskRecord[] {
    return (
      db
        .prepare("SELECT * FROM tasks WHERE goal_id = ? ORDER BY created_at ASC, task_id ASC")
        .all(goalId) as Record<string, unknown>[]
    ).map(rowToTask);
  }

  function listStrategies(goalId: GoalId): readonly StrategyRecord[] {
    return (
      db
        .prepare("SELECT * FROM strategies WHERE goal_id = ? ORDER BY version ASC")
        .all(goalId) as Record<string, unknown>[]
    ).map(rowToStrategy);
  }

  function listHypotheses(goalId: GoalId): readonly HypothesisRecord[] {
    return (
      db
        .prepare("SELECT * FROM hypotheses WHERE goal_id = ? ORDER BY hypothesis_id ASC")
        .all(goalId) as Record<string, unknown>[]
    ).map(rowToHypothesis);
  }

  function listFindings(goalId: GoalId): readonly FindingRecord[] {
    return (
      db.prepare("SELECT * FROM findings WHERE goal_id = ? ORDER BY seq ASC").all(goalId) as Record<
        string,
        unknown
      >[]
    ).map(rowToFinding);
  }

  function getActiveLeaseCount(goalId: GoalId, now: UtcTimestamp): number {
    const tasks = listTasks(goalId);
    let count = 0;
    for (const t of tasks) {
      if (
        t.status === "leased" &&
        t.leaseExpiresAt !== undefined &&
        compareUtcTimestamps(now, t.leaseExpiresAt) < 0
      ) {
        count += 1;
      }
    }
    return count;
  }

  function maybeWakeWaitingParent(parentTaskId: string | undefined, now: UtcTimestamp): void {
    if (!parentTaskId) return;
    const parent = getTask(parentTaskId);
    if (!parent || parent.status !== "waiting_children") return;
    const children = db
      .prepare("SELECT status FROM tasks WHERE parent_task_id = ?")
      .all(parentTaskId) as { readonly status: TaskStatus }[];
    const allTerminal =
      children.length > 0 &&
      children.every(
        (c) => c.status === "completed" || c.status === "failed" || c.status === "cancelled",
      );
    if (allTerminal) {
      db.prepare("UPDATE tasks SET status = 'pending', updated_at = ? WHERE task_id = ?").run(
        now,
        parentTaskId,
      );
    }
  }

  function assertValidActiveLease(
    task: TaskRecord | undefined,
    principalId: PrincipalId,
    fencingToken: number,
    now: UtcTimestamp,
  ): OrgResult<TaskRecord> {
    if (!task) {
      return { ok: false, code: "NOT_FOUND", message: "Task not found." };
    }
    if (task.status !== "leased") {
      return {
        ok: false,
        code: "INVALID_STATE",
        message: `Task "${task.taskId}" is in "${task.status}" state (not actively leased).`,
      };
    }
    if (task.fencingToken !== fencingToken || task.assignedPrincipalId !== principalId) {
      return {
        ok: false,
        code: "STALE_FENCING_TOKEN",
        message: `Stale worker write rejected for task "${task.taskId}" (got token=${fencingToken}, current=${task.fencingToken}).`,
      };
    }
    if (task.leaseExpiresAt && compareUtcTimestamps(now, task.leaseExpiresAt) >= 0) {
      return {
        ok: false,
        code: "STALE_FENCING_TOKEN",
        message: `Lease expired for task "${task.taskId}" at ${task.leaseExpiresAt}.`,
      };
    }
    return { ok: true, value: task };
  }

  function cancelSubtreeInternal(
    taskId: string,
    caller: CallerContext,
    now: UtcTimestamp,
  ): { readonly cancelledTaskIds: string[]; readonly revokedGrantIds: GrantId[] } {
    const queue = [taskId];
    const cancelledTaskIds: string[] = [];
    const revokedGrantIds: GrantId[] = [];
    const visited = new Set<string>();

    while (queue.length > 0) {
      const currentId = queue.shift();
      if (!currentId || visited.has(currentId)) continue;
      visited.add(currentId);

      const task = getTask(currentId);
      if (!task) continue;
      if (task.status !== "completed" && task.status !== "cancelled") {
        db.prepare(
          "UPDATE tasks SET status = 'cancelled', lease_id = NULL, lease_expires_at = NULL, updated_at = ? WHERE task_id = ?",
        ).run(now, currentId);
        cancelledTaskIds.push(currentId);
      }

      if (task.workerGrantId) {
        const grant = store.getState().grants.get(task.workerGrantId);
        if (grant && !grant.revoked) {
          const rev = store.applyCommand({
            kind: "RevokeGrant",
            caller,
            now,
            grantId: task.workerGrantId,
          });
          if (rev.ok) {
            revokedGrantIds.push(task.workerGrantId);
          }
        }
      }

      const children = db
        .prepare("SELECT task_id FROM tasks WHERE parent_task_id = ?")
        .all(currentId) as { readonly task_id: string }[];
      for (const child of children) {
        queue.push(child.task_id);
      }
    }

    return { cancelledTaskIds, revokedGrantIds };
  }

  return {
    policy,

    createStrategy: (p) =>
      store.runSerialized(() => {
        const existing = listStrategies(p.goalId);
        const version = existing.length + 1;
        const strategyId = `strat-${store.nextSequence("strategy")}`;
        db.prepare(
          "UPDATE strategies SET status = 'revised', updated_at = ? WHERE goal_id = ? AND status = 'active'",
        ).run(p.now, p.goalId);
        db.prepare(`
          INSERT INTO strategies (
            strategy_id, goal_id, version, policy_id, policy_version, pattern, rationale, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
        `).run(
          strategyId,
          p.goalId,
          version,
          policy.policyId,
          policy.version,
          p.pattern,
          p.rationale,
          p.now,
          p.now,
        );
        return {
          strategyId,
          goalId: p.goalId,
          version,
          policyId: policy.policyId,
          policyVersion: policy.version,
          pattern: p.pattern,
          rationale: p.rationale,
          status: "active",
          createdAt: p.now,
          updatedAt: p.now,
        };
      }),

    addHypothesis: (p) =>
      store.runSerialized(() => {
        const hypothesisId = `hyp-${store.nextSequence("hypothesis")}`;
        db.prepare(`
          INSERT INTO hypotheses (hypothesis_id, goal_id, strategy_id, statement, status, evidence_ids_json, updated_at)
          VALUES (?, ?, ?, ?, 'open', '[]', ?)
        `).run(hypothesisId, p.goalId, p.strategyId, p.statement, p.now);
        return {
          hypothesisId,
          goalId: p.goalId,
          strategyId: p.strategyId,
          statement: p.statement,
          status: "open",
          evidenceIds: [],
          updatedAt: p.now,
        };
      }),

    updateHypothesisStatus: (p) =>
      store.runSerialized<OrgResult<HypothesisRecord>>(() => {
        const row = db
          .prepare("SELECT * FROM hypotheses WHERE hypothesis_id = ?")
          .get(p.hypothesisId) as Record<string, unknown> | undefined;
        if (!row) {
          return {
            ok: false,
            code: "NOT_FOUND",
            message: `Hypothesis "${p.hypothesisId}" not found.`,
          };
        }
        const current = rowToHypothesis(row);
        const mergedEvidence = p.evidenceIds
          ? [...new Set([...current.evidenceIds, ...p.evidenceIds])]
          : current.evidenceIds;
        db.prepare(
          "UPDATE hypotheses SET status = ?, evidence_ids_json = ?, updated_at = ? WHERE hypothesis_id = ?",
        ).run(p.status, JSON.stringify(mergedEvidence), p.now, p.hypothesisId);
        return {
          ok: true,
          value: {
            ...current,
            status: p.status,
            evidenceIds: mergedEvidence,
            updatedAt: p.now,
          },
        };
      }),

    createTask: (p) =>
      store.runSerialized(() => {
        const taskId = `task-${store.nextSequence("task")}`;
        const deps = p.dependsOn ?? [];
        db.prepare(`
          INSERT INTO tasks (
            task_id, goal_id, parent_task_id, hypothesis_id, depth, title, scope, depends_on_json,
            status, fencing_token, created_at, updated_at
          ) VALUES (?, ?, NULL, ?, 0, ?, ?, ?, 'pending', 0, ?, ?)
        `).run(
          taskId,
          p.goalId,
          p.hypothesisId ?? null,
          p.title,
          p.scope,
          JSON.stringify(deps),
          p.now,
          p.now,
        );
        return {
          taskId,
          goalId: p.goalId,
          ...(p.hypothesisId ? { hypothesisId: p.hypothesisId } : {}),
          depth: 0,
          title: p.title,
          scope: p.scope,
          dependsOn: deps,
          status: "pending",
          fencingToken: 0,
          createdAt: p.now,
          updatedAt: p.now,
        };
      }),

    delegateSubtask: (p) =>
      store.runSerialized<OrgResult<{ readonly task: TaskRecord; readonly grantId: GrantId }>>(
        () => {
          const parent = getTask(p.parentTaskId);
          if (!parent) {
            return {
              ok: false,
              code: "NOT_FOUND",
              message: `Parent task "${p.parentTaskId}" not found.`,
            };
          }
          if (parent.status === "cancelled" || parent.status === "completed") {
            return {
              ok: false,
              code: "INVALID_STATE",
              message: `Cannot delegate from terminal parent task "${p.parentTaskId}" (${parent.status}).`,
            };
          }
          const nextDepth = parent.depth + 1;
          if (nextDepth > policy.maxDelegationDepth) {
            return {
              ok: false,
              code: "DELEGATION_BOUND_EXCEEDED",
              message: `Delegation depth ${nextDepth} exceeds policy maxDelegationDepth=${policy.maxDelegationDepth}.`,
            };
          }
          const activeChildren = (
            db
              .prepare(
                "SELECT COUNT(*) AS cnt FROM tasks WHERE parent_task_id = ? AND status IN ('pending', 'leased', 'waiting_children')",
              )
              .get(p.parentTaskId) as { readonly cnt: number }
          ).cnt;
          if (activeChildren >= policy.maxConcurrentWorkers) {
            return {
              ok: false,
              code: "DELEGATION_BOUND_EXCEEDED",
              message: `Active child count (${activeChildren}) reached policy maxConcurrentWorkers=${policy.maxConcurrentWorkers}.`,
            };
          }

          // Issue attenuated worker grant via REAL protected kernel (enforces I02!).
          const childGrantId = parseGrantId(`grant-wk-${store.nextSequence("worker_grant")}`);
          if (!childGrantId) {
            return { ok: false, code: "KERNEL_REJECTED", message: "Invalid child grantId." };
          }
          const grantRes = store.applyCommand({
            kind: "IssueGrant",
            caller: p.caller,
            now: p.now,
            grantId: childGrantId,
            goalId: parent.goalId,
            principalId: p.workerPrincipalId,
            parentGrantId: p.parentGrantId,
            allowedCapabilities: p.allowedCapabilities,
            allowedScopes: p.allowedScopes,
            allowedEffectClasses: p.allowedEffectClasses,
            ...(p.expiresAt ? { expiresAt: p.expiresAt } : {}),
          });
          if (!grantRes.ok) {
            return {
              ok: false,
              code: "KERNEL_REJECTED",
              message: `${grantRes.error.code}: ${grantRes.error.message}`,
            };
          }

          const taskId = `task-${store.nextSequence("task")}`;
          const deps = p.dependsOn ?? [];
          db.prepare(`
          INSERT INTO tasks (
            task_id, goal_id, parent_task_id, hypothesis_id, depth, title, scope, depends_on_json,
            status, assigned_principal_id, worker_grant_id, fencing_token, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, 0, ?, ?)
        `).run(
            taskId,
            parent.goalId,
            parent.taskId,
            p.hypothesisId ?? parent.hypothesisId ?? null,
            nextDepth,
            p.title,
            p.scope,
            JSON.stringify(deps),
            p.workerPrincipalId,
            childGrantId,
            p.now,
            p.now,
          );

          const task = getTask(taskId);
          if (!task) {
            return { ok: false, code: "NOT_FOUND", message: "Inserted delegated task not found." };
          }
          return { ok: true, value: { task, grantId: childGrantId } };
        },
      ),

    claimTaskLease: (p) =>
      store.runSerialized<OrgResult<TaskRecord>>(() => {
        const task = getTask(p.taskId);
        if (!task) {
          return { ok: false, code: "NOT_FOUND", message: `Task "${p.taskId}" not found.` };
        }
        const goal = store.getState().goals.get(task.goalId);
        if (!goal || (goal.lifecycleState !== "active" && goal.lifecycleState !== "draft")) {
          return {
            ok: false,
            code: "INVALID_STATE",
            message: `Goal "${task.goalId}" is not executable (${goal?.lifecycleState ?? "missing"}).`,
          };
        }

        // Check dependencies are all completed.
        for (const depId of task.dependsOn) {
          const dep = getTask(depId);
          if (!dep || dep.status !== "completed") {
            return {
              ok: false,
              code: "DEPENDENCY_UNMET",
              message: `Task "${task.taskId}" depends on unfinished task "${depId}".`,
            };
          }
        }

        // Exclusive lease check (I04): only claim if pending OR existing lease is expired!
        if (task.status === "leased") {
          const expired =
            task.leaseExpiresAt !== undefined &&
            compareUtcTimestamps(p.now, task.leaseExpiresAt) >= 0;
          if (!expired) {
            return {
              ok: false,
              code: "LEASE_CONFLICT",
              message: `Task "${task.taskId}" already has an active exclusive lease held by "${task.assignedPrincipalId}".`,
            };
          }
        } else if (task.status !== "pending") {
          return {
            ok: false,
            code: "INVALID_STATE",
            message: `Task "${task.taskId}" cannot be leased from "${task.status}" state.`,
          };
        }

        // Enforce active capacity pool (waiting_children parents do NOT consume a slot!).
        const activeSlots = getActiveLeaseCount(task.goalId, p.now);
        if (activeSlots >= policy.maxActiveSlots) {
          return {
            ok: false,
            code: "CAPACITY_EXHAUSTED",
            message: `Active execution slots (${activeSlots}/${policy.maxActiveSlots}) exhausted for goal "${task.goalId}".`,
          };
        }

        const nextToken = task.fencingToken + 1;
        const leaseId = `lease-${store.nextSequence("task_lease")}`;
        const leaseExpiresAt = addSecondsUtc(
          p.now,
          p.leaseDurationSeconds ?? policy.leaseDurationSeconds,
        );

        db.prepare(`
          UPDATE tasks
          SET status = 'leased', assigned_principal_id = ?, lease_id = ?,
              fencing_token = ?, lease_expires_at = ?, updated_at = ?
          WHERE task_id = ?
        `).run(p.principalId, leaseId, nextToken, leaseExpiresAt, p.now, task.taskId);

        const updated = getTask(task.taskId);
        if (!updated) return { ok: false, code: "NOT_FOUND", message: "Task vanished." };
        return { ok: true, value: updated };
      }),

    suspendParentForChildren: (p) =>
      store.runSerialized<OrgResult<TaskRecord>>(() => {
        const checked = assertValidActiveLease(
          getTask(p.parentTaskId),
          p.principalId,
          p.fencingToken,
          p.now,
        );
        if (!checked.ok) return checked;

        // Release active execution slot while children run!
        db.prepare(`
          UPDATE tasks
          SET status = 'waiting_children', lease_id = NULL, lease_expires_at = NULL, updated_at = ?
          WHERE task_id = ?
        `).run(p.now, p.parentTaskId);

        const updated = getTask(p.parentTaskId);
        if (!updated) return { ok: false, code: "NOT_FOUND", message: "Parent task missing." };
        return { ok: true, value: updated };
      }),

    recordFinding: (p) =>
      store.runSerialized<OrgResult<FindingRecord>>(() => {
        const checked = assertValidActiveLease(
          getTask(p.taskId),
          p.principalId,
          p.fencingToken,
          p.now,
        );
        if (!checked.ok) return checked;
        const task = checked.value;

        // Verify all cited evidence IDs exist for this goal!
        const state = store.getState();
        for (const evId of p.evidenceIds) {
          const ev = state.evidences.get(evId);
          if (!ev || ev.goalId !== task.goalId) {
            return {
              ok: false,
              code: "NOT_FOUND",
              message: `Cited evidence "${evId}" does not exist for goal "${task.goalId}".`,
            };
          }
        }

        const findingId = `find-${store.nextSequence("finding")}`;
        db.prepare(`
          INSERT INTO findings (
            finding_id, goal_id, task_id, hypothesis_id, author_principal_id, fencing_token,
            summary, evidence_ids_json, verdict, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          findingId,
          task.goalId,
          task.taskId,
          task.hypothesisId ?? null,
          p.principalId,
          p.fencingToken,
          p.summary,
          JSON.stringify(p.evidenceIds),
          p.verdict,
          p.now,
        );

        return {
          ok: true,
          value: {
            findingId,
            goalId: task.goalId,
            taskId: task.taskId,
            ...(task.hypothesisId ? { hypothesisId: task.hypothesisId } : {}),
            authorPrincipalId: p.principalId,
            fencingToken: p.fencingToken,
            summary: p.summary,
            evidenceIds: p.evidenceIds,
            verdict: p.verdict,
            createdAt: p.now,
          },
        };
      }),

    completeTask: (p) =>
      store.runSerialized<OrgResult<TaskRecord>>(() => {
        const checked = assertValidActiveLease(
          getTask(p.taskId),
          p.principalId,
          p.fencingToken,
          p.now,
        );
        if (!checked.ok) return checked;
        const task = checked.value;
        const nextStatus = p.status ?? "completed";

        db.prepare(`
          UPDATE tasks
          SET status = ?, lease_id = NULL, lease_expires_at = NULL, updated_at = ?
          WHERE task_id = ?
        `).run(nextStatus, p.now, task.taskId);

        maybeWakeWaitingParent(task.parentTaskId, p.now);
        const updated = getTask(task.taskId);
        if (!updated) return { ok: false, code: "NOT_FOUND", message: "Task missing." };
        return { ok: true, value: updated };
      }),

    reviseStrategy: (p) =>
      store.runSerialized<
        OrgResult<{
          readonly strategy: StrategyRecord;
          readonly revokedGrantIds: readonly GrantId[];
        }>
      >(() => {
        const existing = listStrategies(p.goalId);
        const version = existing.length + 1;
        const strategyId = `strat-${store.nextSequence("strategy")}`;

        db.prepare(
          "UPDATE strategies SET status = 'revised', updated_at = ? WHERE goal_id = ? AND status = 'active'",
        ).run(p.now, p.goalId);
        db.prepare(`
          INSERT INTO strategies (
            strategy_id, goal_id, version, policy_id, policy_version, pattern, rationale, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
        `).run(
          strategyId,
          p.goalId,
          version,
          policy.policyId,
          policy.version,
          p.newPattern,
          p.rationale,
          p.now,
          p.now,
        );

        for (const hypId of p.abandonHypothesisIds ?? []) {
          db.prepare(
            "UPDATE hypotheses SET status = 'abandoned', updated_at = ? WHERE hypothesis_id = ?",
          ).run(p.now, hypId);
        }

        const revokedGrantIds: GrantId[] = [];
        for (const cancelId of p.cancelTaskIds ?? []) {
          const cancelled = cancelSubtreeInternal(cancelId, p.caller, p.now);
          revokedGrantIds.push(...cancelled.revokedGrantIds);
        }

        // Reassignment preserves 100% of verified findings & evidence history (I13),
        // while bumping fencingToken so the previous worker can no longer mutate the task!
        for (const reassign of p.reassignTaskIds ?? []) {
          const task = getTask(reassign.taskId);
          if (!task || task.status === "completed" || task.status === "cancelled") continue;
          db.prepare(`
            UPDATE tasks
            SET status = 'pending', assigned_principal_id = ?, lease_id = NULL,
                lease_expires_at = NULL, fencing_token = ?, updated_at = ?
            WHERE task_id = ?
          `).run(reassign.newPrincipalId, task.fencingToken + 1, p.now, task.taskId);
        }

        return {
          ok: true,
          value: {
            strategy: {
              strategyId,
              goalId: p.goalId,
              version,
              policyId: policy.policyId,
              policyVersion: policy.version,
              pattern: p.newPattern,
              rationale: p.rationale,
              status: "active",
              createdAt: p.now,
              updatedAt: p.now,
            },
            revokedGrantIds,
          },
        };
      }),

    cancelTaskSubtree: (p) =>
      store.runSerialized<
        OrgResult<{
          readonly cancelledTaskIds: readonly string[];
          readonly revokedGrantIds: readonly GrantId[];
        }>
      >(() => {
        const root = getTask(p.taskId);
        if (!root) {
          return { ok: false, code: "NOT_FOUND", message: `Task "${p.taskId}" not found.` };
        }
        const res = cancelSubtreeInternal(p.taskId, p.caller, p.now);
        maybeWakeWaitingParent(root.parentTaskId, p.now);
        return { ok: true, value: res };
      }),

    getTask,
    listTasks,
    listStrategies,
    listHypotheses,
    listFindings,
    getActiveLeaseCount,
  };
}
