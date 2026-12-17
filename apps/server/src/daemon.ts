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
  EntityMailbox,
  type RuntimeStore,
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
  type CrewParkResumeReason,
  type CrewParkState,
  type ParkedScopeRecord,
  applyEmpiricalCrewMetrics,
  attachScriptToFleet,
  buildParkedScopeRecord,
  crewSlug,
  evaluateParkedScope,
  isParkingStatus,
  isTriggerRelevantToPark,
  loadCrewHarnessFiles,
  mergeInboxItemsForCrew,
  normalizeCrewNudges,
  parseCrewParkState,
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
import { executeFleetProgram, selectDuePrograms } from "./program-runner.js";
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
  getParkState(crewId: string): CrewParkState | null;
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
  readonly executeCrewRunImpl?: typeof executeCrewRun;
  readonly allowLiveCli?: boolean;
  /** Interval for continuous background ticks (default 120s). */
  readonly tickIntervalMs?: number;
  /** Trigger an automatic replay Meta-Loop every N recorded sessions per crew (default 5). */
  readonly metaLoopEveryNSessions?: number;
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
  const tickIntervalMs = options.tickIntervalMs ?? 120_000;
  const metaEvery = Math.max(1, options.metaLoopEveryNSessions ?? 5);
  const fetchImpl = options.fetchImpl ?? fetch;
  const runCrewCycle = options.executeCrewRunImpl ?? executeCrewRun;
  const MAX_TIMEOUT_MS = 2_147_483_647;

  let running = false;
  let totalTicks = 0;
  let totalSessionsRecorded = 0;
  let totalMetaCycles = 0;
  const activeMetaLoops = new Map<string, Promise<MetaLoopCycleSummary | null>>();
  const consecutiveModelFailures = new Map<string, number>();
  const crewSpendDate = new Map<string, string>();
  type TimerMode = "normal" | "parked_retry" | "wake";
  const crewTimers = new Map<
    string,
    { readonly handle: ReturnType<typeof setTimeout>; readonly mode: TimerMode }
  >();
  /** Crews currently executing inside `tickCrew`; prevents overlapping background wake accumulation. */
  const activeRunningCrews = new Set<string>();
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

  function clampTimerDelayMs(delayMs: number): number {
    if (!Number.isFinite(delayMs)) {
      return Math.max(25, tickIntervalMs);
    }
    return Math.max(25, Math.min(MAX_TIMEOUT_MS, Math.round(delayMs)));
  }

  function readCrewParkState(crewId: string): CrewParkState | null {
    const saved = options.store.getStep("crew-parking", crewId);
    if (!saved.found) {
      return null;
    }
    return parseCrewParkState(saved.value);
  }

  function writeCrewParkState(crewId: string, next: CrewParkState | null): void {
    const hasCrew = Boolean(next?.crew);
    const hasEntities = Boolean(next?.entities && Object.keys(next.entities).length > 0);
    if (!hasCrew && !hasEntities) {
      options.store.saveStep("crew-parking", crewId, null);
      return;
    }
    options.store.saveStep("crew-parking", crewId, {
      ...(next?.crew ? { crew: next.crew } : {}),
      ...(hasEntities && next?.entities ? { entities: next.entities } : {}),
    });
  }

  function inspectCrewPark(
    crewId: string,
    state: HorizonWorkbenchState,
    now: number,
  ):
    | { readonly parked: false; readonly resumingFromPark: false }
    | {
        readonly parked: true;
        readonly retryAtMs: number | null;
        readonly record: ParkedScopeRecord;
      }
    | {
        readonly parked: false;
        readonly resumingFromPark: true;
        readonly resumeReason: Exclude<CrewParkResumeReason, "inbound_trigger">;
        readonly record: ParkedScopeRecord;
      } {
    const parkState = readCrewParkState(crewId);
    if (!parkState?.crew) {
      return { parked: false, resumingFromPark: false };
    }
    const crew = state.crews.find((c) => c.id === crewId);
    if (!crew) {
      return { parked: false, resumingFromPark: false };
    }
    const crewDir = join(options.dataDir, "crews", crewSlug(crewId));
    const evaluation = evaluateParkedScope({
      record: parkState.crew,
      crew,
      inbox: state.inbox,
      backlogItems: readBacklog(crewDir),
      nowMs: now,
    });
    if (evaluation.parked) {
      return { parked: true, retryAtMs: evaluation.retryAtMs, record: parkState.crew };
    }
    return {
      parked: false,
      resumingFromPark: true,
      resumeReason: evaluation.resumeReason,
      record: parkState.crew,
    };
  }

  function clearCrewTimer(crewId: string): void {
    const existing = crewTimers.get(crewId);
    if (existing) {
      clearTimeout(existing.handle);
      crewTimers.delete(crewId);
    }
  }

  function scheduleCrewNext(crewId: string, delayMs: number, mode: TimerMode = "normal"): void {
    if (!running) {
      return;
    }
    clearCrewTimer(crewId);
    // Maintain at most ONE outstanding scheduled wake per crew: never queue redundant
    // background ticks behind an already-running crew (prevents 17-57ms burst stampedes).
    if (activeRunningCrews.has(crewId)) {
      return;
    }
    const next = setTimeout(() => {
      crewTimers.delete(crewId);
      if (!running || activeRunningCrews.has(crewId)) {
        return;
      }
      if (options.isOrgInitialized && !options.isOrgInitialized()) {
        scheduleCrewNext(crewId, Math.max(50, tickIntervalMs), "normal");
        return;
      }
      void tickCrew(crewId).catch(() => {
        scheduleCrewNext(crewId, tickIntervalMs, "normal");
      });
    }, clampTimerDelayMs(delayMs));
    next.unref();
    crewTimers.set(crewId, { handle: next, mode });
  }

  function ensureCrewLoops(): void {
    if (!running || (options.isOrgInitialized && !options.isOrgInitialized())) {
      return;
    }
    const now = options.nowMs();
    const state = options.getState();
    const active = state.crews.filter((c) => crewStatus(c) !== "paused");
    for (const c of active) {
      if (activeRunningCrews.has(c.id)) {
        continue;
      }
      const parkCheck = inspectCrewPark(c.id, state, now);
      const existing = crewTimers.get(c.id);
      if (parkCheck.parked) {
        if (parkCheck.retryAtMs === null) {
          clearCrewTimer(c.id);
          continue;
        }
        if (!existing || existing.mode !== "parked_retry") {
          scheduleCrewNext(c.id, parkCheck.retryAtMs - now, "parked_retry");
        }
        continue;
      }
      if (parkCheck.resumingFromPark) {
        if (!existing || existing.mode === "parked_retry") {
          scheduleCrewNext(c.id, 25, "wake");
        }
        continue;
      }
      if (!existing) {
        scheduleCrewNext(c.id, tickIntervalMs, "normal");
      }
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
    const dispatchRunId = `dispatch_${crewSlug(crewId)}_${options.nowMs()}_${totalTicks + 1}`;
    clearCrewTimer(crewId);
    return runDurable(
      options.store,
      mailbox,
      {
        runId: dispatchRunId,
        crewId,
        entityKey: crewId,
        nowMs: options.nowMs,
      },
      async (durableCtx) => {
        activeRunningCrews.add(crewId);
        let scheduleAfterDelayMs: number | null = null;
        let scheduleAfterMode: TimerMode = "normal";
        try {
          const state = options.getState();
          const crew = state.crews.find((c) => c.id === crewId);
          if (!crew || crewStatus(crew) === "paused") {
            return null;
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
            ledgerTodayUsd > 0 ? ledgerTodayUsd : isSameSavedDay ? (crew.spentTodayUsd ?? 0) : 0;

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
          if (orgModelConfig.monthlyCapUsd > 0 && ledgerMonthUsd >= orgModelConfig.monthlyCapUsd) {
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
          const backlogItems = readBacklog(crewDir);
          const actionableItems = selectActionableWorkItems(backlogItems, 8);
          const initialParkState = readCrewParkState(crewId);

          // --- Parking Gate: skip parked scheduled loops with $0 LLM until a matching resume event or due retry ---
          if (!trigger && initialParkState?.crew) {
            const parkEval = evaluateParkedScope({
              record: initialParkState.crew,
              crew: activeCrew,
              inbox: options.getState().inbox,
              backlogItems,
              nowMs: now,
            });
            if (parkEval.parked) {
              await options.bus.publish({
                topic: "crew.dispatch.skipped_parked",
                sourcePrincipal: crewId,
                targetScope: crewId,
                payload: {
                  reason: initialParkState.crew.reason,
                  retryAtMs: initialParkState.crew.retryAtMs,
                  waitingInboxItemIds: initialParkState.crew.waitingInboxItemIds,
                },
              });
              if (
                running &&
                crewStatus(activeCrew) !== "paused" &&
                initialParkState.crew.retryAtMs !== null
              ) {
                scheduleAfterDelayMs = clampTimerDelayMs(initialParkState.crew.retryAtMs - now);
                scheduleAfterMode = "parked_retry";
              }
              return null;
            }
            await options.bus.publish({
              topic: "crew.park.resumed",
              sourcePrincipal: crewId,
              targetScope: crewId,
              payload: {
                reason: initialParkState.crew.reason,
                resumeReason: parkEval.resumeReason,
              },
            });
          } else if (trigger && initialParkState) {
            const triggerKey = trigger.entityKey?.trim();
            if (
              initialParkState.crew &&
              isTriggerRelevantToPark(initialParkState.crew, triggerKey)
            ) {
              await options.bus.publish({
                topic: "crew.park.resumed",
                sourcePrincipal: crewId,
                targetScope: crewId,
                payload: {
                  reason: initialParkState.crew.reason,
                  resumeReason: "inbound_trigger",
                  ...(triggerKey ? { entityKey: triggerKey } : {}),
                },
              });
            } else if (triggerKey && initialParkState.entities?.[triggerKey]) {
              await options.bus.publish({
                topic: "crew.park.resumed",
                sourcePrincipal: crewId,
                targetScope: crewId,
                payload: {
                  reason: initialParkState.entities[triggerKey].reason,
                  resumeReason: "inbound_trigger",
                  entityKey: triggerKey,
                },
              });
            }
          }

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
              const escalations: {
                readonly path: string;
                readonly summary: string;
                readonly workItemId?: string;
              }[] = [];
              let updatedScripts = activeCrew.fleet?.scripts ?? [];

              for (const prog of duePrograms) {
                progSeq += 1;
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

              if (escalations.length > 0) {
                const firstEsc = escalations[0];
                effectiveTrigger = {
                  triggerKind: "event",
                  actor: firstEsc?.path ?? "fleet-program",
                  topic: "program.needs_judgment",
                  payload: {
                    escalations,
                    ...(trigger ? { originalTrigger: trigger } : {}),
                  },
                  feedbackText: escalations
                    .map(
                      (e) =>
                        `Autonomous program ${e.path} requested judgment${e.workItemId ? ` (WorkItem ${e.workItemId})` : ""}: ${e.summary}`,
                    )
                    .join("\n"),
                  ...(firstEsc?.workItemId ? { entityKey: firstEsc.workItemId } : {}),
                };
                if (firstEsc?.workItemId) {
                  await options.bus.publish({
                    topic: "crew.program.escalated",
                    sourcePrincipal: crewId,
                    targetScope: crewId,
                    payload: { workItemId: firstEsc.workItemId, summary: firstEsc.summary },
                  });
                }
              } else if (
                !trigger &&
                actionableItems.length === 0 &&
                (activeCrew.nudges ?? []).length === 0
              ) {
                totalTicks += 1;
                const progSessionId = `prog_${crewSlug(crewId)}_${now}_${totalTicks}`;
                const finishedAt = options.nowMs();
                const summary = `Executed ${duePrograms.length} autonomous program${duePrograms.length === 1 ? "" : "s"} ($0 LLM): ${duePrograms.map((p) => p.path).join(", ")}`;
                programEvents.push({
                  seq: progSeq + 1,
                  atMs: finishedAt,
                  kind: "decision",
                  plane: "script",
                  summary,
                  outcome: "completed_autonomous_program",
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
                    passed: true,
                    primaryScore: 0.9,
                    counterMetric: 0,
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
            const refreshedActionable = selectActionableWorkItems(readBacklog(crewDir), 8);
            const hasPendingNudges = (activeCrew.nudges ?? []).some((n) => n.trim().length > 0);
            const reconciler = createGoalReconciler({
              crewId,
              dailyBudgetUsd: dailyCap > 0 ? dailyCap : Number.MAX_SAFE_INTEGER,
              store: options.store,
              nowMs: options.nowMs,
              async observeGoals() {
                const goalProgress = activeCrew.goal?.progress ?? 0;
                return [
                  {
                    goalId: "actionable-work-items",
                    current: 0,
                    target: refreshedActionable.length,
                  },
                  { goalId: "pending-nudges", current: 0, target: hasPendingNudges ? 1 : 0 },
                  { goalId: "primary-goal", current: goalProgress, target: 1 },
                ];
              },
              async dispatchWork() {
                // Execution dispatched durably below
              },
            });
            const reconcileReport = await reconciler.tick();
            if (reconcileReport.status === "on_target") {
              if (initialParkState?.crew) {
                writeCrewParkState(crewId, {
                  ...(initialParkState.entities ? { entities: initialParkState.entities } : {}),
                });
              }
              await options.bus.publish({
                topic: "crew.dispatch.skipped_idle",
                sourcePrincipal: crewId,
                targetScope: crewId,
                payload: { reason: "goal_on_target_no_actionable_work" },
              });
              if (running && crewStatus(activeCrew) !== "paused") {
                scheduleAfterDelayMs = tickIntervalMs;
                scheduleAfterMode = "normal";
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
          const seenNudgesInRun = new Set<string>(normalizeCrewNudges(activeCrew.nudges));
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
            runOut = await durableCtx.step("execute_crew_cycle", () =>
              runCrewCycle({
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
                getLiveNudges: () => {
                  const liveNudges =
                    options.getState().crews.find((c) => c.id === crewId)?.nudges ?? [];
                  for (const n of normalizeCrewNudges(liveNudges)) {
                    seenNudgesInRun.add(n);
                  }
                  return liveNudges;
                },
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
                    workingNow: cur.workingNow.map((w) => (w.id === workId ? { ...w, label } : w)),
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
            if (initialParkState?.crew) {
              writeCrewParkState(crewId, {
                ...initialParkState,
                crew: {
                  ...initialParkState.crew,
                  retryAtMs: options.nowMs() + backoffMs,
                },
              });
            }
            if (running && crewStatus(activeCrew) !== "paused") {
              scheduleAfterDelayMs = backoffMs;
              scheduleAfterMode = initialParkState?.crew ? "parked_retry" : "normal";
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
            );
            const fleetModelsForSync = resolveFleetModels(
              modelConfig,
              updated.modelTier ?? "balanced",
            );
            for (const art of runOut.authoredArtifacts) {
              if (art.kind === "script") {
                updated = attachScriptToFleet(updated, art, `${crewId}/s_${art.path}`);
              } else if (art.kind === "agent") {
                updated = syncAgentSpecToFleet(updated, art.path, art.content, fleetModelsForSync);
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
              const existingNames = new Set(updated.fleet.agents.map((a) => a.name.toLowerCase()));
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

          const inboxMerge = mergeInboxItemsForCrew(
            latestState.inbox,
            crewId,
            runOut.createdInboxItems,
          );
          let mergedInbox = [...inboxMerge.mergedInbox];
          const freshInboxItems = [...inboxMerge.freshInboxItems];
          for (const rebind of inboxMerge.reboundPendingWriteIds) {
            const pending = options.pendingWrites.get(rebind.fromId);
            if (pending) {
              options.pendingWrites.delete(rebind.fromId);
              options.pendingWrites.set(rebind.toId, { ...pending, itemId: rebind.toId });
            }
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
            executionPlane: runOut.plane === "script" ? "deterministic-script" : "cognitive-skill",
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
                ...(runOut.overallProgress ? [`Overall progress: ${runOut.overallProgress}`] : []),
                ...(runOut.authoredArtifacts.length > 0
                  ? [`Authored files: ${runOut.authoredArtifacts.map((a) => a.path).join(", ")}`]
                  : []),
              ].join("\n"),
            });
          }
          // Non-blocking Inbox: pending `approval` items stay parked in the outbox while the
          // crew keeps shipping other unblocked work. Runs that end in `blocked`, `waiting`,
          // or `needs_human_input` persist a typed park record so scheduled ticks, coordinator
          // sweeps, unchanged nudges, and restarts do not re-run the same paid loop.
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
                  latestCrew = nextStateWithGolden.crews.find((c) => c.id === crewId) ?? latestCrew;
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
          const parkReason = isParkingStatus(runOut.status) ? runOut.status : null;
          if (parkReason !== null || latestStatus === "paused" || runOut.nextCheckSeconds > 15) {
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

          const latestBacklog = readBacklog(crewDir);
          const triggerEntityKey = effectiveTrigger?.entityKey?.trim();
          const remainingEntities: Record<string, ParkedScopeRecord> = {
            ...(initialParkState?.entities ?? {}),
          };
          if (triggerEntityKey) {
            delete remainingEntities[triggerEntityKey];
          }

          if (parkReason !== null) {
            const openQuestionIds = mergedInbox
              .filter(
                (item) =>
                  item.crewId === crewId &&
                  item.status === "open" &&
                  item.category === "known_unknown",
              )
              .map((item) => item.id);
            const waitingInboxItemIds = [...inboxMerge.touchedOpenItemIds, ...openQuestionIds];
            const focusEntityKey = routeDecision?.focusWorkItem?.entityKey?.trim();
            const parkRecord = buildParkedScopeRecord({
              reason: parkReason,
              parkedAtMs: finishedAt,
              nextCheckSeconds: runOut.nextCheckSeconds,
              waitingInboxItemIds,
              backlogItems: latestBacklog,
              ...(triggerEntityKey ? { triggerEntityKey } : {}),
              ...(focusEntityKey ? { focusEntityKey } : {}),
              seenNudges: [...seenNudgesInRun],
              sourceSessionId: runOut.session.sessionId,
              detail: runOut.summary,
            });
            const hasOtherActionableWork =
              Boolean(triggerEntityKey) &&
              selectActionableWorkItems(latestBacklog, 50).some(
                (item) => item.entityKey?.trim() !== triggerEntityKey,
              );
            const parkEntityOnly =
              Boolean(triggerEntityKey) && !initialParkState?.crew && hasOtherActionableWork;
            if (parkEntityOnly && triggerEntityKey) {
              remainingEntities[triggerEntityKey] = parkRecord;
              writeCrewParkState(crewId, { entities: remainingEntities });
              await options.bus.publish({
                topic: "crew.parked",
                sourcePrincipal: crewId,
                targetScope: crewId,
                payload: {
                  scope: "entity",
                  entityKey: triggerEntityKey,
                  reason: parkRecord.reason,
                  retryAtMs: parkRecord.retryAtMs,
                  waitingInboxItemIds: parkRecord.waitingInboxItemIds,
                  parkedWorkItemIds: parkRecord.parkedWorkItemIds,
                },
              });
              if (running && latestStatus !== "paused") {
                scheduleAfterDelayMs =
                  tickIntervalMs < 5_000
                    ? tickIntervalMs
                    : Math.min(tickIntervalMs, Math.max(5_000, runOut.nextCheckSeconds * 1000));
                scheduleAfterMode = "normal";
              }
            } else {
              writeCrewParkState(crewId, {
                crew: parkRecord,
                ...(Object.keys(remainingEntities).length > 0
                  ? { entities: remainingEntities }
                  : {}),
              });
              await options.bus.publish({
                topic: "crew.parked",
                sourcePrincipal: crewId,
                targetScope: crewId,
                payload: {
                  scope: "crew",
                  reason: parkRecord.reason,
                  retryAtMs: parkRecord.retryAtMs,
                  waitingInboxItemIds: parkRecord.waitingInboxItemIds,
                  parkedWorkItemIds: parkRecord.parkedWorkItemIds,
                  parkedEntityKeys: parkRecord.parkedEntityKeys,
                },
              });
              if (running && latestStatus !== "paused" && parkRecord.retryAtMs !== null) {
                scheduleAfterDelayMs = clampTimerDelayMs(parkRecord.retryAtMs - finishedAt);
                scheduleAfterMode = "parked_retry";
              }
            }
          } else {
            const unrelatedTriggerWhileCrewParked = Boolean(
              triggerEntityKey &&
                initialParkState?.crew &&
                !isTriggerRelevantToPark(initialParkState.crew, triggerEntityKey),
            );
            if (unrelatedTriggerWhileCrewParked && initialParkState?.crew) {
              writeCrewParkState(crewId, {
                crew: initialParkState.crew,
                ...(Object.keys(remainingEntities).length > 0
                  ? { entities: remainingEntities }
                  : {}),
              });
              if (
                running &&
                latestStatus !== "paused" &&
                initialParkState.crew.retryAtMs !== null
              ) {
                scheduleAfterDelayMs = clampTimerDelayMs(
                  initialParkState.crew.retryAtMs - finishedAt,
                );
                scheduleAfterMode = "parked_retry";
              }
            } else {
              writeCrewParkState(
                crewId,
                Object.keys(remainingEntities).length > 0 ? { entities: remainingEntities } : null,
              );
              if (running && latestStatus !== "paused") {
                scheduleAfterDelayMs =
                  tickIntervalMs < 5_000
                    ? tickIntervalMs
                    : Math.min(tickIntervalMs, Math.max(5_000, runOut.nextCheckSeconds * 1000));
                scheduleAfterMode = "normal";
              }
            }
          }

          return runOut.session;
        } finally {
          activeRunningCrews.delete(crewId);
          if (pendingWakeRequested.delete(crewId)) {
            const postRunPark = inspectCrewPark(crewId, options.getState(), options.nowMs());
            if (!postRunPark.parked) {
              scheduleCrewNext(crewId, 50, "wake");
            } else if (postRunPark.retryAtMs !== null) {
              scheduleCrewNext(
                crewId,
                clampTimerDelayMs(postRunPark.retryAtMs - options.nowMs()),
                "parked_retry",
              );
            }
          } else if (scheduleAfterDelayMs !== null) {
            scheduleCrewNext(crewId, scheduleAfterDelayMs, scheduleAfterMode);
          }
        }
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
      for (const entry of crewTimers.values()) {
        clearTimeout(entry.handle);
      }
      crewTimers.clear();
    },

    wake(crewId?: string) {
      if (!running || (options.isOrgInitialized && !options.isOrgInitialized())) {
        return;
      }
      const now = options.nowMs();
      const state = options.getState();
      const wakeOne = (id: string): void => {
        const parkCheck = inspectCrewPark(id, state, now);
        if (parkCheck.parked) {
          return;
        }
        if (activeRunningCrews.has(id)) {
          pendingWakeRequested.add(id);
        } else {
          scheduleCrewNext(id, 50, "wake");
        }
      };
      if (crewId) {
        wakeOne(crewId);
      } else {
        for (const c of state.crews) {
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

    getParkState(crewId: string): CrewParkState | null {
      return readCrewParkState(crewId);
    },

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
