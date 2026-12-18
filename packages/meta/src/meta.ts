import type {
  CaseRunSummary,
  MockHoldoutReport,
  ReplayCaseOrigin,
  ReplayCaseRole,
  ReplayVerdict,
  SessionRecord,
  TrajectorySummary,
} from "@horizon/core";
import {
  type CounterfactualWorld,
  type PerToolMock,
  type PersonaSpec,
  type WorldScheduler,
  type WorldSnapshot,
  createCounterfactualWorld,
} from "./world.js";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface SimTask {
  readonly id: string;
  readonly role?: ReplayCaseRole; // default "target"
  readonly source: ReplayCaseOrigin;
  readonly sourceSessionId?: string;
  readonly forkEventSeq?: number;
  readonly startMs: number;
  readonly initialState: Record<string, unknown>;
  readonly cassettes?: Record<string, unknown>;
  readonly personas?: readonly PersonaSpec[];
  readonly triggerPayload: Record<string, unknown>;
  readonly gradeOutcome: (finalWorld: WorldSnapshot) => {
    readonly passed: boolean;
    readonly primaryScore: number;
    readonly negativeCounterMetric: number;
    readonly reason?: string;
  };
}

export interface ControlArmTrialResult {
  readonly costUsd: number;
  readonly totalCycles?: number;
  readonly programRunsAtZeroCost?: number;
}

export interface ControlArmEvalOptions {
  readonly proposalId: string;
  readonly configVersion: string;
  readonly tasks: readonly SimTask[];
  readonly runsPerCase?: number;
  readonly toolMock?: PerToolMock;
  readonly worldScheduler?: WorldScheduler;
  readonly recordedSessions?: readonly SessionRecord[];
  readonly holdout?: MockHoldoutReport;
  readonly runControl: (
    world: CounterfactualWorld,
    task: SimTask,
    runIndex: number,
  ) => Promise<ControlArmTrialResult>;
  readonly runCandidate: (
    world: CounterfactualWorld,
    task: SimTask,
    runIndex: number,
  ) => Promise<ControlArmTrialResult>;
}

/**
 * Paired Control-Arm Replay Evaluator (ADR 0004):
 * Runs BOTH the unpatched control config and the candidate patched config N times
 * per task across target & guard cases, producing a canonical `ReplayVerdict`
 * ready for `@horizon/core`'s `evaluatePromotionGate`.
 */
