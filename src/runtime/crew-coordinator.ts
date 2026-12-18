import type { DatabaseSync } from "node:sqlite";
import {
  type GoalId,
  type GrantId,
  type PrincipalId,
  type UtcTimestamp,
  parseGrantId,
  parsePrincipalId,
} from "../core/ids.js";
import type { CallerContext, CapabilityEffectClass } from "../core/types.js";
import type { ActivationStore, WakeConditionRecord } from "./activation-store.js";
import type { ControlledEvolutionEngine, RoutingPolicyConfig } from "./evolution.js";
import type { FindingRecord, OrganizationManager, TaskRecord } from "./organization.js";
import type { OperationalStore } from "./store.js";

export type WorkstreamStatus = "ready" | "running" | "suspended" | "completed" | "dissolved";

export type CrewWorkstreamRecord = {
  readonly workstreamId: string;
  readonly goalId: GoalId;
  readonly taskId: string;
  readonly parentTaskId: string;
  readonly parentGrantId: GrantId;
  readonly depth: number;
  readonly name: string;
  readonly mandate: string;
  readonly principalId: PrincipalId;
  readonly grantId: GrantId;
  readonly allowedCapabilities: readonly string[];
  readonly allowedScopes: readonly string[];
  readonly allowedEffectClasses: readonly CapabilityEffectClass[];
  readonly wakeTopics: readonly string[];
  readonly status: WorkstreamStatus;
  readonly budgetCapUsd: number;
  readonly spentUsd: number;
  readonly activationsRun: number;
  readonly pendingEventPayloads: readonly {
    readonly topic: string;
    readonly summary: string;
    readonly deliveredAt: UtcTimestamp;
  }[];
  readonly createdAt: UtcTimestamp;
  readonly updatedAt: UtcTimestamp;
};

export type OrgDecisionKind =
  | "stay_single_agent"
  | "spawn_workstream"
  | "recursive_delegate"
  | "restructure_workstream"
  | "dissolve_workstream"
  | "scope_expansion";

export type OrgDecisionEffectiveness = {
  readonly actualIntelligenceCostUsd: number;
  readonly observedValueDeltaUsd?: number;
  readonly findingsProduced: number;
  readonly actionsSucceeded: number;
  readonly summary: string;
  readonly recordedAt: UtcTimestamp;
};

export type OrgDecisionAuditRecord = {
  readonly decisionId: string;
  readonly goalId: GoalId;
  readonly day: number;
  readonly decisionKind: OrgDecisionKind;
  readonly actorPrincipalId: PrincipalId;
  readonly targetWorkstreamId?: string;
  readonly outstandingWorkstreams: number;
  readonly pendingOpportunitiesCount: number;
  readonly estimatedValueUsd: number;
  readonly epistemicUncertainty: "low" | "medium" | "high";
  readonly dependencies: readonly string[];
  readonly availableParallelism: number;
  readonly currentBottlenecks: readonly string[];
  readonly estimatedMarginalIntelligenceCostUsd: number;
  readonly activeRoutingPolicyVersion: string;
  readonly rationale: string;
  readonly recordedAt: UtcTimestamp;
  readonly observedEffectiveness?: OrgDecisionEffectiveness;
};

export type CoordinatorResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: string; readonly message: string };

