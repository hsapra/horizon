import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { GlobalEventBus } from "@horizon/bus";
import {
  CLOSED_WORK_ITEM_STATUSES,
  type Crew,
  type DecisionRecord,
  type FleetProgram,
  type FleetProgramTrigger,
  type HorizonWorkbenchState,
  type ReplayCase,
  type ScheduleTrigger,
  type SessionRecord,
  type TraceEvent,
  type TriggerSource,
  type WorkItem,
  checkRealityWatchdog,
  computeNextTriggerFireMs,
  crewStatus,
  isRecurringScheduleTrigger,
  isScheduleTrigger,
  matchEventTrigger,
  memberTeams,
  resolveFleetRoute,
  sameScheduleTrigger,
  selectActionableWorkItems,
} from "@horizon/core";
import type { ConnectedMcpServer } from "@horizon/proxy";
import {
  EntityMailbox,
  type RuntimeStore,
  type SavedTimerEntry,
  type TimerScheduler,
  createGoalReconciler,
  createTimerScheduler,
  parseScheduleDuePayload,
  runDurable,
  utcDayStartMs,
  utcMonthStartMs,
} from "@horizon/runtime";
import type { OrgWiki } from "@horizon/wiki";
import { maybeCompactCrewContext } from "./context-compactor.js";
import { readBacklog, readOutcomeLog, upsertBacklogItem } from "./crew-backlog.js";
import { type InboundCrewTrigger, type PendingToolWrite, executeCrewRun } from "./crew-runner.js";
import {
  applyEmpiricalCrewMetrics,
  attachScriptToFleet,
  crewSlug,
  loadCrewHarnessFiles,
  mergeInboxItemsForCrew,
  normalizeCrewNudges,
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
  readonly scheduledTimers: number;
  readonly nextTimerDueAt: number | null;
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

export interface CrewDispatchOptions {
  readonly force?: boolean;
}

export interface InboundEventDispatchInput {
  readonly source: TriggerSource;
  readonly topic: string;
  readonly actor: string;
  readonly payload: Record<string, unknown>;
  readonly entityKey?: string;
  readonly feedbackText?: string;
  readonly crewId?: string;
  readonly awaitRun?: boolean;
}

export interface InboundEventDispatchResult {
  readonly wokenCrews: readonly string[];
  readonly wokenWorkItems: readonly string[];
  readonly executedPrograms: readonly string[];
}

export interface CrewDaemon {
  start(): void;
  stop(): void;
  wake(crewId?: string, opts?: CrewDispatchOptions): void;
  status(): CrewDaemonStatus;
  tickCrew(
    crewId: string,
    trigger?: InboundCrewTrigger,
    opts?: CrewDispatchOptions,
  ): Promise<SessionRecord | null>;
  dispatchEvent(input: InboundEventDispatchInput): Promise<InboundEventDispatchResult>;
  notifyInboxResolved(
    crewId: string,
    itemId: string,
    actor: string,
    resolutionNote?: string,
  ): Promise<void>;
  notifyNudge(crewId: string, text: string, actor?: string): Promise<boolean>;
  syncCrewTimers(crewId: string): void;
  seedInitialWake(crewId: string): void;
  removeCrewTimers(crewId: string): void;
  listTimers(crewId?: string): readonly SavedTimerEntry[];
  flushDueTimers(): Promise<number>;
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
  readonly executeCrewRunImpl?: typeof executeCrewRun;
  readonly allowLiveCli?: boolean;
  /** Trigger an automatic replay Meta-Loop every N recorded sessions per crew (default 5). */
  readonly metaLoopEveryNSessions?: number;
}

const OPERATOR_RUN_NOW_TRIGGER: InboundCrewTrigger = {
  trigger: { kind: "event", source: "operator", topic: "run_now", label: "Run now" },
  actor: "operator",
  topic: "operator.run_now",
  payload: { forced: true },
};

function workItemTriggerId(workItemId: string, trigger: ScheduleTrigger, idx: number): string {
  return trigger.id?.trim() || `wi_${workItemId}_${idx}`;
}

export function createCrewDaemon(options: CrewDaemonOptions): CrewDaemon {
  const sessionsDir = join(options.dataDir, "sessions");
  const mailbox = new EntityMailbox();
  const metaEvery = Math.max(1, options.metaLoopEveryNSessions ?? 5);
  const fetchImpl = options.fetchImpl ?? fetch;
  const runCrewCycle = options.executeCrewRunImpl ?? executeCrewRun;

  let running = false;
  let totalTicks = 0;
  let totalSessionsRecorded = 0;
  let totalMetaCycles = 0;
  const activeMetaLoops = new Map<string, Promise<MetaLoopCycleSummary | null>>();
  const consecutiveModelFailures = new Map<string, number>();
  const activeRunningCrews = new Set<string>();
  const pendingWakeQueue = new Map<
    string,
    { readonly trigger?: InboundCrewTrigger; readonly force: boolean }[]
  >();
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
  let unsubScheduleDue: (() => void) | null = null;

  const timerScheduler: TimerScheduler = createTimerScheduler({
    store: options.store,
    bus: options.bus,
    nowMs: options.nowMs,
    canFire: () => !options.isOrgInitialized || options.isOrgInitialized(),
    canFireEntry: (entry) => {
      const crew = options.getState().crews.find((c) => c.id === entry.crewId);
      return Boolean(crew && crewStatus(crew) !== "paused");
    },
  });

  function readSeenNudges(crewId: string): readonly string[] {
    const saved = options.store.getStep("crew-seen-nudges", crewId);
    if (!saved.found || !Array.isArray(saved.value)) {
      return [];
    }
    return normalizeCrewNudges(saved.value.filter((v): v is string => typeof v === "string"));
  }

  function writeSeenNudges(crewId: string, nudges: readonly string[]): void {
    options.store.saveStep("crew-seen-nudges", crewId, normalizeCrewNudges(nudges));
  }

  function hasUnseenNudge(crew: Crew): boolean {
    const seen = new Set(readSeenNudges(crew.id));
    return normalizeCrewNudges(crew.nudges).some((n) => !seen.has(n));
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
          summary: `Running live (${live.events.length} trace events recorded so far)...`,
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
    return raw > currentSessionCount ? 0 : raw;
  }

  function persistLastMetaSessionCount(crewId: string, sessionCount: number): void {
    options.store.saveStep("meta-cadence", crewId, {
      lastEvaluatedSessionCount: sessionCount,
      updatedAtMs: options.nowMs(),
    });
  }

  function syncWorkItemTimers(
    crewId: string,
    item: WorkItem,
    fromMs: number,
    preserveExisting = false,
  ): void {
    if (CLOSED_WORK_ITEM_STATUSES.has(item.status)) {
      timerScheduler.removeForWorkItem(crewId, item.id);
      return;
    }
    const existingForItem = new Map<string, SavedTimerEntry>(
      timerScheduler
        .list(crewId)
        .filter((t) => t.workItemId === item.id)
        .map((t) => [t.triggerId, t]),
    );
    const desiredIds = new Set<string>();
    const waits = item.waitTriggers ?? [];
    for (let idx = 0; idx < waits.length; idx += 1) {
      const trig = waits[idx];
      if (!trig || !isScheduleTrigger(trig)) {
        continue;
      }
      const triggerId = workItemTriggerId(item.id, trig, idx);
      desiredIds.add(triggerId);
      const prev = existingForItem.get(triggerId);
      if (preserveExisting && prev && sameScheduleTrigger(prev.trigger, trig)) {
        continue;
      }
      const dueAt = computeNextTriggerFireMs(trig, fromMs);
      if (dueAt !== null) {
        timerScheduler.upsert({
          crewId,
          workItemId: item.id,
          triggerId,
          trigger: trig,
          dueAt,
          runCount: 0,
          label: trig.label ?? item.title,
        });
      }
    }
    for (const prev of existingForItem.values()) {
      const isSystem =
        prev.triggerId.startsWith("backoff:") ||
        prev.triggerId.startsWith("continue:") ||
        prev.triggerId.startsWith("debounce:");
      if (!isSystem && !desiredIds.has(prev.triggerId)) {
        timerScheduler.remove(crewId, prev.triggerId, item.id);
      }
    }
  }

  function syncCrewTimers(crewId: string): void {
    const state = options.getState();
    const crew = state.crews.find((c) => c.id === crewId);
    if (!crew) {
      timerScheduler.removeForCrew(crewId);
      return;
    }
    const now = options.nowMs();
    const existingTimers = timerScheduler.list(crewId);
    const existingByKey = new Map<string, SavedTimerEntry>(
      existingTimers.map((t) => [`${t.workItemId ?? ""}::${t.triggerId}`, t]),
    );
    const desiredRoutineKeys = new Set<string>();

    const syncRecurring = (
      triggerId: string,
      trig: ScheduleTrigger,
      baseFrom: number,
      extra: { readonly programId?: string; readonly label?: string },
    ): void => {
      const key = `::${triggerId}`;
      desiredRoutineKeys.add(key);
      const prev = existingByKey.get(key);
      if (prev && sameScheduleTrigger(prev.trigger, trig)) {
        return;
      }
      const dueAt = computeNextTriggerFireMs(trig, baseFrom);
      if (dueAt !== null) {
        timerScheduler.upsert({
          crewId,
          ...(extra.programId ? { programId: extra.programId } : {}),
          triggerId,
          trigger: trig,
          dueAt,
          runCount: 0,
          ...(extra.label ? { label: extra.label } : {}),
        });
      }
    };

    for (let idx = 0; idx < (crew.fleet?.triggers ?? []).length; idx += 1) {
      const trig = crew.fleet?.triggers[idx];
      if (trig && isScheduleTrigger(trig) && isRecurringScheduleTrigger(trig)) {
        syncRecurring(`routine:${trig.id ?? idx}`, trig, now, {
          ...(trig.label ? { label: trig.label } : {}),
        });
      }
    }

    for (const prog of crew.fleet?.scripts ?? []) {
      const triggers = prog.triggers ?? [];
      for (let idx = 0; idx < triggers.length; idx += 1) {
        const trig = triggers[idx];
        if (trig && isScheduleTrigger(trig) && isRecurringScheduleTrigger(trig)) {
          syncRecurring(
            `program:${prog.id}:${trig.id ?? idx}`,
            trig,
            prog.health?.lastRunAtMs ?? now,
            {
              programId: prog.id,
              label: prog.description ?? prog.path,
            },
          );
        }
      }
    }

    for (const prev of existingTimers) {
      if (
        !prev.workItemId &&
        (prev.triggerId.startsWith("routine:") || prev.triggerId.startsWith("program:")) &&
        !desiredRoutineKeys.has(`::${prev.triggerId}`)
      ) {
        timerScheduler.remove(crewId, prev.triggerId);
      }
    }

    const crewDir = join(options.dataDir, "crews", crewSlug(crewId));
    const backlog = readBacklog(crewDir);
    const activeWorkIds = new Set<string>();
    for (const item of backlog) {
      if (!CLOSED_WORK_ITEM_STATUSES.has(item.status)) {
        activeWorkIds.add(item.id);
      }
      syncWorkItemTimers(crewId, item, now, true);
    }
    for (const prev of existingTimers) {
      if (prev.workItemId && !activeWorkIds.has(prev.workItemId)) {
        timerScheduler.removeForWorkItem(crewId, prev.workItemId);
      }
    }
    timerScheduler.arm();
  }

  function seedInitialWake(crewId: string): void {
    const crew = options.getState().crews.find((c) => c.id === crewId);
    if (!crew || crewStatus(crew) === "paused") {
      return;
    }
    syncCrewTimers(crewId);
    const now = options.nowMs();
    timerScheduler.upsert({
      crewId,
      triggerId: "initial_wake",
      trigger: { kind: "schedule", after: 10, label: "Initial run" },
      dueAt: now,
      runCount: 0,
      label: "Initial crew start",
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
        syncCrewTimers(crewId);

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

  async function executeProgramsAndRecord(input: {
    readonly crew: Crew;
    readonly programs: readonly FleetProgram[];
    readonly trigger?: InboundCrewTrigger;
  }): Promise<{
    readonly updatedCrew: Crew;
    readonly escalationTrigger?: InboundCrewTrigger;
    readonly zeroCostSession?: SessionRecord;
  }> {
    if (!options.sandboxManager || input.programs.length === 0) {
      return { updatedCrew: input.crew };
    }
    const now = options.nowMs();
    const todayKey = new Date(now).toISOString().slice(0, 10);
    const crewId = input.crew.id;
    const crewDir = join(options.dataDir, "crews", crewSlug(crewId));
    const actionableItems = selectActionableWorkItems(readBacklog(crewDir), 8);
    const programEvents: TraceEvent[] = [];
    let progSeq = 0;
    const escalations: {
      readonly path: string;
      readonly summary: string;
      readonly workItemId?: string;
    }[] = [];
    let activeCrew = input.crew;
    let updatedScripts = activeCrew.fleet?.scripts ?? [];

    for (const prog of input.programs) {
      progSeq += 1;
      const outcome = await executeFleetProgram({
        crew: activeCrew,
        crewDir,
        program: prog,
        sandboxManager: options.sandboxManager,
        nowMs: options.nowMs,
        seq: progSeq,
        ...(input.trigger ? { trigger: input.trigger } : {}),
        activeWorkItems: actionableItems,
      });
      programEvents.push(outcome.traceEvent);
      updatedScripts = mergeProgramIntoCrewScripts(updatedScripts, outcome.updatedProgram);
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
          ...(outcome.escalatedWorkItemId ? { workItemId: outcome.escalatedWorkItemId } : {}),
        },
      });
      if (outcome.escalateToAgent) {
        escalations.push({
          path: outcome.path,
          summary: outcome.summary,
          ...(outcome.escalatedWorkItemId ? { workItemId: outcome.escalatedWorkItemId } : {}),
        });
      }
    }

    if (activeCrew.fleet) {
      const cur = options.getState();
      const updatedCrews = cur.crews.map((c) =>
        c.id === crewId && c.fleet ? { ...c, fleet: { ...c.fleet, scripts: updatedScripts } } : c,
      );
      options.setState({ ...cur, crews: updatedCrews });
      activeCrew = updatedCrews.find((c) => c.id === crewId) ?? {
        ...activeCrew,
        fleet: { ...activeCrew.fleet, scripts: updatedScripts },
      };
    }

    if (escalations.length > 0) {
      const firstEsc = escalations[0];
      if (firstEsc?.workItemId) {
        await options.bus.publish({
          topic: "crew.program.escalated",
          sourcePrincipal: crewId,
          targetScope: crewId,
          payload: { workItemId: firstEsc.workItemId, summary: firstEsc.summary },
        });
      }
      const escalationTrigger: InboundCrewTrigger = {
        trigger: {
          kind: "event",
          source: "agent",
          topic: "program.needs_judgment",
          ...(firstEsc?.workItemId ? { entityKey: firstEsc.workItemId } : {}),
        },
        actor: firstEsc?.path ?? "fleet-program",
        topic: "program.needs_judgment",
        payload: {
          escalations,
          ...(input.trigger ? { originalTrigger: input.trigger } : {}),
        },
        feedbackText: escalations
          .map(
            (e) =>
              `Autonomous program ${e.path} requested judgment${e.workItemId ? ` (WorkItem ${e.workItemId})` : ""}: ${e.summary}`,
          )
          .join("\n"),
        ...(firstEsc?.workItemId
          ? { entityKey: firstEsc.workItemId, workItemId: firstEsc.workItemId }
          : {}),
      };
      return { updatedCrew: activeCrew, escalationTrigger };
    }

    totalTicks += 1;
    const progSessionId = `prog_${crewSlug(crewId)}_${now}_${totalTicks}`;
    const finishedAt = options.nowMs();
    const summary = `Executed ${input.programs.length} autonomous program${input.programs.length === 1 ? "" : "s"} ($0 LLM): ${input.programs.map((p) => p.path).join(", ")}`;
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
            c.fleet ? { ...c, fleet: { ...c.fleet, scripts: updatedScripts } } : c,
            allSessions,
            0,
            summary,
            c.goal?.nextStep,
            todayKey,
          )
        : c,
    );
    options.setState({ ...latestState, crews: nextCrews });
    return {
      updatedCrew: nextCrews.find((c) => c.id === crewId) ?? activeCrew,
      zeroCostSession: progSession,
    };
  }

  async function tickCrew(
    crewId: string,
    rawTrigger?: InboundCrewTrigger,
    opts?: CrewDispatchOptions,
  ): Promise<SessionRecord | null> {
    const trigger = rawTrigger ?? (opts?.force ? OPERATOR_RUN_NOW_TRIGGER : undefined);
    const dispatchRunId = `dispatch_${crewSlug(crewId)}_${options.nowMs()}_${totalTicks + 1}`;
    timerScheduler.remove(crewId, "initial_wake");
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

          const orgModelConfig = options.getOrgModel();
          if (orgModelConfig.monthlyCapUsd > 0 && ledgerMonthUsd >= orgModelConfig.monthlyCapUsd) {
            const orgCapNote = `Paused - org reached $${orgModelConfig.monthlyCapUsd.toFixed(0)}/mo spend cap`;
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
            const capNote = `Paused for today - reached $${dailyCap.toFixed(0)}/day spend cap (resets tomorrow)`;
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
          const waitingItems = backlogItems.filter(
            (item) => item.status === "waiting" || item.status === "blocked",
          );
          const unseenNudge = hasUnseenNudge(activeCrew);

          if (
            !opts?.force &&
            !trigger &&
            waitingItems.length > 0 &&
            actionableItems.length === 0 &&
            !unseenNudge
          ) {
            await options.bus.publish({
              topic: "crew.dispatch.skipped_waiting",
              sourcePrincipal: crewId,
              targetScope: crewId,
              payload: {
                waitingWorkItemIds: waitingItems.map((item) => item.id),
              },
            });
            return null;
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
              const progOut = await executeProgramsAndRecord({
                crew: activeCrew,
                programs: duePrograms,
                ...(trigger ? { trigger } : {}),
              });
              activeCrew = progOut.updatedCrew;
              if (progOut.escalationTrigger) {
                effectiveTrigger = progOut.escalationTrigger;
              } else if (
                progOut.zeroCostSession &&
                !trigger &&
                actionableItems.length === 0 &&
                !unseenNudge
              ) {
                return progOut.zeroCostSession;
              }
            }
          }

          // --- Hybrid Dispatcher Phase B: Durable GoalReconciler idle-skip gate ($0 LLM when idle) ---
          if (!effectiveTrigger && !opts?.force) {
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
              await options.bus.publish({
                topic: "crew.dispatch.skipped_idle",
                sourcePrincipal: crewId,
                targetScope: crewId,
                payload: { reason: "goal_on_target_no_actionable_work" },
              });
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
              ...(effectiveTrigger?.workItemId ? { workItemId: effectiveTrigger.workItemId } : {}),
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
                        kind: effectiveTrigger.trigger.kind,
                      },
                      ...(effectiveTrigger.workItemId
                        ? { focusWorkItemId: effectiveTrigger.workItemId }
                        : {}),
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
            const backoffSec = Math.round(backoffMs / 1000);
            options.setState({
              ...cur,
              workingNow: cur.workingNow.filter((w) => w.id !== workId),
              crews: cur.crews.map((c) =>
                c.id === crewId && c.goal
                  ? {
                      ...c,
                      goal: {
                        ...c.goal,
                        nextStep: `Waiting to retry after error (${Math.round(backoffMs / 60_000)}m backoff)`,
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
            if (crewStatus(activeCrew) !== "paused") {
              const backoffTriggerId = effectiveTrigger?.workItemId
                ? `backoff:${effectiveTrigger.workItemId}`
                : "backoff:crew";
              timerScheduler.upsert({
                crewId,
                ...(effectiveTrigger?.workItemId
                  ? { workItemId: effectiveTrigger.workItemId }
                  : {}),
                triggerId: backoffTriggerId,
                trigger: {
                  kind: "schedule",
                  after: backoffSec,
                  label: "Retry after transient error",
                },
                dueAt: options.nowMs() + backoffMs,
                runCount: 0,
                label: "Retry after transient error",
              });
            }
            return null;
          }
          liveSessions.delete(crewId);
          activeRunSnapshots.delete(crewId);
          consecutiveModelFailures.delete(crewId);
          timerScheduler.remove(crewId, "backoff:crew");
          if (effectiveTrigger?.workItemId) {
            timerScheduler.remove(
              crewId,
              `backoff:${effectiveTrigger.workItemId}`,
              effectiveTrigger.workItemId,
            );
          }

          appendSession(crewId, runOut.session);
          totalSessionsRecorded += 1;
          const finishedAt = options.nowMs();
          options.store.recordSpend(crewId, runOut.costUsd, finishedAt, "crew_run");
          writeSeenNudges(crewId, [...seenNudgesInRun]);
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
          let latestCrew = nextCrews.find((c) => c.id === crewId) ?? activeCrew;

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

          if (!isDryRun) {
            const apiKeyForCompact =
              modelConfig.mode === "api_key"
                ? options.secretVault.getNamed(`llm:${modelConfig.provider}`)
                : undefined;
            await maybeCompactCrewContext({
              crew: latestCrew,
              crewDir,
              learnedRules,
              orgModel: modelConfig,
              ...(apiKeyForCompact ? { apiKey: apiKeyForCompact } : {}),
              fetchImpl,
              allowLiveCli: options.allowLiveCli ?? false,
              nowMs: finishedAt,
            }).catch(() => undefined);
          }

          const hasUnsupportedBlockers = Boolean(
            runOut.toolBlockerVerdicts?.some((verdict) => !verdict.supported),
          );
          const openPostBacklog = readBacklog(crewDir).filter(
            (i) => !CLOSED_WORK_ITEM_STATUSES.has(i.status),
          );
          const touchedWaitWorkItemIds = new Set<string>();
          const findTargetWorkItem = (spec?: {
            readonly workItemId?: string;
            readonly entityKey?: string;
          }): WorkItem | undefined => {
            if (spec?.workItemId) {
              return openPostBacklog.find((i) => i.id === spec.workItemId);
            }
            if (spec?.entityKey) {
              const norm = spec.entityKey.trim().toLowerCase();
              return openPostBacklog.find((i) => i.entityKey?.trim().toLowerCase() === norm);
            }
            if (effectiveTrigger?.workItemId) {
              const hit = openPostBacklog.find((i) => i.id === effectiveTrigger.workItemId);
              if (hit) {
                return hit;
              }
            }
            if (effectiveTrigger?.entityKey) {
              const norm = effectiveTrigger.entityKey.trim().toLowerCase();
              const hit = openPostBacklog.find((i) => i.entityKey?.trim().toLowerCase() === norm);
              if (hit) {
                return hit;
              }
            }
            if (routeDecision?.focusWorkItem) {
              const hit = openPostBacklog.find((i) => i.id === routeDecision.focusWorkItem?.id);
              if (hit) {
                return hit;
              }
            }
            return openPostBacklog.find((i) => i.status === "blocked" || i.status === "waiting");
          };

          const persistWorkItemWait = async (input: {
            readonly target?: WorkItem;
            readonly fallbackId?: string;
            readonly title?: string;
            readonly status: "waiting" | "blocked";
            readonly entityKey?: string;
            readonly waitingOn?: string;
            readonly blocker?: string;
            readonly triggers: readonly FleetProgramTrigger[];
            readonly waitingInboxItemIds?: readonly string[];
          }): Promise<void> => {
            const upserted = upsertBacklogItem(
              crewDir,
              {
                ...(input.target
                  ? { id: input.target.id }
                  : input.fallbackId
                    ? { id: input.fallbackId }
                    : {}),
                title: input.target?.title ?? input.title ?? runOut.action,
                status: input.status,
                ...(input.waitingOn ? { waitingOn: input.waitingOn } : {}),
                ...(input.blocker ? { blocker: input.blocker } : {}),
                ...(input.entityKey
                  ? { entityKey: input.entityKey }
                  : input.target?.entityKey
                    ? { entityKey: input.target.entityKey }
                    : effectiveTrigger?.entityKey
                      ? { entityKey: effectiveTrigger.entityKey }
                      : {}),
                ...(routeDecision?.primaryAgent.id && !input.target?.ownerRole
                  ? { ownerRole: routeDecision.primaryAgent.id }
                  : {}),
                waitTriggers: input.triggers,
              },
              finishedAt,
            );
            if (!upserted.ok) {
              return;
            }
            touchedWaitWorkItemIds.add(upserted.item.id);
            syncWorkItemTimers(crewId, upserted.item, finishedAt);
            await options.bus.publish({
              topic: "work_item.waiting",
              sourcePrincipal: crewId,
              targetScope: crewId,
              payload: {
                workItemId: upserted.item.id,
                status: upserted.item.status,
                ...(input.waitingInboxItemIds
                  ? { waitingInboxItemIds: input.waitingInboxItemIds }
                  : {}),
                waitTriggers: upserted.item.waitTriggers ?? [],
              },
            });
          };

          if (!hasUnsupportedBlockers && runOut.waits && runOut.waits.length > 0) {
            for (const waitSpec of runOut.waits) {
              const target = findTargetWorkItem(waitSpec);
              await persistWorkItemWait({
                ...(target ? { target } : {}),
                ...(waitSpec.workItemId ? { fallbackId: waitSpec.workItemId } : {}),
                ...(waitSpec.title ? { title: waitSpec.title } : {}),
                status:
                  target?.status === "blocked" || runOut.status === "blocked"
                    ? "blocked"
                    : "waiting",
                ...(waitSpec.entityKey ? { entityKey: waitSpec.entityKey } : {}),
                triggers: waitSpec.triggers,
              });
            }
          }

          if (!hasUnsupportedBlockers && runOut.status === "needs_human_input") {
            const waitingInboxIds = [
              ...new Set([
                ...inboxMerge.touchedOpenItemIds,
                ...mergedInbox
                  .filter(
                    (item) =>
                      item.crewId === crewId &&
                      item.status === "open" &&
                      item.category === "known_unknown",
                  )
                  .map((item) => item.id),
              ]),
            ];
            if (waitingInboxIds.length > 0) {
              const target = findTargetWorkItem();
              await persistWorkItemWait({
                ...(target ? { target } : {}),
                fallbackId: `wi_inbox_${crewSlug(crewId)}`,
                status: "waiting",
                waitingOn: "Human reply in Inbox",
                triggers: waitingInboxIds.map((itemId) => ({
                  kind: "event",
                  id: `inbox_${itemId}`,
                  source: "inbox",
                  topic: "item.resolved",
                  entityKey: itemId,
                  label: "you reply in Inbox",
                })),
                waitingInboxItemIds: waitingInboxIds,
              });
            }
          } else if (
            !hasUnsupportedBlockers &&
            (runOut.status === "blocked" || runOut.status === "waiting") &&
            touchedWaitWorkItemIds.size === 0
          ) {
            const target = findTargetWorkItem();
            const existingTriggers = target?.waitTriggers ?? [];
            await persistWorkItemWait({
              ...(target ? { target } : {}),
              fallbackId: `wi_wait_${crewSlug(crewId)}`,
              status: runOut.status,
              ...(runOut.status === "blocked" ? { blocker: runOut.summary.slice(0, 300) } : {}),
              ...(runOut.status === "waiting" ? { waitingOn: runOut.summary.slice(0, 300) } : {}),
              triggers:
                existingTriggers.length > 0
                  ? existingTriggers
                  : [{ kind: "schedule", after: 300, label: "Retry check" }],
            });
          } else if (runOut.status === "progressed") {
            const focusId = effectiveTrigger?.workItemId ?? routeDecision?.focusWorkItem?.id;
            if (focusId && !touchedWaitWorkItemIds.has(focusId)) {
              const refreshed = readBacklog(crewDir).find((i) => i.id === focusId);
              if (refreshed && refreshed.status !== "waiting" && refreshed.status !== "blocked") {
                timerScheduler.removeForWorkItem(crewId, focusId);
              }
            }
          }

          syncCrewTimers(crewId);

          const latestStatus = crewStatus(latestCrew);
          let scheduledContinuation = false;
          if (latestStatus !== "paused") {
            if (runOut.hitCheckpointLimit && freshInboxItems.length === 0) {
              const focusId = effectiveTrigger?.workItemId ?? routeDecision?.focusWorkItem?.id;
              timerScheduler.upsert({
                crewId,
                ...(focusId ? { workItemId: focusId } : {}),
                triggerId: `continue:${focusId ?? "crew"}`,
                trigger: { kind: "schedule", after: 10, label: "Resume after checkpoint" },
                dueAt: finishedAt + 5_000,
                runCount: 0,
                label: "Resume after checkpoint",
              });
              scheduledContinuation = true;
            } else if (
              freshInboxItems.length === 0 &&
              (touchedWaitWorkItemIds.size > 0 || runOut.status === "progressed")
            ) {
              const workedId = effectiveTrigger?.workItemId ?? routeDecision?.focusWorkItem?.id;
              const remainingActionable = selectActionableWorkItems(readBacklog(crewDir), 8).filter(
                (item) =>
                  !touchedWaitWorkItemIds.has(item.id) &&
                  (touchedWaitWorkItemIds.size > 0 || item.id !== workedId),
              );
              const nextTask = remainingActionable[0];
              if (nextTask) {
                timerScheduler.upsert({
                  crewId,
                  workItemId: nextTask.id,
                  triggerId: `continue:${nextTask.id}`,
                  trigger: { kind: "schedule", after: 10, label: `Continue ${nextTask.title}` },
                  dueAt: finishedAt + 250,
                  runCount: 0,
                  label: nextTask.title,
                });
                scheduledContinuation = true;
              }
            }
          }

          if (latestStatus === "paused" || !scheduledContinuation) {
            await options.sandboxManager?.pauseIdle(crewId);
          }

          const lastMetaSessionCount = readLastMetaSessionCount(crewId, allSessions.length);
          if (
            allSessions.length - lastMetaSessionCount >= metaEvery &&
            !activeMetaLoops.has(crewId)
          ) {
            void launchMetaLoop(crewId).catch(() => undefined);
          }

          return runOut.session;
        } finally {
          activeRunningCrews.delete(crewId);
          const queue = pendingWakeQueue.get(crewId);
          const nextWake = queue?.shift();
          if (queue && queue.length === 0) {
            pendingWakeQueue.delete(crewId);
          }
          if (nextWake) {
            const latestAfter = options.getState().crews.find((c) => c.id === crewId);
            if (latestAfter && crewStatus(latestAfter) !== "paused") {
              void tickCrew(crewId, nextWake.trigger, { force: nextWake.force }).catch(
                () => undefined,
              );
            }
          }
        }
      },
    );
  }

  function dispatchCrewRun(
    crewId: string,
    trigger: InboundCrewTrigger | undefined,
    force: boolean,
    awaitRun: boolean,
  ): Promise<SessionRecord | null> {
    if (activeRunningCrews.has(crewId)) {
      const queue = pendingWakeQueue.get(crewId) ?? [];
      const key = `${trigger?.workItemId ?? ""}::${trigger?.topic ?? ""}`;
      const existingIdx = queue.findIndex(
        (q) => `${q.trigger?.workItemId ?? ""}::${q.trigger?.topic ?? ""}` === key,
      );
      if (existingIdx >= 0) {
        const prev = queue[existingIdx];
        queue[existingIdx] = {
          ...(trigger ? { trigger } : prev?.trigger ? { trigger: prev.trigger } : {}),
          force: force || Boolean(prev?.force),
        };
      } else if (queue.length < 16) {
        queue.push({ ...(trigger ? { trigger } : {}), force });
      }
      pendingWakeQueue.set(crewId, queue);
      return Promise.resolve(null);
    }
    const p = tickCrew(crewId, trigger, { force });
    if (awaitRun) {
      return p;
    }
    void p.catch(() => undefined);
    return Promise.resolve(null);
  }

  async function resumeWaitingWorkItem(
    crewId: string,
    crewDir: string,
    item: WorkItem,
    source: TriggerSource,
    topic: string,
    entityKey: string | undefined,
    now: number,
  ): Promise<void> {
    timerScheduler.removeForWorkItem(crewId, item.id);
    upsertBacklogItem(
      crewDir,
      {
        id: item.id,
        title: item.title,
        status: item.status === "waiting" || item.status === "blocked" ? "ready" : item.status,
        waitTriggers: [],
      },
      now,
    );
    await options.bus.publish({
      topic: "work_item.resumed",
      sourcePrincipal: crewId,
      targetScope: crewId,
      payload: {
        workItemId: item.id,
        source,
        topic,
        ...(entityKey ? { entityKey } : {}),
      },
    });
  }

  function scheduleDebouncedEvent(
    crewId: string,
    triggerId: string,
    debounceSec: number,
    inbound: InboundCrewTrigger,
    label: string,
    now: number,
    workItemId?: string,
  ): void {
    timerScheduler.upsert({
      crewId,
      ...(workItemId ? { workItemId } : {}),
      triggerId,
      trigger: { kind: "schedule", after: debounceSec, label: "Debounced event" },
      dueAt: now + debounceSec * 1000,
      runCount: 0,
      label,
      payload: { inbound },
    });
  }

  function consumeWorkItemScheduleTrigger(
    crewDir: string,
    item: WorkItem,
    triggerId: string,
    now: number,
  ): void {
    const remainingWaits = (item.waitTriggers ?? []).filter((t, idx) => {
      if (!isScheduleTrigger(t)) {
        return true;
      }
      return workItemTriggerId(item.id, t, idx) !== triggerId;
    });
    upsertBacklogItem(
      crewDir,
      {
        id: item.id,
        title: item.title,
        status:
          remainingWaits.length === 0 && (item.status === "waiting" || item.status === "blocked")
            ? "ready"
            : item.status,
        waitTriggers: remainingWaits,
      },
      now,
    );
  }

  async function dispatchEvent(
    input: InboundEventDispatchInput,
  ): Promise<InboundEventDispatchResult> {
    const state = options.getState();
    const candidateCrews = state.crews.filter(
      (c) => crewStatus(c) !== "paused" && (!input.crewId || c.id === input.crewId),
    );
    const wokenCrews: string[] = [];
    const wokenWorkItems: string[] = [];
    const executedPrograms: string[] = [];
    const pendingPromises: Promise<unknown>[] = [];
    const now = options.nowMs();
    const awaitRun = input.awaitRun ?? !options.allowLiveCli;
    const matchInput = {
      source: input.source,
      topic: input.topic,
      ...(input.entityKey ? { entityKey: input.entityKey } : {}),
      payload: input.payload,
    };

    for (const crew of candidateCrews) {
      const crewDir = join(options.dataDir, "crews", crewSlug(crew.id));
      const backlog = readBacklog(crewDir);
      let crewWoken = false;

      for (const item of backlog) {
        if (CLOSED_WORK_ITEM_STATUSES.has(item.status)) {
          continue;
        }
        const matchedTrig = (item.waitTriggers ?? []).find(
          (t) => t.kind === "event" && matchEventTrigger(t, matchInput),
        );
        if (!matchedTrig || matchedTrig.kind !== "event") {
          continue;
        }

        const inbound: InboundCrewTrigger = {
          trigger: matchedTrig,
          actor: input.actor,
          topic: input.topic,
          payload: input.payload,
          ...(item.entityKey
            ? { entityKey: item.entityKey }
            : input.entityKey
              ? { entityKey: input.entityKey }
              : {}),
          workItemId: item.id,
          ...(input.feedbackText ? { feedbackText: input.feedbackText } : {}),
        };

        crewWoken = true;
        wokenWorkItems.push(item.id);
        if (!wokenCrews.includes(crew.id)) {
          wokenCrews.push(crew.id);
        }

        if (matchedTrig.debounceSec && matchedTrig.debounceSec > 0) {
          scheduleDebouncedEvent(
            crew.id,
            `debounce:wi:${item.id}:${matchedTrig.id ?? matchedTrig.topic}`,
            matchedTrig.debounceSec,
            inbound,
            item.title,
            now,
            item.id,
          );
          continue;
        }

        await resumeWaitingWorkItem(
          crew.id,
          crewDir,
          item,
          input.source,
          input.topic,
          input.entityKey,
          now,
        );
        pendingPromises.push(dispatchCrewRun(crew.id, inbound, false, awaitRun));
      }

      if (!crewWoken && options.sandboxManager && crewStatus(crew) !== "dry_run") {
        const matchedPrograms = (crew.fleet?.scripts ?? []).filter((prog) =>
          (prog.triggers ?? []).some((t) => t.kind === "event" && matchEventTrigger(t, matchInput)),
        );
        if (matchedPrograms.length > 0) {
          const progTrigger: InboundCrewTrigger = {
            trigger: {
              kind: "event",
              source: input.source,
              topic: input.topic,
              ...(input.entityKey ? { entityKey: input.entityKey } : {}),
            },
            actor: input.actor,
            topic: input.topic,
            payload: input.payload,
            ...(input.entityKey ? { entityKey: input.entityKey } : {}),
            ...(input.feedbackText ? { feedbackText: input.feedbackText } : {}),
          };
          for (const p of matchedPrograms) {
            executedPrograms.push(p.id);
          }
          const progWork = mailbox
            .enqueue(crew.id, () =>
              executeProgramsAndRecord({
                crew: options.getState().crews.find((c) => c.id === crew.id) ?? crew,
                programs: matchedPrograms,
                trigger: progTrigger,
              }),
            )
            .then(async (res) => {
              if (res.escalationTrigger) {
                await dispatchCrewRun(crew.id, res.escalationTrigger, false, awaitRun);
              }
            });
          if (awaitRun) {
            pendingPromises.push(progWork);
          } else {
            void progWork.catch(() => undefined);
          }
          wokenCrews.push(crew.id);
          crewWoken = true;
        }
      }

      if (!crewWoken) {
        const matchedCrewTrig = (crew.fleet?.triggers ?? []).find(
          (t) => t.kind === "event" && matchEventTrigger(t, matchInput),
        );
        const explicitTarget =
          Boolean(input.crewId && input.crewId === crew.id) &&
          (input.source === "operator" ||
            input.source === "nudge" ||
            input.source === "inbox" ||
            input.source === "webhook");

        if (matchedCrewTrig && matchedCrewTrig.kind === "event") {
          const inbound: InboundCrewTrigger = {
            trigger: matchedCrewTrig,
            actor: input.actor,
            topic: input.topic,
            payload: input.payload,
            ...(input.entityKey ? { entityKey: input.entityKey } : {}),
            ...(input.feedbackText ? { feedbackText: input.feedbackText } : {}),
          };
          wokenCrews.push(crew.id);
          if (matchedCrewTrig.debounceSec && matchedCrewTrig.debounceSec > 0) {
            scheduleDebouncedEvent(
              crew.id,
              `debounce:crew:${matchedCrewTrig.id ?? matchedCrewTrig.topic}:${input.entityKey ?? "all"}`,
              matchedCrewTrig.debounceSec,
              inbound,
              matchedCrewTrig.label ?? input.topic,
              now,
            );
          } else {
            pendingPromises.push(dispatchCrewRun(crew.id, inbound, false, awaitRun));
          }
        } else if (explicitTarget && input.crewId === crew.id) {
          const inbound: InboundCrewTrigger = {
            trigger: {
              kind: "event",
              source: input.source,
              topic: input.topic,
              ...(input.entityKey ? { entityKey: input.entityKey } : {}),
            },
            actor: input.actor,
            topic: input.topic,
            payload: input.payload,
            ...(input.entityKey ? { entityKey: input.entityKey } : {}),
            ...(input.feedbackText ? { feedbackText: input.feedbackText } : {}),
          };
          wokenCrews.push(crew.id);
          pendingPromises.push(
            dispatchCrewRun(crew.id, inbound, input.source === "operator", awaitRun),
          );
        }
      }
    }

    if (pendingPromises.length > 0) {
      await Promise.all(pendingPromises);
    }

    return { wokenCrews, wokenWorkItems, executedPrograms };
  }

  async function handleScheduleDueBusEvent(payload: Record<string, unknown>): Promise<void> {
    if (!running || (options.isOrgInitialized && !options.isOrgInitialized())) {
      return;
    }
    const parsed = parseScheduleDuePayload(payload);
    if (!parsed?.trigger) {
      return;
    }
    const { crewId, triggerId, workItemId, programId, trigger, dueAt, label } = parsed;
    const crew = options.getState().crews.find((c) => c.id === crewId);
    if (!crew || crewStatus(crew) === "paused") {
      return;
    }

    if (triggerId.startsWith("debounce:")) {
      const inbound = parsed.payload?.inbound as InboundCrewTrigger | undefined;
      if (!inbound) {
        return;
      }
      if (workItemId) {
        const crewDir = join(options.dataDir, "crews", crewSlug(crewId));
        const item = readBacklog(crewDir).find((i) => i.id === workItemId);
        if (!item || CLOSED_WORK_ITEM_STATUSES.has(item.status)) {
          return;
        }
        await resumeWaitingWorkItem(
          crewId,
          crewDir,
          item,
          inbound.trigger.kind === "event" ? inbound.trigger.source : "webhook",
          inbound.topic,
          inbound.entityKey,
          options.nowMs(),
        );
      }
      await dispatchCrewRun(crewId, inbound, false, !options.allowLiveCli);
      return;
    }

    if (programId) {
      const prog = crew.fleet?.scripts.find((s) => s.id === programId);
      if (!prog || !options.sandboxManager || crewStatus(crew) === "dry_run") {
        return;
      }
      const progTrigger: InboundCrewTrigger = {
        trigger,
        actor: "runtime/timer",
        topic: "schedule.due",
        payload: { triggerId, programId, dueAt, ...(label ? { label } : {}) },
      };
      const out = await mailbox.enqueue(crewId, () =>
        executeProgramsAndRecord({
          crew: options.getState().crews.find((c) => c.id === crewId) ?? crew,
          programs: [prog],
          trigger: progTrigger,
        }),
      );
      if (out.escalationTrigger) {
        await dispatchCrewRun(crewId, out.escalationTrigger, false, !options.allowLiveCli);
      }
      return;
    }

    if (workItemId) {
      const crewDir = join(options.dataDir, "crews", crewSlug(crewId));
      const item = readBacklog(crewDir).find((i) => i.id === workItemId);
      if (!item || CLOSED_WORK_ITEM_STATUSES.has(item.status)) {
        return;
      }
      const isSystemResume = triggerId.startsWith("backoff:") || triggerId.startsWith("continue:");
      if (!isSystemResume && (!isRecurringScheduleTrigger(trigger) || parsed.exhausted)) {
        consumeWorkItemScheduleTrigger(crewDir, item, triggerId, options.nowMs());
      }
      const inbound: InboundCrewTrigger = {
        trigger,
        actor: "runtime/timer",
        topic: "schedule.due",
        payload: { triggerId, workItemId, dueAt, ...(label ? { label } : {}) },
        workItemId,
        ...(item.entityKey ? { entityKey: item.entityKey } : {}),
      };
      await dispatchCrewRun(crewId, inbound, isSystemResume, !options.allowLiveCli);
      return;
    }

    const inbound: InboundCrewTrigger = {
      trigger,
      actor: "runtime/timer",
      topic: triggerId === "initial_wake" ? "crew.created" : "schedule.due",
      payload: { triggerId, dueAt, ...(label ? { label } : {}) },
    };
    await dispatchCrewRun(
      crewId,
      inbound,
      triggerId === "initial_wake" ||
        triggerId.startsWith("backoff:") ||
        triggerId.startsWith("continue:"),
      !options.allowLiveCli,
    );
  }

  return {
    start() {
      if (running) {
        return;
      }
      running = true;
      for (const crew of options.getState().crews) {
        if (crewStatus(crew) !== "paused") {
          syncCrewTimers(crew.id);
        }
      }
      unsubScheduleDue = options.bus.subscribe("schedule.due", (evt) => {
        void handleScheduleDueBusEvent(evt.payload).catch(() => undefined);
      });
      timerScheduler.start();
    },

    stop() {
      running = false;
      timerScheduler.stop();
      if (unsubScheduleDue) {
        unsubScheduleDue();
        unsubScheduleDue = null;
      }
    },

    wake(crewId?: string, opts?: CrewDispatchOptions) {
      const force = Boolean(opts?.force);
      const state = options.getState();
      const wakeOne = (id: string): void => {
        const crew = state.crews.find((c) => c.id === id);
        if (!crew || crewStatus(crew) === "paused") {
          return;
        }
        if (!running && !force) {
          return;
        }
        if (options.isOrgInitialized && !options.isOrgInitialized()) {
          return;
        }
        if (force) {
          void dispatchCrewRun(id, OPERATOR_RUN_NOW_TRIGGER, true, false);
          return;
        }
        const crewDir = join(options.dataDir, "crews", crewSlug(id));
        const backlog = readBacklog(crewDir);
        const hasActionable = selectActionableWorkItems(backlog, 1).length > 0;
        const unseen = hasUnseenNudge(crew);
        if (!hasActionable && !unseen) {
          return;
        }
        const wakeTrigger: InboundCrewTrigger = unseen
          ? {
              trigger: { kind: "event", source: "nudge", topic: "created", label: "New nudge" },
              actor: "user",
              topic: "nudge.created",
              payload: { nudges: crew.nudges ?? [] },
            }
          : {
              trigger: {
                kind: "event",
                source: "backlog",
                topic: "work_item.actionable",
                label: "Actionable task",
              },
              actor: "backlog",
              topic: "work_item.actionable",
              payload: {},
            };
        void dispatchCrewRun(id, wakeTrigger, false, false);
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
      const timers = timerScheduler.list().filter((t) => !t.exhausted);
      return {
        running,
        scheduledTimers: timers.length,
        nextTimerDueAt: timerScheduler.nextDueAt(),
        activeCrews,
        totalTicks,
        totalSessionsRecorded,
        totalMetaCycles,
      };
    },

    tickCrew,

    dispatchEvent,

    async notifyInboxResolved(
      crewId: string,
      itemId: string,
      actor: string,
      resolutionNote?: string,
    ): Promise<void> {
      if (!running || (options.isOrgInitialized && !options.isOrgInitialized())) {
        return;
      }
      await dispatchEvent({
        source: "inbox",
        topic: "item.resolved",
        actor,
        entityKey: itemId,
        crewId,
        payload: {
          itemId,
          ...(resolutionNote ? { resolutionNote } : {}),
        },
        ...(resolutionNote ? { feedbackText: resolutionNote } : {}),
        awaitRun: false,
      });
    },

    async notifyNudge(crewId: string, text: string, actor = "user"): Promise<boolean> {
      const clean = text.trim();
      if (!clean) {
        return false;
      }
      if (!running || (options.isOrgInitialized && !options.isOrgInitialized())) {
        return false;
      }
      const seen = new Set(readSeenNudges(crewId));
      if (seen.has(clean)) {
        return false;
      }
      await dispatchEvent({
        source: "nudge",
        topic: "created",
        actor,
        crewId,
        payload: { text: clean },
        feedbackText: clean,
        awaitRun: false,
      });
      return true;
    },

    syncCrewTimers,

    seedInitialWake,

    removeCrewTimers(crewId: string) {
      timerScheduler.removeForCrew(crewId);
    },

    listTimers(crewId?: string) {
      return timerScheduler.list(crewId);
    },

    flushDueTimers() {
      return timerScheduler.flushDue();
    },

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