export async function evaluateWithControlArm(
  options: ControlArmEvalOptions,
): Promise<ReplayVerdict> {
  const n = Math.max(1, options.runsPerCase ?? 3);
  const cases: CaseRunSummary[] = [];

  let targetPassSum = 0;
  let targetTotal = 0;
  let guardPassSum = 0;
  let guardTotal = 0;
  let ctrlGuardPassSum = 0;
  let ctrlGuardTotal = 0;

  let candPrimarySum = 0;
  let ctrlPrimarySum = 0;
  let candCostSum = 0;
  let ctrlCostSum = 0;
  let maxCounterMetric = 0;
  let inferredSum = 0;
  let maxSimulatedDays = 0;
  let totalCyclesSum = 0;
  let clockJumpsSum = 0;
  let scheduledEventsFiredSum = 0;
  let programRunsAtZeroCostSum = 0;
  const totalTrials = Math.max(1, options.tasks.length * n);

  for (const task of options.tasks) {
    const role: ReplayCaseRole = task.role ?? "target";
    let candPassed = 0;
    let ctrlPassed = 0;
    let caseCounterMax = 0;
    let caseInferredSum = 0;
    const sampleSessionIds: string[] = [];

    for (let runIndex = 0; runIndex < n; runIndex += 1) {
      const baseFork = {
        forkedFromSessionId: task.sourceSessionId ?? task.id,
        forkEventSeq: task.forkEventSeq ?? 0,
        proposalId: options.proposalId,
        caseId: task.id,
        runIndex,
      };
      const worldOptions = {
        startMs: task.startMs,
        initialState: task.initialState,
        cassettes: task.cassettes,
        personas: task.personas,
        toolMock: options.toolMock,
        worldScheduler: options.worldScheduler,
        recordedSessions: options.recordedSessions,
      };
      const ctrlWorld = createCounterfactualWorld({
        ...worldOptions,
        fork: { ...baseFork, configVersion: "control", arm: "control" },
      });
      const ctrlRes = await options.runControl(ctrlWorld, task, runIndex);
      const ctrlGrade = task.gradeOutcome(ctrlWorld.snapshot());
      if (ctrlGrade.passed) {
        ctrlPassed += 1;
      }
      ctrlPrimarySum += ctrlGrade.primaryScore;
      ctrlCostSum += ctrlRes.costUsd;

      const candWorld = createCounterfactualWorld({
        ...worldOptions,
        fork: { ...baseFork, configVersion: options.configVersion, arm: "candidate" },
      });
      const candRes = await options.runCandidate(candWorld, task, runIndex);
      const candSnap = candWorld.snapshot();
      const candGrade = task.gradeOutcome(candSnap);
      if (candGrade.passed) {
        candPassed += 1;
      }
      candPrimarySum += candGrade.primaryScore;
      candCostSum += candRes.costUsd;
      caseCounterMax = Math.max(caseCounterMax, candGrade.negativeCounterMetric);
      maxCounterMetric = Math.max(maxCounterMetric, candGrade.negativeCounterMetric);
      caseInferredSum += candSnap.inferredFieldRatio;
      inferredSum += candSnap.inferredFieldRatio;
      sampleSessionIds.push(candSnap.session.sessionId);

      const trialSimDays = Math.max(0, candSnap.nowMs - task.startMs) / DAY_MS;
      maxSimulatedDays = Math.max(maxSimulatedDays, trialSimDays);
      totalCyclesSum += candRes.totalCycles ?? 1;
      clockJumpsSum += candSnap.session.events.filter((e) => e.kind === "clock_advance").length;
      scheduledEventsFiredSum += candSnap.session.events.filter(
        (e) => e.kind === "inbound_trigger",
      ).length;
      programRunsAtZeroCostSum += candRes.programRunsAtZeroCost ?? 0;
    }

    if (role === "target") {
      targetPassSum += candPassed;
      targetTotal += n;
    } else {
      guardPassSum += candPassed;
      guardTotal += n;
      ctrlGuardPassSum += ctrlPassed;
      ctrlGuardTotal += n;
    }

    cases.push({
      caseId: task.id,
      role,
      runsTotal: n,
      runsPassed: candPassed,
      controlRunsTotal: n,
      controlRunsPassed: ctrlPassed,
      inferredFieldRatio: caseInferredSum / n,
      counterMetricMax: caseCounterMax,
      sampleSessionIds,
    });
  }

  const trajectorySummary: TrajectorySummary | undefined =
    options.tasks.length > 0
      ? {
          simulatedDays: Number(maxSimulatedDays.toFixed(2)),
          totalCycles: totalCyclesSum,
          clockJumps: clockJumpsSum,
          scheduledEventsFired: scheduledEventsFiredSum,
          programRunsAtZeroCost: programRunsAtZeroCostSum,
        }
      : undefined;

  return {
    proposalId: options.proposalId,
    configVersion: options.configVersion,
    runsPerCase: n,
    cases,
    targetPassRate: targetTotal > 0 ? targetPassSum / targetTotal : 1,
    guardPassRate: guardTotal > 0 ? guardPassSum / guardTotal : 1,
    controlGuardPassRate: ctrlGuardTotal > 0 ? ctrlGuardPassSum / ctrlGuardTotal : 1,
    avgPrimaryScore: candPrimarySum / totalTrials,
    controlAvgPrimaryScore: ctrlPrimarySum / totalTrials,
    avgCostUsd: candCostSum / totalTrials,
    controlAvgCostUsd: ctrlCostSum / totalTrials,
    maxCounterMetric,
    inferredFieldRatio: inferredSum / totalTrials,
    ...(options.holdout ? { holdout: options.holdout } : {}),
    ...(trajectorySummary ? { trajectorySummary } : {}),
  };
}