export type CrewCoordinator = {
  readonly getEffectiveRoutingLimits: () => {
    readonly version: string;
    readonly config: RoutingPolicyConfig;
  };
  readonly spawnWorkstream: (params: {
    readonly ownerCaller: CallerContext;
    readonly goalId: GoalId;
    readonly parentTaskId: string;
    readonly parentGrantId: GrantId;
    readonly name: string;
    readonly mandate: string;
    readonly allowedCapabilities: readonly string[];
    readonly allowedScopes: readonly string[];
    readonly allowedEffectClasses: readonly CapabilityEffectClass[];
    readonly wakeTopics?: readonly string[];
    readonly budgetCapUsd: number;
    readonly now: UtcTimestamp;
  }) => Promise<CoordinatorResult<CrewWorkstreamRecord>>;
  readonly requestScopeExpansion: (params: {
    readonly ownerCaller: CallerContext;
    readonly workstreamId: string;
    readonly additionalCapabilities: readonly string[];
    readonly additionalScopes: readonly string[];
    readonly rationale: string;
    readonly now: UtcTimestamp;
  }) => Promise<CoordinatorResult<CrewWorkstreamRecord>>;
  readonly suspendWorkstreamOnEvent: (params: {
    readonly workstreamId: string;
    readonly wakeTopic: string;
    readonly wakeAt?: UtcTimestamp;
    readonly reason: string;
    readonly now: UtcTimestamp;
  }) => Promise<
    CoordinatorResult<{
      readonly workstream: CrewWorkstreamRecord;
      readonly wake: WakeConditionRecord;
    }>
  >;
  readonly deliverExternalEvent: (params: {
    readonly goalId: GoalId;
    readonly topic: string;
    readonly summary: string;
    readonly now: UtcTimestamp;
  }) => Promise<{ readonly wokenWorkstreamIds: readonly string[] }>;
  readonly dissolveWorkstream: (params: {
    readonly ownerCaller: CallerContext;
    readonly workstreamId: string;
    readonly reason: string;
    readonly now: UtcTimestamp;
  }) => Promise<
    CoordinatorResult<{
      readonly dissolvedId: string;
      readonly revokedGrantIds: readonly GrantId[];
    }>
  >;
  readonly markWorkstreamCompleted: (params: {
    readonly workstreamId: string;
    readonly spentDeltaUsd: number;
    readonly now: UtcTimestamp;
  }) => Promise<CoordinatorResult<CrewWorkstreamRecord>>;
  readonly recordWorkstreamSpend: (params: {
    readonly workstreamId: string;
    readonly spentDeltaUsd: number;
    readonly incrementActivations: boolean;
    readonly clearPendingEvents: boolean;
    readonly nextStatus?: WorkstreamStatus;
    readonly now: UtcTimestamp;
  }) => Promise<CoordinatorResult<CrewWorkstreamRecord>>;
  readonly getSharedBlackboard: (goalId: GoalId) => {
    readonly workstreams: readonly CrewWorkstreamRecord[];
    readonly recentFindings: readonly FindingRecord[];
    readonly tasks: readonly TaskRecord[];
  };
  readonly listWorkstreams: (
    goalId: GoalId,
    status?: WorkstreamStatus,
  ) => readonly CrewWorkstreamRecord[];
  readonly getWorkstream: (workstreamId: string) => CrewWorkstreamRecord | undefined;
  readonly recordOrgDecision: (
    params: Omit<OrgDecisionAuditRecord, "decisionId" | "observedEffectiveness">,
  ) => Promise<OrgDecisionAuditRecord>;
  readonly backfillOrgDecisionEffectiveness: (params: {
    readonly decisionId: string;
    readonly effectiveness: OrgDecisionEffectiveness;
  }) => Promise<CoordinatorResult<OrgDecisionAuditRecord>>;
  readonly listOrgDecisions: (goalId: GoalId) => readonly OrgDecisionAuditRecord[];
};

const DEFAULT_FALLBACK_ROUTING: RoutingPolicyConfig = {
  parallelThreshold: 2,
  minBudgetRatio: 0.2,
  maxConcurrentWorkers: 3,
};

function rowToWorkstream(row: Record<string, unknown>): CrewWorkstreamRecord {
  return {
    workstreamId: String(row.workstream_id),
    goalId: row.goal_id as GoalId,
    taskId: String(row.task_id),
    parentTaskId: String(row.parent_task_id),
    parentGrantId: row.parent_grant_id as GrantId,
    depth: Number(row.depth),
    name: String(row.name),
    mandate: String(row.mandate),
    principalId: row.principal_id as PrincipalId,
    grantId: row.grant_id as GrantId,
    allowedCapabilities: JSON.parse(String(row.allowed_capabilities_json)) as readonly string[],
    allowedScopes: JSON.parse(String(row.allowed_scopes_json)) as readonly string[],
    allowedEffectClasses: JSON.parse(
      String(row.allowed_effect_classes_json),
    ) as readonly CapabilityEffectClass[],
    wakeTopics: JSON.parse(String(row.wake_topics_json)) as readonly string[],
    status: row.status as WorkstreamStatus,
    budgetCapUsd: Number(row.budget_cap_usd),
    spentUsd: Number(row.spent_usd),
    activationsRun: Number(row.activations_run),
    pendingEventPayloads: JSON.parse(String(row.pending_events_json)) as readonly {
      readonly topic: string;
      readonly summary: string;
      readonly deliveredAt: UtcTimestamp;
    }[],
    createdAt: row.created_at as UtcTimestamp,
    updatedAt: row.updated_at as UtcTimestamp,
  };
}

