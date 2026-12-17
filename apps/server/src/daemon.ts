import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { GlobalEventBus } from "@horizon/bus";
import {
  type DecisionRecord,
  type FleetProgram,
  type HorizonWorkbenchState,
  type ReplayCase,
  type SessionRecord,
  type TraceEvent,
  checkRealityWatchdog,
  crewStatus,
  memberTeams,
  resolveFleetRoute,
  selectActionableWorkItems,
} from "@horizon/core";
import type { ConnectedMcpServer } from "@horizon/proxy";
import {
  type CrewWakeState,
  EntityMailbox,
  type RuntimeStore,
  canonicalIdempotencyKey,
  createFleetKernel,
  createGoalReconciler,
  runDurable,
  utcDayStartMs,
  utcMonthStartMs,
} from "@horizon/runtime";
import type { OrgWiki } from "@horizon/wiki";
import { maybeCompactCrewContext } from "./context-compactor.js";
import { readBacklog, readOutcomeLog } from "./crew-backlog.js";
import { type InboundCrewTrigger, type PendingToolWrite, executeCrewRun } from "./crew-runner.js";
import {
  applyEmpiricalCrewMetrics,
  attachScriptToFleet,
  crewSlug,
  loadCrewHarnessFiles,
  recordModelRouteSpend,
  rollbackMaterializedHarnessPatch,
  syncAgentSpecToFleet,
  upsertCrewArtifact,
} from "./daemon-helpers.js";
import { readFleetTopology, syncCrewFleetFromTopology } from "./fleet-topology-store.js";
import {
  LiveModelUnavailableError,
  type OrgModelConfig,
  resolveFleetModels,
} from "./llm-adapter.js";
import { runTraceReplayedMetaLoop } from "./meta-runner.js";
import { buildProgramDedupeKey, executeFleetProgram, selectDuePrograms } from "./program-runner.js";
import { createPersistedApprovalRequest } from "./runner-connectors.js";
import { DEFAULT_CHECKPOINT_STEPS } from "./runner-helpers.js";
import type { SandboxManager } from "./sandbox-manager.js";
import { postCrewUpdateToSlack, postInboxItemToSlack } from "./slack-bridge.js";
import type { EncryptedHostVault } from "./vault.js";
import type { WikiLibrarian } from "./wiki-librarian.js";

export interface CrewDaemonStatus {
  readonly running: boolean;
  readonly tickIntervalMs: number;
  readonly activeCrews: number;
  readonly totalTicks: number;
  readonly totalSessionsRecorded: number;
  readonly totalMetaCycles: number;
}

export interface MetaLoopCycleSummary {
  readonly proposalId: string;
  readonly outcome: "promote" | "revise" | "route_to_inbox";
  readonly reason: string;
}

export interface LiveRunWorkerSnapshot {
  readonly workerId: string;
  readonly role: string;
  readonly mode: string;
  readonly depth: number;
  readonly model: string;
  readonly status: "running" | "completed" | "failed";
  readonly taskPreview?: string;
  readonly summary?: string;
  readonly verdict?: "pass" | "fail";
  readonly updatedAtMs: number;
}

export interface LiveRunSnapshot {
  readonly runId: string;
  readonly crewId: string;
  readonly startedAtMs: number;
  readonly currentStep: number;
  readonly maxSteps: number;
  readonly lastProgressLabel: string;
  readonly recentEvents: readonly TraceEvent[];
  readonly workers: readonly LiveRunWorkerSnapshot[];
}

export interface CrewDaemon {
  start(): void;
  stop(): void;
  wake(crewId?: string): void;
  status(): CrewDaemonStatus;
  tickCrew(crewId: string, trigger?: InboundCrewTrigger): Promise<SessionRecord | null>;
  runMetaLoop(crewId: string): Promise<MetaLoopCycleSummary | null>;
  waitForIdleMetaLoops(): Promise<void>;
  listSessions(crewId: string): readonly SessionRecord[];
  getLiveRunSnapshot(crewId: string): LiveRunSnapshot | null;
}

export interface CrewDaemonOptions {
  readonly dataDir: string;
  readonly bus: GlobalEventBus;
  readonly store: RuntimeStore;
  readonly wiki: OrgWiki;
  readonly wikiLibrarian?: WikiLibrarian;
  readonly secretVault: EncryptedHostVault;
  readonly sandboxManager?: SandboxManager;
  readonly pendingWrites: Map<string, PendingToolWrite>;
  readonly getMcpServers: () => readonly ConnectedMcpServer[];
  readonly nowMs: () => number;
  readonly getState: () => HorizonWorkbenchState;
  readonly setState: (next: HorizonWorkbenchState) => void;
  readonly getOrgModel: () => OrgModelConfig;
  readonly isOrgInitialized?: () => boolean;
  readonly fetchImpl?: typeof fetch;
  readonly allowLiveCli?: boolean;
  /** Interval for continuous background ticks (default 120s). */
  readonly tickIntervalMs?: number;
  /** Trigger an automatic replay Meta-Loop every N recorded sessions per crew (default 5). */
  readonly metaLoopEveryNSessions?: number;
  /** Maximum concurrent independent jobs across fleet slots (default 4). */
  readonly maxConcurrentSlots?: number;
  /** Optional org identifier for cross-org event/program deduplication keys. */
  readonly orgId?: string;
}

function normalizeDepToken(raw: string | undefined): string {
  return (raw ?? "").trim().toLowerCase();
}

function triggerMatchesWakeState(wakeState: CrewWakeState, trigger: InboundCrewTrigger): boolean {
  const deps = [wakeState.waitingDependency, wakeState.waitingOn]
    .map(normalizeDepToken)
    .filter(Boolean);
  const topic = normalizeDepToken(trigger.topic);
  const entity = normalizeDepToken(trigger.entityKey);
  const actor = normalizeDepToken(trigger.actor);
  const payloadDep =
    typeof trigger.payload?.dependency === "string"
      ? normalizeDepToken(trigger.payload.dependency)
      : "";
  const payloadWorkItemId =
    typeof trigger.payload?.workItemId === "string"
      ? normalizeDepToken(trigger.payload.workItemId)
      : "";
  const workItemId = normalizeDepToken(wakeState.workItemId);

  if (workItemId && (entity === workItemId || payloadWorkItemId === workItemId)) {
    return true;
  }
  for (const dep of deps) {
    if (topic === dep || entity === dep || actor === dep || payloadDep === dep) {
      return true;
    }
  }
  return false;
}

function isExplicitInterventionTrigger(trigger: InboundCrewTrigger | undefined): boolean {
  if (!trigger) {
    return false;
  }
  return Boolean(
    trigger.explicitIntervention ||
      trigger.topic === "crew.manual_run" ||
      trigger.topic === "inbox.resolved" ||
      trigger.topic === "crew.nudge",
  );
}

function computeTriggerDedupeKey(crewId: string, trigger: InboundCrewTrigger): string {
  if (trigger.eventId?.trim()) {
    return `trig_id:${crewId}:${trigger.eventId.trim()}`;
  }
  const digest = canonicalIdempotencyKey({
    crewId,
    actionType: `trigger:${trigger.triggerKind}:${trigger.topic}`,
    args: {
      actor: trigger.actor,
      ...(trigger.entityKey ? { entityKey: trigger.entityKey } : {}),
      payload: trigger.payload,
    },
  });
  return `trig_hash:${crewId}:${digest}`;
}

/**
 * Always-on Goal/KPI & Replay Meta-Loop Daemon (ADR 0001 + ADR 0004).
 * Runs bounded multi-step tool-calling sessions inside per-crew mailboxes,
 * records append-only `SessionRecord` JSONL logs, computes empirical trace KPIs,
 * and triggers background trace-replayed Meta-Loops automatically.
 */