function rowToDecision(row: Record<string, unknown>): OrgDecisionAuditRecord {
  return {
    decisionId: String(row.decision_id),
    goalId: row.goal_id as GoalId,
    day: Number(row.day),
    decisionKind: row.decision_kind as OrgDecisionKind,
    actorPrincipalId: row.actor_principal_id as PrincipalId,
    ...(row.target_workstream_id !== null
      ? { targetWorkstreamId: String(row.target_workstream_id) }
      : {}),
    outstandingWorkstreams: Number(row.outstanding_workstreams),
    pendingOpportunitiesCount: Number(row.pending_opportunities_count),
    estimatedValueUsd: Number(row.estimated_value_usd),
    epistemicUncertainty: row.epistemic_uncertainty as "low" | "medium" | "high",
    dependencies: JSON.parse(String(row.dependencies_json)) as readonly string[],
    availableParallelism: Number(row.available_parallelism),
    currentBottlenecks: JSON.parse(String(row.current_bottlenecks_json)) as readonly string[],
    estimatedMarginalIntelligenceCostUsd: Number(row.estimated_marginal_cost_usd),
    activeRoutingPolicyVersion: String(row.active_routing_policy_version),
    rationale: String(row.rationale),
    recordedAt: row.recorded_at as UtcTimestamp,
    ...(row.observed_effectiveness_json !== null
      ? {
          observedEffectiveness: JSON.parse(
            String(row.observed_effectiveness_json),
          ) as OrgDecisionEffectiveness,
        }
      : {}),
  };
}

/**
 * Domain-agnostic persistent asynchronous CrewCoordinator (ADR-003).
 * Lives strictly outside the protected kernel while enforcing kernel grants (`I02`),
 * fenced task leases (`I04`), finding preservation (`I13`), live evolved concurrency
 * limits (`ControlledEvolutionEngine`), and structured economic org instrumentation.
 */
export function createSqliteCrewCoordinator(params: {
  readonly store: OperationalStore;
  readonly db: DatabaseSync;
  readonly organization: OrganizationManager;
  readonly activationStore: ActivationStore;
  readonly evolution: ControlledEvolutionEngine;
}): CrewCoordinator {
  const { store, db, organization, activationStore, evolution } = params;

  db.exec(`
    CREATE TABLE IF NOT EXISTS crew_workstreams (
      workstream_id TEXT PRIMARY KEY,
      goal_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      parent_task_id TEXT NOT NULL,
      parent_grant_id TEXT NOT NULL,
      depth INTEGER NOT NULL,
      name TEXT NOT NULL,
      mandate TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      grant_id TEXT NOT NULL,
      allowed_capabilities_json TEXT NOT NULL,
      allowed_scopes_json TEXT NOT NULL,
      allowed_effect_classes_json TEXT NOT NULL,
      wake_topics_json TEXT NOT NULL,
      status TEXT NOT NULL,
      budget_cap_usd REAL NOT NULL,
      spent_usd REAL NOT NULL,
      activations_run INTEGER NOT NULL,
      pending_events_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS org_decision_audits (
      decision_id TEXT PRIMARY KEY,
      goal_id TEXT NOT NULL,
      day INTEGER NOT NULL,
      decision_kind TEXT NOT NULL,
      actor_principal_id TEXT NOT NULL,
      target_workstream_id TEXT,
      outstanding_workstreams INTEGER NOT NULL,
      pending_opportunities_count INTEGER NOT NULL,
      estimated_value_usd REAL NOT NULL,
      epistemic_uncertainty TEXT NOT NULL,
      dependencies_json TEXT NOT NULL,
      available_parallelism INTEGER NOT NULL,
      current_bottlenecks_json TEXT NOT NULL,
      estimated_marginal_cost_usd REAL NOT NULL,
      active_routing_policy_version TEXT NOT NULL,
      rationale TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      observed_effectiveness_json TEXT
    );
  `);

  function getWorkstream(workstreamId: string): CrewWorkstreamRecord | undefined {
    const row = db
      .prepare("SELECT * FROM crew_workstreams WHERE workstream_id = ?")
      .get(workstreamId) as Record<string, unknown> | undefined;
    return row ? rowToWorkstream(row) : undefined;
  }

  function listWorkstreams(
    goalId: GoalId,
    status?: WorkstreamStatus,
  ): readonly CrewWorkstreamRecord[] {
    const rows = status
      ? (db
          .prepare(
            "SELECT * FROM crew_workstreams WHERE goal_id = ? AND status = ? ORDER BY created_at ASC",
          )
          .all(goalId, status) as Record<string, unknown>[])
      : (db
          .prepare("SELECT * FROM crew_workstreams WHERE goal_id = ? ORDER BY created_at ASC")
          .all(goalId) as Record<string, unknown>[]);
    return rows.map(rowToWorkstream);
  }

  function getEffectiveRoutingLimits(): {
    readonly version: string;
    readonly config: RoutingPolicyConfig;
  } {
    const ptr = evolution.getActivePointer();
    if (!ptr) return { version: "default", config: DEFAULT_FALLBACK_ROUTING };
    const rec = evolution.getPolicyVersion(ptr.activeVersion);
    return {
      version: ptr.activeVersion,
      config: rec?.config ?? DEFAULT_FALLBACK_ROUTING,
    };
  }

  return {
    getEffectiveRoutingLimits,
    getWorkstream,
    listWorkstreams,

    spawnWorkstream: async (p) => {
      const limits = getEffectiveRoutingLimits();
      const liveWorkstreams = listWorkstreams(p.goalId).filter(
        (w) => w.status === "ready" || w.status === "running" || w.status === "suspended",
      );
      if (liveWorkstreams.length >= limits.config.maxConcurrentWorkers) {
        return {
          ok: false,
          code: "CONCURRENCY_CAP_REACHED",
          message: `Active workstreams (${liveWorkstreams.length}) reached active evolved routing limit maxConcurrentWorkers=${limits.config.maxConcurrentWorkers} (${limits.version}). Dissolve or complete a workstream first.`,
        };
      }

      const cleanName = p.name.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 20) || "crewmate";
      const seqId = store.nextSequence("crew_workstream");
      const workstreamId = `ws-${seqId}-${cleanName}`;
      const principalId = parsePrincipalId(`cm-${seqId}-${cleanName.slice(0, 12)}`) as PrincipalId;

      // Delegate via REAL OrganizationManager -> issues kernel-attenuated grant (I02) & enforces depth <= 2!
      const delegated = await organization.delegateSubtask({
        caller: p.ownerCaller,
        parentTaskId: p.parentTaskId,
        parentGrantId: p.parentGrantId,
        workerPrincipalId: principalId,
        title: `${p.name}: ${p.mandate.slice(0, 72)}`,
        scope: p.allowedScopes[0] ?? "*",
        allowedCapabilities: [...new Set(p.allowedCapabilities)],
        allowedScopes: [...new Set(p.allowedScopes)],
        allowedEffectClasses: [...new Set(p.allowedEffectClasses)],
        now: p.now,
      });
      if (!delegated.ok) {
        return { ok: false, code: delegated.code, message: delegated.message };
      }

      return store.runSerialized<CoordinatorResult<CrewWorkstreamRecord>>(() => {
        db.prepare(`
          INSERT INTO crew_workstreams (
            workstream_id, goal_id, task_id, parent_task_id, parent_grant_id, depth,
            name, mandate, principal_id, grant_id,
            allowed_capabilities_json, allowed_scopes_json, allowed_effect_classes_json,
            wake_topics_json, status, budget_cap_usd, spent_usd, activations_run,
            pending_events_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?, 0, 0, '[]', ?, ?)
        `).run(
          workstreamId,
          p.goalId,
          delegated.value.task.taskId,
          p.parentTaskId,
          p.parentGrantId,
          delegated.value.task.depth,
          p.name,
          p.mandate,
          principalId,
          delegated.value.grantId,
          JSON.stringify([...new Set(p.allowedCapabilities)]),
          JSON.stringify([...new Set(p.allowedScopes)]),
          JSON.stringify([...new Set(p.allowedEffectClasses)]),
          JSON.stringify([...new Set(p.wakeTopics ?? [])]),
          p.budgetCapUsd,
          p.now,
          p.now,
        );
        const rec = getWorkstream(workstreamId);
        if (!rec) return { ok: false, code: "NOT_FOUND", message: "Inserted workstream missing." };
        return { ok: true, value: rec };
      });
    },

    requestScopeExpansion: async (p) => {
      const ws = getWorkstream(p.workstreamId);
      if (!ws)
        return {
          ok: false,
          code: "NOT_FOUND",
          message: `Workstream "${p.workstreamId}" not found.`,
        };
      if (ws.status === "dissolved" || ws.status === "completed") {
        return {
          ok: false,
          code: "INVALID_STATE",
          message: `Workstream "${p.workstreamId}" is ${ws.status}.`,
        };
      }

      // Issue a fresh attenuated replacement grant strictly bounded by parentGrantId via REAL kernel (I02)!
      const nextCaps = [...new Set([...ws.allowedCapabilities, ...p.additionalCapabilities])];
      const nextScopes = [...new Set([...ws.allowedScopes, ...p.additionalScopes])];
      const newGrantId = parseGrantId(`grant-exp-${store.nextSequence("worker_grant")}`) as GrantId;

      return store.runSerialized<CoordinatorResult<CrewWorkstreamRecord>>(() => {
        const granted = store.applyCommand({
          kind: "IssueGrant",
          caller: p.ownerCaller,
          now: p.now,
          grantId: newGrantId,
          goalId: ws.goalId,
          principalId: ws.principalId,
          parentGrantId: ws.parentGrantId,
          allowedCapabilities: nextCaps,
          allowedScopes: nextScopes,
          allowedEffectClasses: ws.allowedEffectClasses,
        });
        if (!granted.ok) {
          return {
            ok: false,
            code: granted.error.code,
            message: `Scope expansion rejected by kernel (${granted.error.code}): ${granted.error.message}`,
          };
        }

        // Revoke superseded child grant cleanly
        store.applyCommand({
          kind: "RevokeGrant",
          caller: p.ownerCaller,
          now: p.now,
          grantId: ws.grantId,
        });

        db.prepare(`
          UPDATE crew_workstreams
          SET grant_id = ?, allowed_capabilities_json = ?, allowed_scopes_json = ?, updated_at = ?
          WHERE workstream_id = ?
        `).run(
          newGrantId,
          JSON.stringify(nextCaps),
          JSON.stringify(nextScopes),
          p.now,
          ws.workstreamId,
        );

        const updated = getWorkstream(ws.workstreamId);
        if (!updated) return { ok: false, code: "NOT_FOUND", message: "Workstream vanished." };
        return { ok: true, value: updated };
      });
    },

    suspendWorkstreamOnEvent: async (p) => {
      const ws = getWorkstream(p.workstreamId);
      if (!ws)
        return {
          ok: false,
          code: "NOT_FOUND",
          message: `Workstream "${p.workstreamId}" not found.`,
        };
      if (ws.status === "dissolved" || ws.status === "completed") {
        return {
          ok: false,
          code: "INVALID_STATE",
          message: `Cannot suspend terminal workstream "${ws.workstreamId}".`,
        };
      }

      return store.runSerialized<
        CoordinatorResult<{
          readonly workstream: CrewWorkstreamRecord;
          readonly wake: WakeConditionRecord;
        }>
      >(() => {
        const wakeId = `wake-ws-${store.nextSequence("wake_condition")}`;
        const wake: WakeConditionRecord = {
          wakeId,
          goalId: ws.goalId,
          activationId: ws.workstreamId,
          kind: "external_event",
          eventTopic: p.wakeTopic,
          ...(p.wakeAt ? { wakeAt: p.wakeAt } : {}),
          reason: p.reason,
          status: "pending",
          createdAt: p.now,
        };
        activationStore.saveWakeCondition(wake);

        const topics = [...new Set([...ws.wakeTopics, p.wakeTopic])];
        db.prepare(`
          UPDATE crew_workstreams
          SET status = 'suspended', wake_topics_json = ?, updated_at = ?
          WHERE workstream_id = ?
        `).run(JSON.stringify(topics), p.now, ws.workstreamId);

        const updated = getWorkstream(ws.workstreamId);
        if (!updated) return { ok: false, code: "NOT_FOUND", message: "Workstream vanished." };
        return { ok: true, value: { workstream: updated, wake } };
      });
    },

    deliverExternalEvent: async (p) =>
      store.runSerialized(() => {
        const woken: string[] = [];
        activationStore.triggerDueWakeConditions({ now: p.now, eventTopic: p.topic });
        const allWs = listWorkstreams(p.goalId);
        for (const ws of allWs) {
          if (ws.status === "dissolved" || ws.status === "completed") continue;
          const matchesTopic =
            ws.wakeTopics.includes("*") ||
            ws.wakeTopics.includes(p.topic) ||
            ws.wakeTopics.some((t) => p.topic.startsWith(`${t}:`));
          if (!matchesTopic) continue;

          const nextPending = [
            ...ws.pendingEventPayloads.slice(-6),
            { topic: p.topic, summary: p.summary, deliveredAt: p.now },
          ];
          db.prepare(`
            UPDATE crew_workstreams
            SET status = 'ready', pending_events_json = ?, updated_at = ?
            WHERE workstream_id = ?
          `).run(JSON.stringify(nextPending), p.now, ws.workstreamId);
          woken.push(ws.workstreamId);
        }
        return { wokenWorkstreamIds: woken };
      }),

    dissolveWorkstream: async (p) => {
      const ws = getWorkstream(p.workstreamId);
      if (!ws)
        return {
          ok: false,
          code: "NOT_FOUND",
          message: `Workstream "${p.workstreamId}" not found.`,
        };

      const cancelled = await organization.cancelTaskSubtree({
        caller: p.ownerCaller,
        taskId: ws.taskId,
        now: p.now,
      });
      if (!cancelled.ok) {
        return { ok: false, code: cancelled.code, message: cancelled.message };
      }

      return store.runSerialized<
        CoordinatorResult<{
          readonly dissolvedId: string;
          readonly revokedGrantIds: readonly GrantId[];
        }>
      >(() => {
        // Also ensure current expanded grant is revoked if different from task's original workerGrantId
        store.applyCommand({
          kind: "RevokeGrant",
          caller: p.ownerCaller,
          now: p.now,
          grantId: ws.grantId,
        });

        // Mark this workstream and any descendant workstreams dissolved while preserving verified findings (I13)!
        const cancelledTaskSet = new Set(cancelled.value.cancelledTaskIds);
        const goalWs = listWorkstreams(ws.goalId);
        for (const child of goalWs) {
          if (child.workstreamId === ws.workstreamId || cancelledTaskSet.has(child.taskId)) {
            db.prepare(
              "UPDATE crew_workstreams SET status = 'dissolved', updated_at = ? WHERE workstream_id = ?",
            ).run(p.now, child.workstreamId);
          }
        }
        return {
          ok: true,
          value: {
            dissolvedId: ws.workstreamId,
            revokedGrantIds: [...new Set([...cancelled.value.revokedGrantIds, ws.grantId])],
          },
        };
      });
    },

    markWorkstreamCompleted: async (p) =>
      store.runSerialized<CoordinatorResult<CrewWorkstreamRecord>>(() => {
        const ws = getWorkstream(p.workstreamId);
        if (!ws)
          return {
            ok: false,
            code: "NOT_FOUND",
            message: `Workstream "${p.workstreamId}" not found.`,
          };
        db.prepare(`
          UPDATE crew_workstreams
          SET status = 'completed', spent_usd = ?, updated_at = ?
          WHERE workstream_id = ?
        `).run(
          Math.round((ws.spentUsd + p.spentDeltaUsd) * 1_000_000) / 1_000_000,
          p.now,
          ws.workstreamId,
        );
        const updated = getWorkstream(ws.workstreamId);
        if (!updated) return { ok: false, code: "NOT_FOUND", message: "Workstream vanished." };
        return { ok: true, value: updated };
      }),

    recordWorkstreamSpend: async (p) =>
      store.runSerialized<CoordinatorResult<CrewWorkstreamRecord>>(() => {
        const ws = getWorkstream(p.workstreamId);
        if (!ws)
          return {
            ok: false,
            code: "NOT_FOUND",
            message: `Workstream "${p.workstreamId}" not found.`,
          };
        const nextSpent = Math.round((ws.spentUsd + p.spentDeltaUsd) * 1_000_000) / 1_000_000;
        const nextActs = ws.activationsRun + (p.incrementActivations ? 1 : 0);
        const nextStatus = p.nextStatus ?? ws.status;
        const nextEvents = p.clearPendingEvents ? "[]" : JSON.stringify(ws.pendingEventPayloads);
        db.prepare(`
          UPDATE crew_workstreams
          SET spent_usd = ?, activations_run = ?, status = ?, pending_events_json = ?, updated_at = ?
          WHERE workstream_id = ?
        `).run(nextSpent, nextActs, nextStatus, nextEvents, p.now, ws.workstreamId);
        const updated = getWorkstream(ws.workstreamId);
        if (!updated) return { ok: false, code: "NOT_FOUND", message: "Workstream vanished." };
        return { ok: true, value: updated };
      }),

    getSharedBlackboard: (goalId) => ({
      workstreams: listWorkstreams(goalId),
      recentFindings: organization.listFindings(goalId).slice(-20),
      tasks: organization.listTasks(goalId),
    }),

    recordOrgDecision: (p) =>
      store.runSerialized<OrgDecisionAuditRecord>(() => {
        const decisionId = `orgdec-${store.nextSequence("org_decision")}`;
        db.prepare(`
          INSERT INTO org_decision_audits (
            decision_id, goal_id, day, decision_kind, actor_principal_id, target_workstream_id,
            outstanding_workstreams, pending_opportunities_count, estimated_value_usd,
            epistemic_uncertainty, dependencies_json, available_parallelism,
            current_bottlenecks_json, estimated_marginal_cost_usd, active_routing_policy_version,
            rationale, recorded_at, observed_effectiveness_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
        `).run(
          decisionId,
          p.goalId,
          p.day,
          p.decisionKind,
          p.actorPrincipalId,
          p.targetWorkstreamId ?? null,
          p.outstandingWorkstreams,
          p.pendingOpportunitiesCount,
          p.estimatedValueUsd,
          p.epistemicUncertainty,
          JSON.stringify(p.dependencies),
          p.availableParallelism,
          JSON.stringify(p.currentBottlenecks),
          p.estimatedMarginalIntelligenceCostUsd,
          p.activeRoutingPolicyVersion,
          p.rationale,
          p.recordedAt,
        );
        return { ...p, decisionId };
      }),

    backfillOrgDecisionEffectiveness: (p) =>
      store.runSerialized<CoordinatorResult<OrgDecisionAuditRecord>>(() => {
        const row = db
          .prepare("SELECT * FROM org_decision_audits WHERE decision_id = ?")
          .get(p.decisionId) as Record<string, unknown> | undefined;
        if (!row) {
          return { ok: false, code: "NOT_FOUND", message: `Decision "${p.decisionId}" not found.` };
        }
        db.prepare(
          "UPDATE org_decision_audits SET observed_effectiveness_json = ? WHERE decision_id = ?",
        ).run(JSON.stringify(p.effectiveness), p.decisionId);
        const updated = db
          .prepare("SELECT * FROM org_decision_audits WHERE decision_id = ?")
          .get(p.decisionId) as Record<string, unknown>;
        return { ok: true, value: rowToDecision(updated) };
      }),

    listOrgDecisions: (goalId) => {
      const rows = db
        .prepare(
          "SELECT * FROM org_decision_audits WHERE goal_id = ? ORDER BY day ASC, recorded_at ASC",
        )
        .all(goalId) as Record<string, unknown>[];
      return rows.map(rowToDecision);
    },
  };
}