export function createCrewDaemon(options: CrewDaemonOptions): CrewDaemon {
  const sessionsDir = join(options.dataDir, "sessions");
  const mailbox = new EntityMailbox();
  const maxConcurrentSlots = Math.max(1, options.maxConcurrentSlots ?? 4);
  const slotKernel = createFleetKernel({
    totalBudgetUsd: Number.MAX_SAFE_INTEGER,
    limits: {
      maxConcurrent: maxConcurrentSlots,
      maxTotalSpawns: Number.MAX_SAFE_INTEGER,
      maxDepth: 4,
    },
    nowMs: options.nowMs,
  });
  const tickIntervalMs = options.tickIntervalMs ?? 120_000;
  const metaEvery = Math.max(1, options.metaLoopEveryNSessions ?? 5);
  const fetchImpl = options.fetchImpl ?? fetch;

  let running = false;
  let totalTicks = 0;
  let totalSessionsRecorded = 0;
  let totalMetaCycles = 0;
  const activeMetaLoops = new Map<string, Promise<MetaLoopCycleSummary | null>>();
  const consecutiveModelFailures = new Map<string, number>();
  const crewSpendDate = new Map<string, string>();
  const crewTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Active concurrent execution count per crew (supports multi-slot independent items). */
  const activeCrewRunCounts = new Map<string, number>();
  const isCrewActive = (id: string): boolean => (activeCrewRunCounts.get(id) ?? 0) > 0;
  const incCrewActive = (id: string): void => {
    activeCrewRunCounts.set(id, (activeCrewRunCounts.get(id) ?? 0) + 1);
  };
  const decCrewActive = (id: string): void => {
    const next = (activeCrewRunCounts.get(id) ?? 1) - 1;
    if (next <= 0) {
      activeCrewRunCounts.delete(id);
    } else {
      activeCrewRunCounts.set(id, next);
    }
  };
  /** Coalesced immediate wake flag if `wake(crewId)` arrived while a crew was already running. */
  const pendingWakeRequested = new Set<string>();
  const liveSessions = new Map<
    string,
    {
      readonly sessionId: string;
      readonly crewId: string;
      readonly configVersion: string;
      readonly startedAtMs: number;
      readonly events: TraceEvent[];
    }
  >();
  const activeRunSnapshots = new Map<
    string,
    {
      readonly runId: string;
      readonly crewId: string;
      readonly startedAtMs: number;
      currentStep: number;
      maxSteps: number;
      lastProgressLabel: string;
      recentEvents: TraceEvent[];
      readonly workers: Map<string, LiveRunWorkerSnapshot>;
    }
  >();
  let coordinatorTimer: ReturnType<typeof setInterval> | null = null;

  function scheduleCrewNext(crewId: string, delayMs: number): void {
    if (!running) {
      return;
    }
    const existing = crewTimers.get(crewId);
    if (existing) {
      clearTimeout(existing);
      crewTimers.delete(crewId);
    }
    // Maintain at most ONE outstanding scheduled wake per crew: never queue redundant
    // background ticks behind an already-running crew (prevents 17-57ms burst stampedes).
    if (isCrewActive(crewId)) {
      return;
    }
    const next = setTimeout(
      () => {
        crewTimers.delete(crewId);
        if (!running || isCrewActive(crewId)) {
          return;
        }
        if (options.isOrgInitialized && !options.isOrgInitialized()) {
          scheduleCrewNext(crewId, Math.max(50, tickIntervalMs));
          return;
        }
        void tickCrew(crewId).catch(() => {
          scheduleCrewNext(crewId, tickIntervalMs);
        });
      },
      Math.max(25, delayMs),
    );
    next.unref();
    crewTimers.set(crewId, next);
  }

  function ensureCrewLoops(): void {
    if (!running || (options.isOrgInitialized && !options.isOrgInitialized())) {
      return;
    }
    const now = options.nowMs();
    const active = options.getState().crews.filter((c) => crewStatus(c) !== "paused");
    for (const c of active) {
      if (crewTimers.has(c.id) || isCrewActive(c.id)) {
        continue;
      }
      const wakeState = options.store.getCrewWakeState(c.id);
      if (wakeState) {
        if (wakeState.dueAtMs !== undefined) {
          const remaining = wakeState.dueAtMs - now;
          if (remaining > 0) {
            scheduleCrewNext(c.id, remaining);
          } else {
            const dueKey = `due:${c.id}:${wakeState.updatedAtMs}:${wakeState.dueAtMs}`;
            if (!options.store.hasConsumedWake(dueKey)) {
              scheduleCrewNext(c.id, 50);
            }
          }
        }
        // Hard-blocked or human-waiting crew with no dueAtMs stays parked until matching event/intervention.
        continue;
      }
      scheduleCrewNext(c.id, tickIntervalMs);
    }
  }

  function sessionFile(crewId: string): string {
    return join(sessionsDir, `${crewSlug(crewId)}.jsonl`);
  }

  function appendSession(crewId: string, record: SessionRecord): void {
    mkdirSync(sessionsDir, { recursive: true });
    appendFileSync(sessionFile(crewId), `${JSON.stringify(record)}\n`, "utf8");
  }

  function listPersistedSessions(crewId: string): readonly SessionRecord[] {
    const file = sessionFile(crewId);
    if (!existsSync(file)) {
      return [];
    }
    return readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as SessionRecord];
        } catch {
          return [];
        }
      });
  }

  function listSessions(crewId: string): readonly SessionRecord[] {
    const persisted = listPersistedSessions(crewId);
    const live = liveSessions.get(crewId);
    if (!live) {
      return persisted;
    }
    return [
      ...persisted,
      {
        sessionId: live.sessionId,
        crewId: live.crewId,
        configVersion: live.configVersion,
        startedAtMs: live.startedAtMs,
        mode: "live",
        scope: "service",
        events: [...live.events],
        outcome: {
          passed: true,
          primaryScore: 0,
          counterMetric: 0,
          summary: `Running live (${live.events.length} trace events recorded so far)…`,
        },
      },
    ];
  }

  function readLastMetaSessionCount(crewId: string, currentSessionCount: number): number {
    const saved = options.store.getStep("meta-cadence", crewId);
    if (!saved.found || !saved.value || typeof saved.value !== "object") {
      return 0;
    }
    const raw = (saved.value as { lastEvaluatedSessionCount?: unknown }).lastEvaluatedSessionCount;
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
      return 0;
    }
    // If session logs were pruned/reset below the persisted cursor, reset cursor cleanly.
    return raw > currentSessionCount ? 0 : raw;
  }

  function persistLastMetaSessionCount(crewId: string, sessionCount: number): void {
    options.store.saveStep("meta-cadence", crewId, {
      lastEvaluatedSessionCount: sessionCount,
      updatedAtMs: options.nowMs(),
    });
  }

  function launchMetaLoop(crewId: string): Promise<MetaLoopCycleSummary | null> {
    const existing = activeMetaLoops.get(crewId);
    if (existing) {
      return existing;
    }

    const promise = (async (): Promise<MetaLoopCycleSummary | null> => {
      const state = options.getState();
      const crew = state.crews.find((c) => c.id === crewId);
      if (!crew) {
        return null;
      }
      const sessions = listPersistedSessions(crewId);
      if (sessions.length === 0) {
        return null;
      }
      const orgModelNow = options.getOrgModel();
      const nowMetaMs = options.nowMs();
      if (
        orgModelNow.monthlyCapUsd > 0 &&
        options.store.spentTotalSince(utcMonthStartMs(nowMetaMs)) >= orgModelNow.monthlyCapUsd
      ) {
        await options.bus.publish({
          topic: "org.monthly_budget.paused",
          sourcePrincipal: "meta/loop",
          targetScope: crewId,
          payload: {
            spentThisMonthUsd: options.store.spentTotalSince(utcMonthStartMs(nowMetaMs)),
            monthlyCapUsd: orgModelNow.monthlyCapUsd,
          },
        });
        return null;
      }

      totalMetaCycles += 1;
      const cycleNumber = totalMetaCycles;
      persistLastMetaSessionCount(crewId, sessions.length);

      const metaWorkId = `${crewId}/wn_meta_${cycleNumber}`;
      const startedAt = options.nowMs();
      const preState = options.getState();
      options.setState({
        ...preState,
        workingNow: [
          {
            id: metaWorkId,
            crewId,
            kind: "meta-agent",
            label: "Meta-Loop: testing harness improvements",
            startedSecondsAgo: 0,
            startedAtMs: startedAt,
            plane: "agent",
          },
          ...preState.workingNow.filter((w) => w.id !== metaWorkId),
        ],
      });

      await options.bus.publish({
        topic: "meta.loop.started",
        sourcePrincipal: "meta/loop",
        targetScope: crewId,
        payload: {
          cycleNumber,
          sessionsAnalyzed: sessions.length,
        },
      });

      try {
        const result = await runTraceReplayedMetaLoop({
          getState: options.getState,
          crew,
          sessions,
          cycleNumber,
          dataDir: options.dataDir,
          store: options.store,
          wiki: options.wiki,
          secretVault: options.secretVault,
          ...(options.sandboxManager ? { sandboxManager: options.sandboxManager } : {}),
          mcpServers: options.getMcpServers(),
          orgModel: options.getOrgModel(),
          nowMs: options.nowMs(),
          fetchImpl,
          allowLiveCli: options.allowLiveCli ?? false,
        });
        options.setState({
          ...result.nextState,
          workingNow: result.nextState.workingNow.filter((w) => w.id !== metaWorkId),
        });

        await options.bus.publish({
          topic:
            result.outcome === "promote"
              ? "meta.patch.promoted"
              : result.outcome === "route_to_inbox"
                ? "meta.patch.inbox"
                : "meta.patch.revised",
          sourcePrincipal: `meta/${result.metaAgentKind}`,
          targetScope: crewId,
          payload: {
            proposalId: result.proposalId,
            outcome: result.outcome,
            version: result.nextVersion,
            metaAgentKind: result.metaAgentKind,
          },
        });

        const slackToken = options.secretVault.getNamed("slack");
        if (slackToken && result.outcome === "promote" && (crew.channels?.length ?? 0) > 0) {
          await postCrewUpdateToSlack({
            botToken: slackToken,
            crew,
            headline: `Self-improvement promoted (${result.nextVersion})`,
            detail: result.reason,
            fetchImpl,
          }).catch(() => []);
        }

        return { proposalId: result.proposalId, outcome: result.outcome, reason: result.reason };
      } finally {
        const cur = options.getState();
        if (cur.workingNow.some((w) => w.id === metaWorkId)) {
          options.setState({
            ...cur,
            workingNow: cur.workingNow.filter((w) => w.id !== metaWorkId),
          });
        }
        activeMetaLoops.delete(crewId);
      }
    })();

    activeMetaLoops.set(crewId, promise);
    return promise;
  }

  function mergeProgramIntoCrewScripts(
    scripts: readonly FleetProgram[],
    incoming: FleetProgram,
  ): readonly FleetProgram[] {
    const idx = scripts.findIndex((s) => s.path === incoming.path || s.id === incoming.id);
    if (idx < 0) {
      return [...scripts, incoming];
    }
    const prev = scripts[idx];
    const merged: FleetProgram = {
      ...prev,
      ...incoming,
      runsLast7d: Math.max(prev?.runsLast7d ?? 0, incoming.runsLast7d),
      ...(incoming.health
        ? { health: incoming.health }
        : prev?.health
          ? { health: prev.health }
          : {}),
    };
    return scripts.map((s, i) => (i === idx ? merged : s));
  }

  async function tickCrew(
    crewId: string,
    trigger?: InboundCrewTrigger,
  ): Promise<SessionRecord | null> {
    const dispatchSeq = totalTicks + 1;
    const entitySuffix = trigger?.entityKey?.trim();
    const mailboxEntityKey = entitySuffix ? `${crewId}::${entitySuffix}` : crewId;
    const dispatchRunId = `dispatch_${crewSlug(crewId)}_${options.nowMs()}_${dispatchSeq}${entitySuffix ? `_${entitySuffix.replace(/[^a-zA-Z0-9_-]/g, "_")}` : ""}`;
    if (!entitySuffix) {
      const pendingTimer = crewTimers.get(crewId);
      if (pendingTimer) {
        clearTimeout(pendingTimer);
        crewTimers.delete(crewId);
      }
    }
    return runDurable(
      options.store,
      mailbox,
      {
        runId: dispatchRunId,
        crewId,
        entityKey: mailboxEntityKey,
        nowMs: options.nowMs,
      },
      async (durableCtx) => {
        const slotRecord = await slotKernel.spawn(
          { runId: dispatchRunId, allowedTools: ["crew.tick"], depth: 0 },
          {
            role: entitySuffix ?? crewId,
            task: trigger?.topic ?? "scheduled_tick",
            requestedTools: ["crew.tick"],
            budgetUsd: 0,
          },
          async () => {
            incCrewActive(crewId);
            let scheduleAfterDelayMs: number | null = null;
            let claimedEntityKey: string | null = null;
            const claimOwnerId = dispatchRunId;
            try {
              const session = await executeTickBody(durableCtx);
              return { output: session, actualCostUsd: 0 };
            } finally {
              if (claimedEntityKey) {
                options.store.releaseWorkItemClaim(crewId, claimedEntityKey, claimOwnerId);
              }
              decCrewActive(crewId);
              if (!isCrewActive(crewId)) {
                if (pendingWakeRequested.delete(crewId)) {
                  scheduleCrewNext(crewId, 50);
                } else if (scheduleAfterDelayMs !== null) {
                  scheduleCrewNext(crewId, scheduleAfterDelayMs);
                }
              }
            }
            async function executeTickBody(
              innerDurableCtx: typeof durableCtx,
            ): Promise<SessionRecord | null> {
              const state = options.getState();
              const crew = state.crews.find((c) => c.id === crewId);
              if (!crew || crewStatus(crew) === "paused") {
                return null;
              }
              // Acquire single-owner lease when an explicit entityKey is targeted so racing workers
              // on the same item never split ownership (expired abandoned leases recover safely).
              if (entitySuffix) {
                const nowClaim = options.nowMs();
                const crewDirPre = join(options.dataDir, "crews", crewSlug(crewId));
                const existingItem = readBacklog(crewDirPre).find(
                  (w) => w.id === entitySuffix || w.entityKey === entitySuffix,
                );
                const claimRes = options.store.tryClaimWorkItem(
                  {
                    crewId,
                    itemKey: entitySuffix,
                    ownerId: claimOwnerId,
                    ownerRole: existingItem?.ownerRole ?? crew.name,
                    claimedAtMs: nowClaim,
                    leaseExpiresAtMs: nowClaim + 5 * 60_000,
                    expectedRevision: existingItem?.revision ?? 0,
                  },
                  nowClaim,
                );
                if (!claimRes.ok) {
                  return null;
                }
                claimedEntityKey = entitySuffix;
              }

              const now = options.nowMs();
              const todayKey = new Date(now).toISOString().slice(0, 10);
              const dayStart = utcDayStartMs(now);
              const monthStart = utcMonthStartMs(now);
              const ledgerTodayUsd = options.store.spentSince(crewId, dayStart);
              const ledgerMonthUsd = options.store.spentTotalSince(monthStart);

              // Authoritative spend derivation: RuntimeStore ledger is the source of truth for UTC today.
              // Never carry over yesterday's saved `crew.spentTodayUsd` into a new UTC day.
              const isSameSavedDay = crew.spentDate === todayKey;
              const spentToday =
                ledgerTodayUsd > 0
                  ? ledgerTodayUsd
                  : isSameSavedDay
                    ? (crew.spentTodayUsd ?? 0)
                    : 0;

              let activeCrew = crew;
              if (
                crew.spentDate !== todayKey ||
                Math.abs((crew.spentTodayUsd ?? 0) - spentToday) > 1e-4
              ) {
                activeCrew = {
                  ...crew,
                  spentTodayUsd: Number(spentToday.toFixed(4)),
                  spentDate: todayKey,
                };
                options.setState({
                  ...state,
                  crews: state.crews.map((c) => (c.id === crewId ? activeCrew : c)),
                });
              }
              crewSpendDate.set(crewId, todayKey);

              const orgModelConfig = options.getOrgModel();
              if (
                orgModelConfig.monthlyCapUsd > 0 &&
                ledgerMonthUsd >= orgModelConfig.monthlyCapUsd
              ) {
                const orgCapNote = `Paused — org reached $${orgModelConfig.monthlyCapUsd.toFixed(0)}/mo spend cap`;
                if (activeCrew.goal && activeCrew.goal.nextStep !== orgCapNote) {
                  options.setState({
                    ...options.getState(),
                    crews: options
                      .getState()
                      .crews.map((c) =>
                        c.id === crewId && c.goal
                          ? { ...c, goal: { ...c.goal, nextStep: orgCapNote } }
                          : c,
                      ),
                  });
                }
                await options.bus.publish({
                  topic: "org.monthly_budget.paused",
                  sourcePrincipal: crewId,
                  targetScope: crewId,
                  payload: {
                    spentThisMonthUsd: ledgerMonthUsd,
                    monthlyCapUsd: orgModelConfig.monthlyCapUsd,
                  },
                });
                return null;
              }

              const dailyCap = activeCrew.dailyBudgetUsd ?? 25;
              if (dailyCap > 0 && spentToday >= dailyCap) {
                const capNote = `Paused for today — reached $${dailyCap.toFixed(0)}/day spend cap (resets tomorrow)`;
                if (activeCrew.goal && activeCrew.goal.nextStep !== capNote) {
                  options.setState({
                    ...options.getState(),
                    crews: options
                      .getState()
                      .crews.map((c) =>
                        c.id === crewId && c.goal
                          ? { ...c, goal: { ...c.goal, nextStep: capNote } }
                          : c,
                      ),
                  });
                }
                await options.bus.publish({
                  topic: "crew.budget.paused",
                  sourcePrincipal: crewId,
                  targetScope: crewId,
                  payload: { spentToday, dailyCap },
                });
                return null;
              }

              const crewDir = join(options.dataDir, "crews", crewSlug(crewId));
              const isDryRun = crewStatus(activeCrew) === "dry_run";
              const hasPendingNudges = (activeCrew.nudges ?? []).some((n) => n.trim().length > 0);
              const wakeState = options.store.getCrewWakeState(crewId);
              const explicitIntervention = isExplicitInterventionTrigger(trigger);

              // Deduplicate repeated delivery of the exact same non-intervention trigger (even across restarts).
              const nonInterventionTriggerKey =
                trigger && !explicitIntervention ? computeTriggerDedupeKey(crewId, trigger) : null;
              if (
                nonInterventionTriggerKey &&
                options.store.hasConsumedWake(nonInterventionTriggerKey)
              ) {
                await options.bus.publish({
                  topic: "crew.dispatch.skipped_duplicate_event",
                  sourcePrincipal: crewId,
                  targetScope: crewId,
                  payload: { topic: trigger?.topic, dedupeKey: nonInterventionTriggerKey },
                });
                return null;
              }

              // Durable wait/block wake guard: only wake on matching dependency, due retry, or explicit intervention.
              if (wakeState) {
                const matchesDependency = Boolean(
                  trigger && triggerMatchesWakeState(wakeState, trigger),
                );
                const isDueRetry =
                  !trigger && wakeState.dueAtMs !== undefined && now >= wakeState.dueAtMs;
                const allowedToWake =
                  explicitIntervention || hasPendingNudges || matchesDependency || isDueRetry;

                if (!allowedToWake) {
                  await options.bus.publish({
                    topic: "crew.dispatch.skipped_waiting",
                    sourcePrincipal: crewId,
                    targetScope: crewId,
                    payload: {
                      status: wakeState.status,
                      reason: wakeState.reason,
                      waitingDependency: wakeState.waitingDependency,
                      dueAtMs: wakeState.dueAtMs,
                      ...(trigger ? { ignoredTopic: trigger.topic } : {}),
                    },
                  });
                  if (
                    !trigger &&
                    wakeState.dueAtMs !== undefined &&
                    running &&
                    crewStatus(activeCrew) !== "paused"
                  ) {
                    scheduleAfterDelayMs = Math.max(25, wakeState.dueAtMs - now);
                  }
                  return null;
                }

                if (isDueRetry && wakeState.dueAtMs !== undefined) {
                  const dueKey = `due:${crewId}:${wakeState.updatedAtMs}:${wakeState.dueAtMs}`;
                  if (options.store.hasConsumedWake(dueKey)) {
                    return null;
                  }
                  options.store.markWakeConsumed(dueKey, now);
                  options.store.markWakeConsumed(`due_at:${crewId}:${now}`, now);
                } else if (matchesDependency && nonInterventionTriggerKey) {
                  options.store.markWakeConsumed(nonInterventionTriggerKey, now);
                }
                options.store.clearCrewWakeState(crewId);
              } else {
                // Guard against duplicate due-time wake delivery at the exact same timestamp.
                if (
                  !trigger &&
                  !hasPendingNudges &&
                  options.store.hasConsumedWake(`due_at:${crewId}:${now}`)
                ) {
                  return null;
                }
                if (nonInterventionTriggerKey && trigger?.eventId) {
                  options.store.markWakeConsumed(nonInterventionTriggerKey, now);
                }
              }

              const backlogItems = readBacklog(crewDir);
              const actionableItems = selectActionableWorkItems(backlogItems, 8, now);

              // --- Hybrid Dispatcher Phase A: Run due $0-LLM autonomous FleetPrograms FIRST ---
              let effectiveTrigger = trigger;
              if (options.sandboxManager && !isDryRun) {
                const duePrograms = selectDuePrograms({
                  crew: activeCrew,
                  nowMs: now,
                  ...(trigger ? { trigger } : {}),
                  activeWorkItems: actionableItems,
                });
                if (duePrograms.length > 0) {
                  const programEvents: TraceEvent[] = [];
                  let progSeq = 0;
                  let executedCount = 0;
                  let hadProgramError = false;
                  const escalations: {
                    readonly path: string;
                    readonly summary: string;
                    readonly workItemId?: string;
                    readonly ownerRole?: string;
                    readonly entityKey?: string;
                    readonly decisionRequired?: string;
                    readonly evidence?: readonly string[];
                    readonly programOutput?: Record<string, unknown>;
                  }[] = [];
                  let updatedScripts = activeCrew.fleet?.scripts ?? [];

                  for (const prog of duePrograms) {
                    const progDedupeKey = buildProgramDedupeKey({
                      ...(options.orgId ? { orgId: options.orgId } : {}),
                      crewId,
                      program: prog,
                      ...(trigger ? { trigger } : {}),
                      nowMs: now,
                    });
                    if (trigger && options.store.hasConsumedWake(progDedupeKey)) {
                      await options.bus.publish({
                        topic: "crew.program.skipped_duplicate",
                        sourcePrincipal: crewId,
                        targetScope: crewId,
                        payload: { programId: prog.id, dedupeKey: progDedupeKey },
                      });
                      continue;
                    }
                    progSeq += 1;
                    executedCount += 1;
                    const outcome = await executeFleetProgram({
                      crew: activeCrew,
                      crewDir,
                      program: prog,
                      sandboxManager: options.sandboxManager,
                      nowMs: options.nowMs,
                      seq: progSeq,
                      ...(trigger ? { trigger } : {}),
                      activeWorkItems: actionableItems,
                    });
                    if (trigger && outcome.status !== "error") {
                      options.store.markWakeConsumed(progDedupeKey, options.nowMs());
                    }
                    if (outcome.status === "error") {
                      hadProgramError = true;
                    }
                    programEvents.push(outcome.traceEvent);
                    updatedScripts = mergeProgramIntoCrewScripts(
                      updatedScripts,
                      outcome.updatedProgram,
                    );
                    await options.bus.publish({
                      topic: "crew.program.executed",
                      sourcePrincipal: crewId,
                      targetScope: crewId,
                      payload: {
                        programId: outcome.programId,
                        path: outcome.path,
                        status: outcome.status,
                        escalateToAgent: outcome.escalateToAgent,
                        durationMs: outcome.durationMs,
                        ...(outcome.escalatedWorkItemId
                          ? { workItemId: outcome.escalatedWorkItemId }
                          : {}),
                      },
                    });
                    if (outcome.escalateToAgent) {
                      escalations.push({
                        path: outcome.path,
                        summary: outcome.summary,
                        ...(outcome.escalatedWorkItemId
                          ? { workItemId: outcome.escalatedWorkItemId }
                          : {}),
                        ...(outcome.targetOwnerRole ? { ownerRole: outcome.targetOwnerRole } : {}),
                        ...(outcome.entityKey ? { entityKey: outcome.entityKey } : {}),
                        ...(outcome.decisionRequired
                          ? { decisionRequired: outcome.decisionRequired }
                          : {}),
                        ...(outcome.evidence ? { evidence: outcome.evidence } : {}),
                        ...(outcome.programOutput ? { programOutput: outcome.programOutput } : {}),
                      });
                    }
                  }

                  if (activeCrew.fleet) {
                    activeCrew = {
                      ...activeCrew,
                      fleet: { ...activeCrew.fleet, scripts: updatedScripts },
                    };
                    const cur = options.getState();
                    options.setState({
                      ...cur,
                      crews: cur.crews.map((c) => (c.id === crewId ? activeCrew : c)),
                    });
                  }

                  // If every due program for this trigger was already deduplicated, end cleanly with 0 LLM calls.
                  if (trigger && executedCount === 0) {
                    return null;
                  }

                  if (escalations.length > 0) {
                    const firstEsc = escalations[0];
                    const resolvedEntity =
                      firstEsc?.entityKey ?? firstEsc?.workItemId ?? trigger?.entityKey;
                    effectiveTrigger = {
                      triggerKind: "event",
                      actor: firstEsc?.path ?? "fleet-program",
                      topic: "program.needs_judgment",
                      payload: {
                        escalations,
                        ...(firstEsc?.workItemId ? { workItemId: firstEsc.workItemId } : {}),
                        ...(firstEsc?.ownerRole ? { ownerRole: firstEsc.ownerRole } : {}),
                        ...(firstEsc?.decisionRequired
                          ? { decisionRequired: firstEsc.decisionRequired }
                          : {}),
                        ...(firstEsc?.programOutput
                          ? { programOutput: firstEsc.programOutput }
                          : {}),
                        ...(trigger ? { originalTrigger: trigger } : {}),
                      },
                      feedbackText: escalations
                        .map(
                          (e) =>
                            `Autonomous program ${e.path} requested judgment${e.workItemId ? ` (WorkItem ${e.workItemId})` : ""}${e.ownerRole ? ` [owner: ${e.ownerRole}]` : ""}: ${e.summary}${e.decisionRequired && e.decisionRequired !== e.summary ? ` | Decision required: ${e.decisionRequired}` : ""}`,
                        )
                        .join("\n"),
                      ...(resolvedEntity ? { entityKey: resolvedEntity } : {}),
                    };
                    if (firstEsc?.workItemId) {
                      await options.bus.publish({
                        topic: "crew.program.escalated",
                        sourcePrincipal: crewId,
                        targetScope: crewId,
                        payload: {
                          workItemId: firstEsc.workItemId,
                          summary: firstEsc.summary,
                          ...(firstEsc.ownerRole ? { ownerRole: firstEsc.ownerRole } : {}),
                          ...(firstEsc.decisionRequired
                            ? { decisionRequired: firstEsc.decisionRequired }
                            : {}),
                        },
                      });
                    }
                  } else if (
                    Boolean(trigger) ||
                    (actionableItems.length === 0 && (activeCrew.nudges ?? []).length === 0)
                  ) {
                    // A handled event ends right here at $0 LLM cost (zero model calls!).
                    if (nonInterventionTriggerKey && !hadProgramError) {
                      options.store.markWakeConsumed(nonInterventionTriggerKey, options.nowMs());
                    }
                    totalTicks += 1;
                    const progSessionId = `prog_${crewSlug(crewId)}_${now}_${totalTicks}`;
                    const finishedAt = options.nowMs();
                    const summary = hadProgramError
                      ? `Autonomous program failed (${duePrograms.map((p) => p.path).join(", ")})`
                      : `Executed ${executedCount} autonomous program${executedCount === 1 ? "" : "s"} ($0 LLM): ${duePrograms.map((p) => p.path).join(", ")}`;
                    programEvents.push({
                      seq: progSeq + 1,
                      atMs: finishedAt,
                      kind: "decision",
                      plane: "script",
                      summary,
                      outcome: hadProgramError
                        ? "autonomous_program_failed"
                        : "completed_autonomous_program",
                    });
                    const progSession: SessionRecord = {
                      sessionId: progSessionId,
                      crewId,
                      configVersion: activeCrew.harnessVersion,
                      startedAtMs: now,
                      mode: "live",
                      scope: "service",
                      events: programEvents,
                      outcome: {
                        passed: !hadProgramError,
                        status: hadProgramError ? "blocked" : "progressed",
                        primaryScore: hadProgramError ? 0.1 : 0.9,
                        counterMetric: hadProgramError ? 1 : 0,
                        summary,
                      },
                    };
                    appendSession(crewId, progSession);
                    totalSessionsRecorded += 1;
                    const allSessions = listPersistedSessions(crewId);
                    const latestState = options.getState();
                    const nextCrews = latestState.crews.map((c) =>
                      c.id === crewId
                        ? applyEmpiricalCrewMetrics(
                            activeCrew,
                            allSessions,
                            0,
                            summary,
                            c.goal?.nextStep,
                            todayKey,
                            undefined,
                            finishedAt,
                          )
                        : c,
                    );
                    options.setState({ ...latestState, crews: nextCrews });
                    if (running && crewStatus(activeCrew) !== "paused") {
                      scheduleAfterDelayMs = tickIntervalMs;
                    }
                    return progSession;
                  }
                }
              }

              // --- Hybrid Dispatcher Phase B: Durable GoalReconciler idle-skip gate ($0 LLM when idle) ---
              if (!effectiveTrigger) {
                const refreshedBacklog = readBacklog(crewDir);
                const refreshedActionable = selectActionableWorkItems(refreshedBacklog, 8, now);
                const allWorkItemsParked =
                  refreshedBacklog.length > 0 && refreshedActionable.length === 0;
                const reconciler = createGoalReconciler({
                  crewId,
                  dailyBudgetUsd: dailyCap > 0 ? dailyCap : Number.MAX_SAFE_INTEGER,
                  store: options.store,
                  nowMs: options.nowMs,
                  async observeGoals() {
                    const goalProgress = activeCrew.goal?.progress ?? 0;
                    const guardrailBreached = Boolean(activeCrew.goal?.guardrailBreached);
                    const goals: {
                      goalId: string;
                      current: number;
                      target: number;
                      guardrailBreached?: boolean;
                    }[] = [
                      {
                        goalId: "actionable-work-items",
                        current: 0,
                        target: refreshedActionable.length,
                        ...(guardrailBreached ? { guardrailBreached: true } : {}),
                      },
                      { goalId: "pending-nudges", current: 0, target: hasPendingNudges ? 1 : 0 },
                    ];
                    // Only request fresh discovery via primary-goal when no parked backlog already covers work.
                    if (!allWorkItemsParked) {
                      goals.push({
                        goalId: "primary-goal",
                        current: goalProgress,
                        target: 1,
                        ...(guardrailBreached ? { guardrailBreached: true } : {}),
                      });
                    }
                    return goals;
                  },
                  async dispatchWork() {
                    // Execution dispatched durably below
                  },
                });
                const reconcileReport = await reconciler.tick();
                if (reconcileReport.status === "guardrail_paused") {
                  await options.bus.publish({
                    topic: "crew.dispatch.guardrail_paused",
                    sourcePrincipal: crewId,
                    targetScope: crewId,
                    payload: {
                      reason:
                        activeCrew.goal?.blocker ?? "Guardrail breached; risky automation paused",
                    },
                  });
                  return null;
                }
                if (reconcileReport.status === "on_target") {
                  await options.bus.publish({
                    topic: "crew.dispatch.skipped_idle",
                    sourcePrincipal: crewId,
                    targetScope: crewId,
                    payload: { reason: "goal_on_target_no_actionable_work" },
                  });
                  if (running && crewStatus(activeCrew) !== "paused") {
                    scheduleAfterDelayMs = tickIntervalMs;
                  }
                  return null;
                }
              }

              totalTicks += 1;
              const runId = `sess_${crewSlug(crewId)}_${now}_${totalTicks}`;
              const workId = `${crewId}/wn_live_${totalTicks}`;

              const initialLabel = isDryRun
                ? `Dry-run check: ${crew.name}`
                : `Starting cycle for ${crew.name}`;
              options.setState({
                ...options.getState(),
                workingNow: [
                  {
                    id: workId,
                    crewId,
                    kind: "crew-task",
                    label: initialLabel,
                    startedSecondsAgo: 0,
                    startedAtMs: now,
                    plane: "agent",
                  },
                  ...options.getState().workingNow.filter((w) => w.id !== workId),
                ],
              });
              await options.bus.publish({
                topic: "crew.run.started",
                sourcePrincipal: crewId,
                targetScope: crewId,
                payload: {
                  sessionId: runId,
                  dryRun: isDryRun,
                  ...(effectiveTrigger ? { trigger: effectiveTrigger.topic } : {}),
                },
              });

              const modelConfig = options.getOrgModel();
              const guardrailText = (crew.guardrails ?? []).join(" ").toLowerCase();
              const taggedMember = state.orgMembers.find((m) => {
                const full = m.name.trim().toLowerCase();
                const first = full.split(/\s+/)[0] ?? "";
                return (
                  (full && guardrailText.includes(`@${full}`)) ||
                  (first.length >= 2 && guardrailText.includes(`@${first}`))
                );
              });
              const ownerMember = crew.ownerId
                ? state.orgMembers.find((m) => m.id === crew.ownerId)
                : undefined;
              const collaboratorMembers = (crew.collaboratorIds ?? [])
                .map((id) => state.orgMembers.find((m) => m.id === id))
                .filter((m): m is NonNullable<typeof m> => Boolean(m));
              const assigneeMember =
                taggedMember ?? ownerMember ?? collaboratorMembers[0] ?? state.orgMembers[0];
              const crewTeamContext = {
                ...(ownerMember
                  ? {
                      owner: {
                        name: ownerMember.name,
                        role: ownerMember.role,
                        teams: memberTeams(ownerMember),
                      },
                    }
                  : {}),
                collaborators: collaboratorMembers.map((m) => ({
                  name: m.name,
                  role: m.role,
                  teams: memberTeams(m),
                })),
                channels: crew.channels ?? [],
                authorizedTeams: activeCrew.access.sharedTeams,
              };
              const harnessFiles = loadCrewHarnessFiles(options.dataDir, crewId, state.artifacts);
              const diskTopology = readFleetTopology(crewDir) ?? activeCrew.fleet?.topology ?? null;
              const refreshedWorkItems = readBacklog(crewDir);
              const triggerOwnerRole =
                typeof effectiveTrigger?.payload?.ownerRole === "string"
                  ? effectiveTrigger.payload.ownerRole
                  : undefined;
              const routeDecision = diskTopology
                ? resolveFleetRoute(diskTopology, {
                    ...(effectiveTrigger
                      ? {
                          trigger: {
                            topic: effectiveTrigger.topic,
                            triggerKind: effectiveTrigger.triggerKind,
                          },
                        }
                      : {}),
                    activeWorkItems: refreshedWorkItems,
                    ...(effectiveTrigger?.entityKey
                      ? { targetEntityKey: effectiveTrigger.entityKey }
                      : {}),
                    ...(triggerOwnerRole ? { ownerRole: triggerOwnerRole } : {}),
                  })
                : null;
              if (routeDecision) {
                await options.bus.publish({
                  topic: "crew.route.selected",
                  sourcePrincipal: crewId,
                  targetScope: crewId,
                  payload: {
                    agentId: routeDecision.primaryAgent.id,
                    agentName: routeDecision.primaryAgent.name,
                    mode: routeDecision.primaryAgent.mode,
                    routeId: routeDecision.routeId,
                    routeReason: routeDecision.routeReason,
                    ...(routeDecision.focusWorkItem
                      ? { workItemId: routeDecision.focusWorkItem.id }
                      : {}),
                  },
                });
              }
              const pendingInboxItems = state.inbox
                .filter((i) => i.crewId === crewId && i.status === "open")
                .map((i) => ({
                  category: i.category,
                  title: i.title,
                  contextEntity: i.contextEntity,
                }));
              const learnedRules = [
                ...state.proceduralMemory
                  .filter((r) => r.crewName === crew.name || r.scope === "shared-org")
                  .map((r) => r.rule),
                ...state.inbox
                  .filter((i) => i.crewId === crewId && i.status === "resolved" && i.resolutionNote)
                  .map((i) => `${i.title}: ${i.resolutionNote}`),
              ].slice(0, 12);
              let runOut: Awaited<ReturnType<typeof executeCrewRun>>;
              liveSessions.set(crewId, {
                sessionId: runId,
                crewId,
                configVersion: activeCrew.harnessVersion,
                startedAtMs: now,
                events: [],
              });
              activeRunSnapshots.set(crewId, {
                runId,
                crewId,
                startedAtMs: now,
                currentStep: 0,
                maxSteps: DEFAULT_CHECKPOINT_STEPS,
                lastProgressLabel: initialLabel,
                recentEvents: [],
                workers: new Map(),
              });
              try {
                runOut = await innerDurableCtx.step("execute_crew_cycle", () =>
                  executeCrewRun({
                    runId,
                    crew: activeCrew,
                    assignee: {
                      name: assigneeMember?.name ?? "Org Admin",
                      role: assigneeMember?.role ?? "Org Admin",
                    },
                    orgMembers: state.orgMembers.map((m) => ({ name: m.name, role: m.role })),
                    crewTeamContext,
                    dataDir: options.dataDir,
                    nowMs: options.nowMs,
                    store: options.store,
                    wiki: options.wiki,
                    ...(options.wikiLibrarian ? { wikiLibrarian: options.wikiLibrarian } : {}),
                    secretVault: options.secretVault,
                    ...(options.sandboxManager ? { sandboxManager: options.sandboxManager } : {}),
                    mcpServers: options.getMcpServers(),
                    orgModel: modelConfig,
                    fetchImpl,
                    allowLiveCli: options.allowLiveCli ?? false,
                    pendingWrites: options.pendingWrites,
                    harnessFiles,
                    ...(diskTopology ? { fleetTopology: diskTopology } : {}),
                    ...(routeDecision ? { routedAgent: routeDecision.primaryAgent } : {}),
                    learnedRules,
                    ...(pendingInboxItems.length > 0 ? { pendingInboxItems } : {}),
                    getLiveNudges: () =>
                      options.getState().crews.find((c) => c.id === crewId)?.nudges ?? [],
                    getCrewStatus: () => {
                      const latest = options.getState().crews.find((c) => c.id === crewId);
                      return latest ? crewStatus(latest) : "paused";
                    },
                    getLiveDailyBudgetUsd: () => {
                      const latest = options.getState().crews.find((c) => c.id === crewId);
                      return latest?.dailyBudgetUsd ?? activeCrew.dailyBudgetUsd ?? 25;
                    },
                    getOrgMonthlyBudgetStatus: () => ({
                      monthlyCapUsd: options.getOrgModel().monthlyCapUsd,
                      spentThisMonthUsd: options.store.spentTotalSince(
                        utcMonthStartMs(options.nowMs()),
                      ),
                    }),
                    onTraceEvent: (evt) => {
                      liveSessions.get(crewId)?.events.push(evt);
                      const snap = activeRunSnapshots.get(crewId);
                      if (snap) {
                        snap.recentEvents.push(evt);
                        if (snap.recentEvents.length > 25) {
                          snap.recentEvents.splice(0, snap.recentEvents.length - 25);
                        }
                        if (evt.kind === "worker_status") {
                          const prev = snap.workers.get(evt.workerId);
                          snap.workers.set(evt.workerId, {
                            workerId: evt.workerId,
                            role: evt.role,
                            mode: evt.mode,
                            depth: evt.depth,
                            model: evt.model,
                            status: evt.status,
                            ...(evt.taskPreview
                              ? { taskPreview: evt.taskPreview }
                              : prev?.taskPreview
                                ? { taskPreview: prev.taskPreview }
                                : {}),
                            ...(evt.summary
                              ? { summary: evt.summary }
                              : prev?.summary
                                ? { summary: prev.summary }
                                : {}),
                            ...(evt.verdict
                              ? { verdict: evt.verdict }
                              : prev?.verdict
                                ? { verdict: prev.verdict }
                                : {}),
                            updatedAtMs: evt.atMs,
                          });
                        }
                      }
                    },
                    onProgress: (label) => {
                      const snap = activeRunSnapshots.get(crewId);
                      if (snap) {
                        snap.lastProgressLabel = label;
                        const stepMatch = /^Step\s+(\d+)\/(\d+)/.exec(label);
                        if (stepMatch?.[1] && stepMatch[2]) {
                          snap.currentStep = Number(stepMatch[1]);
                          snap.maxSteps = Number(stepMatch[2]);
                        }
                      }
                      const cur = options.getState();
                      options.setState({
                        ...cur,
                        workingNow: cur.workingNow.map((w) =>
                          w.id === workId ? { ...w, label } : w,
                        ),
                      });
                      void options.bus.publish({
                        topic: "crew.run.progress",
                        sourcePrincipal: crewId,
                        targetScope: crewId,
                        payload: { sessionId: runId, label },
                      });
                    },
                    ...(effectiveTrigger ? { trigger: effectiveTrigger } : {}),
                  }),
                );
              } catch (err) {
                liveSessions.delete(crewId);
                activeRunSnapshots.delete(crewId);
                const cur = options.getState();
                const reason = err instanceof Error ? err.message : String(err);
                const failures = (consecutiveModelFailures.get(crewId) ?? 0) + 1;
                consecutiveModelFailures.set(crewId, failures);
                const backoffMs = Math.min(15 * 60_000, 120_000 * 2 ** Math.min(3, failures - 1));
                options.setState({
                  ...cur,
                  workingNow: cur.workingNow.filter((w) => w.id !== workId),
                  crews: cur.crews.map((c) =>
                    c.id === crewId && c.goal
                      ? {
                          ...c,
                          goal: {
                            ...c.goal,
                            nextStep: `Waiting to retry — model temporarily unavailable (${Math.round(backoffMs / 60_000)}m backoff)`,
                          },
                        }
                      : c,
                  ),
                });
                await options.bus.publish({
                  topic: "crew.run.backoff",
                  sourcePrincipal: crewId,
                  targetScope: crewId,
                  payload: {
                    reason,
                    isModelUnavailable: err instanceof LiveModelUnavailableError,
                    retryInMs: backoffMs,
                  },
                });
                if (running && crewStatus(activeCrew) !== "paused") {
                  scheduleAfterDelayMs = backoffMs;
                }
                return null;
              }
              liveSessions.delete(crewId);
              activeRunSnapshots.delete(crewId);
              consecutiveModelFailures.delete(crewId);

              appendSession(crewId, runOut.session);
              totalSessionsRecorded += 1;
              const finishedAt = options.nowMs();
              options.store.recordSpend(crewId, runOut.costUsd, finishedAt, "crew_run");
              const authoritativeTodaySpend = options.store.spentSince(
                crewId,
                utcDayStartMs(finishedAt),
              );

              const allSessions = listPersistedSessions(crewId);
              const latestState = options.getState();
              const nextCrews = latestState.crews.map((c) => {
                if (c.id !== crewId) {
                  return c;
                }
                let updated = applyEmpiricalCrewMetrics(
                  c,
                  allSessions,
                  runOut.costUsd,
                  runOut.overallProgress ?? runOut.summary,
                  runOut.nextStep,
                  todayKey,
                  authoritativeTodaySpend,
                  finishedAt,
                );
                const fleetModelsForSync = resolveFleetModels(
                  modelConfig,
                  updated.modelTier ?? "balanced",
                );
                for (const art of runOut.authoredArtifacts) {
                  if (art.kind === "script") {
                    updated = attachScriptToFleet(updated, art, `${crewId}/s_${art.path}`);
                  } else if (art.kind === "agent") {
                    updated = syncAgentSpecToFleet(
                      updated,
                      art.path,
                      art.content,
                      fleetModelsForSync,
                    );
                  }
                }
                if (
                  runOut.registeredPrograms &&
                  runOut.registeredPrograms.length > 0 &&
                  updated.fleet
                ) {
                  let nextScripts = updated.fleet.scripts;
                  for (const prog of runOut.registeredPrograms) {
                    nextScripts = mergeProgramIntoCrewScripts(nextScripts, prog);
                  }
                  updated = {
                    ...updated,
                    fleet: { ...updated.fleet, scripts: nextScripts },
                  };
                }
                if (
                  runOut.spawnedSpecialists &&
                  runOut.spawnedSpecialists.length > 0 &&
                  updated.fleet
                ) {
                  const existingNames = new Set(
                    updated.fleet.agents.map((a) => a.name.toLowerCase()),
                  );
                  const addedAgents: {
                    readonly id: string;
                    readonly name: string;
                    readonly role: string;
                    readonly model: string;
                    readonly costPerRunUsd: number;
                  }[] = [];
                  for (const [idx, s] of runOut.spawnedSpecialists.entries()) {
                    const key = s.role.toLowerCase();
                    if (existingNames.has(key)) {
                      continue;
                    }
                    existingNames.add(key);
                    addedAgents.push({
                      id: `${crewId}/dyn_${finishedAt}_${idx}`,
                      name: s.role,
                      role: "Dynamically spawned specialist",
                      model: s.model,
                      costPerRunUsd: Number(s.costUsd.toFixed(4)),
                    });
                  }
                  if (addedAgents.length > 0) {
                    updated = {
                      ...updated,
                      fleet: {
                        ...updated.fleet,
                        agents: [...updated.fleet.agents, ...addedAgents],
                      },
                    };
                  }
                }
                const latestDiskTopology = readFleetTopology(crewDir);
                if (latestDiskTopology) {
                  updated = syncCrewFleetFromTopology(updated, latestDiskTopology, modelConfig);
                }
                return updated;
              });

              let nextArtifacts = latestState.artifacts;
              for (const art of runOut.authoredArtifacts) {
                nextArtifacts = upsertCrewArtifact(nextArtifacts, art);
              }

              let mergedInbox = [...latestState.inbox];
              const freshInboxItems: typeof runOut.createdInboxItems extends readonly (infer T)[]
                ? T[]
                : never = [];

              for (const candidate of runOut.createdInboxItems) {
                const normEntity = candidate.contextEntity.trim().toLowerCase();
                const matchIdx = mergedInbox.findIndex((existing) => {
                  if (existing.crewId !== crewId || existing.status !== "open") {
                    return false;
                  }
                  if (
                    candidate.category === "known_unknown" &&
                    existing.category === "known_unknown"
                  ) {
                    return true;
                  }
                  if (existing.category !== candidate.category) {
                    return false;
                  }
                  if (normEntity && existing.contextEntity.trim().toLowerCase() === normEntity) {
                    return true;
                  }
                  return (
                    existing.title.trim().toLowerCase() === candidate.title.trim().toLowerCase()
                  );
                });

                if (matchIdx >= 0) {
                  const existing = mergedInbox[matchIdx];
                  if (existing) {
                    // Update the existing open Inbox item in place instead of piling up duplicates.
                    mergedInbox = mergedInbox.map((item, idx) =>
                      idx === matchIdx
                        ? {
                            ...existing,
                            title: candidate.title,
                            summary: candidate.summary,
                            proposedAction: candidate.proposedAction,
                            createdAt: candidate.createdAt,
                            ...(candidate.pausedBy ? { pausedBy: candidate.pausedBy } : {}),
                            ...(candidate.sourceSessionId
                              ? { sourceSessionId: candidate.sourceSessionId }
                              : {}),
                            ...(candidate.sourceEventSeq !== undefined
                              ? { sourceEventSeq: candidate.sourceEventSeq }
                              : {}),
                            ...(candidate.previewDiff
                              ? { previewDiff: candidate.previewDiff }
                              : {}),
                          }
                        : item,
                    );
                    const pending = options.pendingWrites.get(candidate.id);
                    const candidateApproval = options.store.getApprovalRequest(candidate.id);
                    if (pending || candidateApproval) {
                      options.pendingWrites.delete(candidate.id);
                      if (candidateApproval) {
                        options.store.updateApprovalStatus(candidate.id, {
                          status: "revoked",
                          resolvedAtMs: finishedAt,
                          error: `Superseded by deduplicated Inbox item ${existing.id}`,
                        });
                        createPersistedApprovalRequest({
                          store: options.store,
                          secretVault: options.secretVault,
                          pendingWrites: options.pendingWrites,
                          itemId: existing.id,
                          idempotencyKey: candidateApproval.idempotencyKey,
                          runId: candidateApproval.runId,
                          crewId: candidateApproval.crewId,
                          tool: candidateApproval.tool,
                          args: candidateApproval.args,
                          requestedByActor: candidateApproval.requestedByActor,
                          ...(candidateApproval.assignedApproverId
                            ? { assignedApproverId: candidateApproval.assignedApproverId }
                            : {}),
                          ...(candidateApproval.assignedApproverName
                            ? { assignedApproverName: candidateApproval.assignedApproverName }
                            : {}),
                          allowedRoles: candidateApproval.allowedRoles,
                          ...(candidateApproval.allowedTeams
                            ? { allowedTeams: candidateApproval.allowedTeams }
                            : {}),
                          scope: candidateApproval.scope,
                          ...(candidateApproval.scopedUserId
                            ? { scopedUserId: candidateApproval.scopedUserId }
                            : {}),
                          ...(candidateApproval.workItemId
                            ? { workItemId: candidateApproval.workItemId }
                            : {}),
                          ...(candidateApproval.workItemRevision !== undefined
                            ? { workItemRevision: candidateApproval.workItemRevision }
                            : {}),
                          idempotent: candidateApproval.idempotent,
                          createdAtMs: candidateApproval.createdAtMs,
                          ...(candidateApproval.expiresAtMs !== undefined
                            ? { expiresAtMs: candidateApproval.expiresAtMs }
                            : {}),
                        });
                      } else if (pending) {
                        options.pendingWrites.set(existing.id, { ...pending, itemId: existing.id });
                      }
                    }
                  }
                  continue;
                }

                freshInboxItems.push(candidate);
                mergedInbox = [candidate, ...mergedInbox];
              }

              const slackBotToken = !isDryRun ? options.secretVault.getNamed("slack") : undefined;
              if (slackBotToken && freshInboxItems.length > 0) {
                const mirrored = new Map<
                  string,
                  { readonly channelId: string; readonly messageTs: string }
                >();
                for (const item of freshInboxItems) {
                  const posted = await postInboxItemToSlack({
                    botToken: slackBotToken,
                    item,
                    crew: activeCrew,
                    members: latestState.orgMembers,
                    fetchImpl,
                  }).catch(() => null);
                  if (posted) {
                    mirrored.set(item.id, posted);
                  }
                }
                if (mirrored.size > 0) {
                  mergedInbox = mergedInbox.map((item) => {
                    const loc = mirrored.get(item.id);
                    return loc
                      ? { ...item, slackChannelId: loc.channelId, slackMessageTs: loc.messageTs }
                      : item;
                  });
                }
              }

              const decision: DecisionRecord = {
                id: `dec_${runId}`,
                timestamp: new Date(finishedAt).toISOString().slice(11, 19),
                crewName: crew.name,
                entityName: crew.goal?.kpiLabel ?? crew.name,
                actor: `${crew.name} (${modelConfig.provider})`,
                executionPlane:
                  runOut.plane === "script" ? "deterministic-script" : "cognitive-skill",
                decision: runOut.action,
                rationale: runOut.summary,
                outcome: isDryRun
                  ? "Drafted without sending"
                  : freshInboxItems.length > 0
                    ? "Waiting on approval in Inbox"
                    : "Run recorded",
              };

              options.setState({
                ...latestState,
                crews: nextCrews,
                artifacts: nextArtifacts,
                inbox: mergedInbox,
                modelRoutes: recordModelRouteSpend(
                  latestState.modelRoutes,
                  modelConfig,
                  runOut.costUsd,
                ),
                workingNow: latestState.workingNow.filter((w) => w.id !== workId),
                decisionLedger: [decision, ...latestState.decisionLedger].slice(0, 80),
              });

              if (
                slackBotToken &&
                runOut.status === "progressed" &&
                freshInboxItems.length === 0 &&
                (activeCrew.channels?.length ?? 0) > 0
              ) {
                const prUrl = runOut.session.events
                  .filter((e) => e.kind === "tool_call")
                  .map((e) => {
                    const out =
                      e.result && typeof e.result === "object"
                        ? (e.result as Record<string, unknown>)
                        : undefined;
                    return typeof out?.url === "string" ? out.url : undefined;
                  })
                  .find((u): u is string => Boolean(u));
                const hasExternalWrite = runOut.session.events.some(
                  (e) => e.kind === "tool_call" && e.effect === "write",
                );
                const hasExecutedTool = runOut.session.events.some((e) => e.kind === "tool_call");
                const hasProgressUpdate = Boolean(runOut.overallProgress?.trim());
                const normalizedAction = runOut.action.trim().toLowerCase();
                const isIdleAction =
                  normalizedAction === "" ||
                  normalizedAction === "idle" ||
                  normalizedAction === "no_op";
                if (
                  !isIdleAction &&
                  (prUrl ||
                    hasExternalWrite ||
                    runOut.authoredArtifacts.length > 0 ||
                    hasExecutedTool ||
                    hasProgressUpdate)
                ) {
                  await postCrewUpdateToSlack({
                    botToken: slackBotToken,
                    crew: activeCrew,
                    headline: runOut.action,
                    detail: runOut.overallProgress ?? runOut.summary,
                    ...(prUrl ? { url: prUrl } : {}),
                    fetchImpl,
                  }).catch(() => []);
                }
              }

              for (const item of freshInboxItems) {
                await options.bus.publish({
                  topic: "inbox.item.created",
                  sourcePrincipal: crewId,
                  targetScope: "org",
                  payload: { itemId: item.id, category: item.category, title: item.title },
                });
              }

              await options.bus.publish({
                topic: "crew.kpi.updated",
                sourcePrincipal: crewId,
                targetScope: crewId,
                payload: {
                  sessionId: runId,
                  status: runOut.status,
                  runsCompleted: allSessions.length,
                  costUsd: runOut.costUsd,
                  summary: runOut.summary,
                },
              });
              if (
                options.wikiLibrarian &&
                !isDryRun &&
                runOut.session.outcome?.passed &&
                runOut.summary.length > 25 &&
                options.allowLiveCli
              ) {
                options.wikiLibrarian.enqueueIngest({
                  title: `${crew.name}: ${runOut.action}`,
                  source: `crew:${crew.id}/${runId}`,
                  ownerCrew: crew.name,
                  content: [
                    `Crew goal: ${crew.goal?.headline ?? crew.summary}`,
                    `Action: ${runOut.action}`,
                    `Summary: ${runOut.summary}`,
                    ...(runOut.overallProgress
                      ? [`Overall progress: ${runOut.overallProgress}`]
                      : []),
                    ...(runOut.authoredArtifacts.length > 0
                      ? [
                          `Authored files: ${runOut.authoredArtifacts.map((a) => a.path).join(", ")}`,
                        ]
                      : []),
                  ].join("\n"),
                });
              }
              // Non-blocking Inbox: pending `approval` items stay parked in the outbox while the
              // crew keeps shipping other unblocked work. Only pause rapid ticking if the crew
              // itself explicitly declared all remaining work blocked (`needs_human_input`).
              let latestCrew = nextCrews.find((c) => c.id === crewId) ?? activeCrew;

              // Automatic Post-Promotion Live Reality Watchdog (ADR 0004):
              // monitors >=3 live post-promotion runs on the active harnessVersion; if live primary
              // KPI drops or failure/negative-outcome counter-metric spikes, automatically reverts
              // both disk harness files and crew.harnessVersion and pins a golden rollback ReplayCase.
              if (!isDryRun) {
                const watchdogState = options.getState();
                const latestPromoted = watchdogState.metaProposals.find(
                  (p) =>
                    p.crewId === crewId &&
                    p.status === "promoted" &&
                    p.candidateVersion === latestCrew.harnessVersion &&
                    p.gateDecision?.evaluatedAtMs !== undefined,
                );
                const promotedAtMs = latestPromoted?.gateDecision?.evaluatedAtMs;
                if (latestPromoted?.candidateVersion && promotedAtMs !== undefined) {
                  const postPromoSessions = allSessions.filter(
                    (s) =>
                      s.mode === "live" &&
                      s.configVersion === latestPromoted.candidateVersion &&
                      s.startedAtMs >= promotedAtMs,
                  );
                  if (postPromoSessions.length >= 3) {
                    const scoreOf = (s: SessionRecord): number =>
                      s.outcome?.primaryScore ?? (s.outcome?.passed ? 0.85 : 0.25);
                    const avgLiveScore =
                      postPromoSessions.reduce((sum, s) => sum + scoreOf(s), 0) /
                      postPromoSessions.length;
                    const sessionCounter = Math.max(
                      ...postPromoSessions.map(
                        (s) => s.outcome?.counterMetric ?? (s.outcome?.passed === false ? 0.5 : 0),
                      ),
                    );
                    const versionOutcomes = readOutcomeLog(crewDir, 60).filter(
                      (o) => o.harnessVersion === latestPromoted.candidateVersion,
                    );
                    const negativeOutcomeCount = versionOutcomes.filter(
                      (o) =>
                        o.kind === "pr_closed_unmerged" ||
                        o.kind === "inbox_rejected" ||
                        o.kind === "steering_correction",
                    ).length;
                    const observedCounterMetric = Math.max(
                      sessionCounter,
                      negativeOutcomeCount / postPromoSessions.length,
                    );
                    const failingSession = [...postPromoSessions].sort(
                      (a, b) => scoreOf(a) - scoreOf(b),
                    )[0];
                    const minPrimaryScore = latestPromoted.replayVerdict
                      ? Math.max(
                          0.55,
                          Math.min(0.85, latestPromoted.replayVerdict.avgPrimaryScore - 0.15),
                        )
                      : 0.6;
                    const watchdogVerdict = checkRealityWatchdog(
                      {
                        activeVersion: latestPromoted.candidateVersion,
                        previousVersion: latestPromoted.baseVersion ?? "v1.0.0",
                        observedPrimaryScore: avgLiveScore,
                        observedCounterMetric,
                        ...(failingSession ? { failingSession } : {}),
                      },
                      { minPrimaryScore, maxCounterMetric: 0.25 },
                    );
                    if (watchdogVerdict.status === "rollback") {
                      const rolled = rollbackMaterializedHarnessPatch({
                        state: watchdogState,
                        proposalId: latestPromoted.id,
                        dataDir: options.dataDir,
                        orgModel: modelConfig,
                        store: options.store,
                        nowMs: options.nowMs(),
                      });
                      const goldenCase: ReplayCase = {
                        id: watchdogVerdict.newGoldenCaseId,
                        crewId,
                        role: "target",
                        title: `Watchdog rollback: ${latestPromoted.title}`,
                        sourceSessionId: failingSession?.sessionId ?? runOut.session.sessionId,
                        forkEventSeq: 1,
                        origin: "watchdog_rollback",
                        expectedOutcome: `Prevent live regression that rolled back ${latestPromoted.targetPath}: ${watchdogVerdict.reason}`,
                        baselinePassed: false,
                      };
                      const nextStateWithGolden: HorizonWorkbenchState = {
                        ...rolled.nextState,
                        replayCases: [
                          goldenCase,
                          ...(rolled.nextState.replayCases ?? []).filter(
                            (rc) => rc.id !== goldenCase.id,
                          ),
                        ],
                      };
                      options.setState(nextStateWithGolden);
                      latestCrew =
                        nextStateWithGolden.crews.find((c) => c.id === crewId) ?? latestCrew;
                      await options.bus.publish({
                        topic: "meta.watchdog.rollback",
                        sourcePrincipal: "watchdog/reality",
                        targetScope: crewId,
                        payload: {
                          proposalId: latestPromoted.id,
                          activeVersion: latestPromoted.candidateVersion,
                          revertToVersion: watchdogVerdict.revertToVersion,
                          reason: watchdogVerdict.reason,
                          revertedPaths: rolled.revertedPaths,
                          newGoldenCaseId: watchdogVerdict.newGoldenCaseId,
                        },
                      });
                    }
                  }
                }
              }
              // Post-cycle automatic context compaction (runs cleanly outside the hot LLM turn loop;
              // archives raw files before compacting and never blocks or fails the crew tick).
              if (!isDryRun) {
                const apiKeyForCompact =
                  modelConfig.mode === "api_key"
                    ? options.secretVault.getNamed(`llm:${modelConfig.provider}`)
                    : undefined;
                await maybeCompactCrewContext({
                  crew: latestCrew,
                  crewDir: join(options.dataDir, "crews", crewSlug(crewId)),
                  learnedRules,
                  orgModel: modelConfig,
                  ...(apiKeyForCompact ? { apiKey: apiKeyForCompact } : {}),
                  fetchImpl,
                  allowLiveCli: options.allowLiveCli ?? false,
                  nowMs: finishedAt,
                }).catch(() => undefined);
              }
              const latestStatus = crewStatus(latestCrew);
              const parkedStatus =
                runOut.status === "needs_human_input" ||
                runOut.status === "blocked" ||
                runOut.status === "waiting"
                  ? runOut.status
                  : null;
              const isParkedRun = parkedStatus !== null;
              if (parkedStatus !== null) {
                const persistedDueAtMs =
                  parkedStatus === "waiting"
                    ? (runOut.dueAtMs ?? finishedAt + runOut.nextCheckSeconds * 1000)
                    : runOut.dueAtMs;
                options.store.saveCrewWakeState({
                  crewId,
                  status: parkedStatus,
                  reason: runOut.blocker ?? runOut.summary,
                  ...(runOut.waitingOn ? { waitingOn: runOut.waitingOn } : {}),
                  ...((runOut.waitingDependency ?? runOut.waitingOn)
                    ? { waitingDependency: runOut.waitingDependency ?? runOut.waitingOn }
                    : {}),
                  ...(persistedDueAtMs !== undefined ? { dueAtMs: persistedDueAtMs } : {}),
                  ...(runOut.workItemId ? { workItemId: runOut.workItemId } : {}),
                  ...(runOut.workItemRevision !== undefined
                    ? { workItemRevision: runOut.workItemRevision }
                    : {}),
                  ...(runOut.ownerRole ? { ownerRole: runOut.ownerRole } : {}),
                  ...(runOut.missingEvidence ? { missingEvidence: runOut.missingEvidence } : {}),
                  updatedAtMs: finishedAt,
                });
              } else {
                options.store.clearCrewWakeState(crewId);
              }

              if (isParkedRun || latestStatus === "paused" || runOut.nextCheckSeconds > 15) {
                await options.sandboxManager?.pauseIdle(crewId);
              }

              const lastMetaSessionCount = readLastMetaSessionCount(crewId, allSessions.length);
              if (
                allSessions.length - lastMetaSessionCount >= metaEvery &&
                !activeMetaLoops.has(crewId)
              ) {
                // Launch Meta-Loop asynchronously outside the crew mailbox so normal crew ticks never stall.
                void launchMetaLoop(crewId).catch(() => undefined);
              }

              if (running && latestStatus !== "paused") {
                if (isParkedRun) {
                  const wakeDue = options.store.getCrewWakeState(crewId)?.dueAtMs;
                  if (wakeDue !== undefined) {
                    scheduleAfterDelayMs = Math.max(25, wakeDue - finishedAt);
                  }
                } else {
                  scheduleAfterDelayMs =
                    tickIntervalMs < 5_000
                      ? tickIntervalMs
                      : Math.min(tickIntervalMs, Math.max(5_000, runOut.nextCheckSeconds * 1000));
                }
              }

              return runOut.session;
            }
          },
        );
        return slotRecord.output;
      },
    );
  }

  return {
    start() {
      if (running) {
        return;
      }
      running = true;
      ensureCrewLoops();
      coordinatorTimer = setInterval(
        ensureCrewLoops,
        Math.min(15_000, Math.max(40, tickIntervalMs)),
      );
      coordinatorTimer.unref();
    },

    stop() {
      running = false;
      if (coordinatorTimer) {
        clearInterval(coordinatorTimer);
        coordinatorTimer = null;
      }
      for (const handle of crewTimers.values()) {
        clearTimeout(handle);
      }
      crewTimers.clear();
    },

    wake(crewId?: string) {
      if (!running || (options.isOrgInitialized && !options.isOrgInitialized())) {
        return;
      }
      const wakeOne = (id: string): void => {
        options.store.clearCrewWakeState(id);
        if (isCrewActive(id)) {
          pendingWakeRequested.add(id);
        } else {
          scheduleCrewNext(id, 50);
        }
      };
      if (crewId) {
        wakeOne(crewId);
      } else {
        for (const c of options.getState().crews) {
          if (crewStatus(c) !== "paused") {
            wakeOne(c.id);
          }
        }
      }
    },

    status(): CrewDaemonStatus {
      const activeCrews = options.getState().crews.filter((c) => crewStatus(c) !== "paused").length;
      return {
        running,
        tickIntervalMs,
        activeCrews,
        totalTicks,
        totalSessionsRecorded,
        totalMetaCycles,
      };
    },

    tickCrew,

    runMetaLoop(crewId) {
      return launchMetaLoop(crewId);
    },

    async waitForIdleMetaLoops() {
      while (activeMetaLoops.size > 0) {
        await Promise.allSettled([...activeMetaLoops.values()]);
      }
    },

    listSessions,

    getLiveRunSnapshot(crewId: string): LiveRunSnapshot | null {
      const snap = activeRunSnapshots.get(crewId);
      if (!snap) {
        return null;
      }
      return {
        runId: snap.runId,
        crewId: snap.crewId,
        startedAtMs: snap.startedAtMs,
        currentStep: snap.currentStep,
        maxSteps: snap.maxSteps,
        lastProgressLabel: snap.lastProgressLabel,
        recentEvents: [...snap.recentEvents],
        workers: [...snap.workers.values()],
      };
    },
  };
}
