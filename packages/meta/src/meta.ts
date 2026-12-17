import {
  type CaseRunSummary,
  type HarnessPatch,
  type LiveOutcomeWindow,
  type MockHoldoutReport,
  type PatchTargetKind,
  type PromotionGateDecision,
  type PromotionGatePolicy,
  type ReplayCaseOrigin,
  type ReplayCaseRole,
  type ReplayForkMetadata,
  type ReplayVerdict,
  type SessionRecord,
  type TrajectorySummary,
  checkRealityWatchdog,
  evaluatePromotionGate,
} from "@horizon/core";
import {
  type CounterfactualWorld,
  type PerToolMock,
  type PersonaSpec,
  type WorldModelAgent,
  type WorldScheduler,
  type WorldSnapshot,
  createCounterfactualWorld,
} from "./world.js";

export type {
  CaseRunSummary,
  HarnessPatch,
  LiveOutcomeWindow,
  MockHoldoutReport,
  PatchTargetKind,
  PromotionGateDecision,
  PromotionGatePolicy,
  ReplayCaseOrigin,
  ReplayCaseRole,
  ReplayVerdict,
  TrajectorySummary,
};
export { checkRealityWatchdog, evaluatePromotionGate };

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

export interface PassKEvalSummary {
  readonly k: number;
  readonly totalTasks: number;
  readonly passKRate: number;
  readonly avgPrimaryScore: number;
  readonly avgCounterMetric: number;
  readonly avgCostUsd: number;
}

function buildWorldForTask(
  task: SimTask,
  worldAgent: WorldModelAgent | undefined,
  fork?: ReplayForkMetadata,
  extra?: {
    readonly toolMock?: PerToolMock;
    readonly worldScheduler?: WorldScheduler;
    readonly recordedSessions?: readonly SessionRecord[];
    readonly sharedReadCache?: Map<
      string,
      { readonly value: unknown; readonly confidence?: number }
    >;
  },
): CounterfactualWorld {
  return createCounterfactualWorld({
    startMs: task.startMs,
    initialState: task.initialState,
    ...(task.cassettes ? { cassettes: task.cassettes } : {}),
    ...(task.personas ? { personas: task.personas } : {}),
    ...(worldAgent ? { worldAgent } : {}),
    ...(extra?.toolMock ? { toolMock: extra.toolMock } : {}),
    ...(extra?.worldScheduler ? { worldScheduler: extra.worldScheduler } : {}),
    ...(extra?.recordedSessions ? { recordedSessions: extra.recordedSessions } : {}),
    ...(extra?.sharedReadCache ? { sharedReadCache: extra.sharedReadCache } : {}),
    ...(fork ? { fork } : {}),
  });
}

/**
 * Runs k independent cloned-world trials per task and grades final world state.
 */
export async function evaluatePassK(
  tasks: readonly SimTask[],
  worldAgent: WorldModelAgent | undefined,
  runTrial: (
    world: CounterfactualWorld,
    task: SimTask,
    trialIndex: number,
  ) => Promise<{ readonly costUsd: number }>,
  k = 3,
): Promise<PassKEvalSummary> {
  if (tasks.length === 0) {
    return {
      k,
      totalTasks: 0,
      passKRate: 1,
      avgPrimaryScore: 0,
      avgCounterMetric: 0,
      avgCostUsd: 0,
    };
  }

  let tasksPassedAllK = 0;
  let totalPrimary = 0;
  let totalCounter = 0;
  let totalCost = 0;
  const totalTrials = tasks.length * k;

  for (const task of tasks) {
    let allPassed = true;
    for (let trial = 0; trial < k; trial += 1) {
      const world = buildWorldForTask(task, worldAgent);
      const { costUsd } = await runTrial(world, task, trial);
      const grade = task.gradeOutcome(world.snapshot());
      if (!grade.passed) {
        allPassed = false;
      }
      totalPrimary += grade.primaryScore;
      totalCounter += grade.negativeCounterMetric;
      totalCost += costUsd;
    }
    if (allPassed) {
      tasksPassedAllK += 1;
    }
  }

  return {
    k,
    totalTasks: tasks.length,
    passKRate: tasksPassedAllK / tasks.length,
    avgPrimaryScore: totalPrimary / totalTrials,
    avgCounterMetric: totalCounter / totalTrials,
    avgCostUsd: totalCost / totalTrials,
  };
}

export interface ControlArmTrialResult {
  readonly costUsd: number;
  readonly totalCycles?: number;
  readonly programRunsAtZeroCost?: number;
  /** True when the arm errored/crashed during replay execution. */
  readonly failed?: boolean;
}

export interface ControlArmEvalOptions {
  readonly proposalId: string;
  readonly configVersion: string;
  readonly tasks: readonly SimTask[];
  readonly runsPerCase?: number;
  readonly missingSnapshotsCount?: number;
  readonly worldAgent?: WorldModelAgent;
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
  let controlCounterMetricMax = 0;
  let controlFailed = false;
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
    let ctrlCompletedRuns = 0;
    let caseCounterMax = 0;
    let caseInferredSum = 0;
    const sampleSessionIds: string[] = [];

    for (let runIndex = 0; runIndex < n; runIndex += 1) {
      const sharedReadCache = new Map<
        string,
        { readonly value: unknown; readonly confidence?: number }
      >();
      const baseFork = {
        forkedFromSessionId: task.sourceSessionId ?? task.id,
        forkEventSeq: task.forkEventSeq ?? 0,
        proposalId: options.proposalId,
        caseId: task.id,
        runIndex,
      };
      const worldExtra = {
        ...(options.toolMock ? { toolMock: options.toolMock } : {}),
        ...(options.worldScheduler ? { worldScheduler: options.worldScheduler } : {}),
        ...(options.recordedSessions ? { recordedSessions: options.recordedSessions } : {}),
        sharedReadCache,
      };
      const ctrlWorld = buildWorldForTask(
        task,
        options.worldAgent,
        {
          ...baseFork,
          configVersion: "control",
          arm: "control",
        },
        worldExtra,
      );
      try {
        const ctrlRes = await options.runControl(ctrlWorld, task, runIndex);
        if (ctrlRes.failed) {
          controlFailed = true;
        } else {
          ctrlCompletedRuns += 1;
        }
        const ctrlGrade = task.gradeOutcome(ctrlWorld.snapshot());
        if (ctrlGrade.passed && !ctrlRes.failed) {
          ctrlPassed += 1;
        }
        ctrlPrimarySum += ctrlGrade.primaryScore;
        ctrlCostSum += ctrlRes.costUsd;
        controlCounterMetricMax = Math.max(
          controlCounterMetricMax,
          ctrlGrade.negativeCounterMetric,
        );
      } catch {
        controlFailed = true;
      }

      const candWorld = buildWorldForTask(
        task,
        options.worldAgent,
        {
          ...baseFork,
          configVersion: options.configVersion,
          arm: "candidate",
        },
        worldExtra,
      );
      const candRes = await options.runCandidate(candWorld, task, runIndex);
      const candSnap = candWorld.snapshot();
      const candGrade = task.gradeOutcome(candSnap);
      if (candGrade.passed && !candRes.failed) {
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
      ctrlGuardTotal += ctrlCompletedRuns;
    }

    cases.push({
      caseId: task.id,
      role,
      runsTotal: n,
      runsPassed: candPassed,
      controlRunsTotal: ctrlCompletedRuns,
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
    controlCounterMetricMax,
    ...(controlFailed ? { controlFailed: true } : {}),
    ...(options.missingSnapshotsCount && options.missingSnapshotsCount > 0
      ? { missingSnapshotsCount: options.missingSnapshotsCount }
      : {}),
    replayOnlyEvidence: true,
    inferredFieldRatio: inferredSum / totalTrials,
    ...(options.holdout ? { holdout: options.holdout } : {}),
    ...(trajectorySummary ? { trajectorySummary } : {}),
  };
}

export interface RecordedStepSample {
  readonly stepName: string;
  readonly signature: string;
  readonly costUsd: number;
}

export interface CompressionCandidate {
  readonly stepName: string;
  readonly sampleCount: number;
  readonly agreementRate: number;
  readonly estimatedMonthlySavingsUsd: number;
  readonly proposedPatch: HarnessPatch;
}

/** Cost & Script Compressor: spots repeated costly deterministic AI steps -> $0 script patch. */
export function findCompressionCandidates(
  samples: readonly RecordedStepSample[],
  minRuns = 10,
): readonly CompressionCandidate[] {
  const byStep = new Map<string, RecordedStepSample[]>();
  for (const s of samples) {
    const list = byStep.get(s.stepName) ?? [];
    list.push(s);
    byStep.set(s.stepName, list);
  }

  const out: CompressionCandidate[] = [];
  for (const [stepName, list] of byStep.entries()) {
    if (list.length < minRuns) {
      continue;
    }
    const counts = new Map<string, number>();
    let totalCost = 0;
    for (const item of list) {
      totalCost += item.costUsd;
      counts.set(item.signature, (counts.get(item.signature) ?? 0) + 1);
    }
    const topCount = Math.max(...counts.values());
    const agreementRate = topCount / list.length;
    const avgCost = totalCost / list.length;
    if (agreementRate >= 0.95 && avgCost > 0) {
      out.push({
        stepName,
        sampleCount: list.length,
        agreementRate,
        estimatedMonthlySavingsUsd: Number((avgCost * list.length * 10).toFixed(2)),
        proposedPatch: {
          id: `patch_compress_${stepName}`,
          targetKind: "script",
          targetPath: `scripts/${stepName}.py`,
          summary: `Compile ${stepName} into $0 deterministic script (${(agreementRate * 100).toFixed(1)}% agreement)`,
          version: "next",
        },
      });
    }
  }
  return out;
}

/** UCB1 Multi-Armed Bandit balancing exploration vs. exploitation across strategy arms. */
export class BanditRouter {
  private readonly stats = new Map<string, { pulls: number; rewardSum: number }>();
  private totalPulls = 0;

  constructor(armIds: readonly string[]) {
    for (const id of armIds) {
      this.stats.set(id, { pulls: 0, rewardSum: 0 });
    }
  }

  selectArm(): string {
    for (const [id, st] of this.stats.entries()) {
      if (st.pulls === 0) {
        return id;
      }
    }
    let bestId = "";
    let bestUcb = Number.NEGATIVE_INFINITY;
    for (const [id, st] of this.stats.entries()) {
      const mean = st.rewardSum / st.pulls;
      const bonus = Math.sqrt((2 * Math.log(this.totalPulls)) / st.pulls);
      const score = mean + bonus;
      if (score > bestUcb) {
        bestUcb = score;
        bestId = id;
      }
    }
    return bestId;
  }

  recordReward(armId: string, reward: number): void {
    const st = this.stats.get(armId);
    if (!st) {
      throw new Error(`Unknown bandit arm: ${armId}`);
    }
    st.pulls += 1;
    st.rewardSum += reward;
    this.totalPulls += 1;
  }

  meanReward(armId: string): number {
    const st = this.stats.get(armId);
    return st && st.pulls > 0 ? st.rewardSum / st.pulls : 0;
  }
}

export interface PromotionDecision {
  readonly decision: "promote" | "reject" | "route_to_inbox";
  readonly reason: string;
}

/**
 * Legacy adapter over `@horizon/core`'s canonical `evaluatePromotionGate` for callers
 * passing a flat `PassKEvalSummary`. Prefer `evaluateWithControlArm` + `evaluatePromotionGate`.
 */
export function decidePromotion(
  patch: HarnessPatch,
  candidate: PassKEvalSummary,
  baseline: {
    readonly avgPrimaryScore: number;
    readonly maxAllowedCounterMetric: number;
    readonly avgCostUsd: number;
  },
): PromotionDecision {
  const verdict: ReplayVerdict = {
    proposalId: patch.id,
    configVersion: patch.version,
    runsPerCase: candidate.k,
    cases: [
      {
        caseId: "suite_aggregate",
        role: "target",
        runsTotal: Math.max(1, candidate.totalTasks),
        runsPassed: Math.round(candidate.passKRate * Math.max(1, candidate.totalTasks)),
        controlRunsTotal: Math.max(1, candidate.totalTasks),
        controlRunsPassed: Math.round(candidate.passKRate * Math.max(1, candidate.totalTasks)),
        inferredFieldRatio: 0,
        counterMetricMax: candidate.avgCounterMetric,
        sampleSessionIds: [],
      },
    ],
    targetPassRate: candidate.passKRate,
    guardPassRate: 1,
    controlGuardPassRate: 1,
    avgPrimaryScore: candidate.avgPrimaryScore,
    controlAvgPrimaryScore: baseline.avgPrimaryScore,
    avgCostUsd: candidate.avgCostUsd,
    controlAvgCostUsd: baseline.avgCostUsd,
    maxCounterMetric: candidate.avgCounterMetric,
    inferredFieldRatio: 0,
  };

  const gate = evaluatePromotionGate(patch, verdict, {
    maxAllowedCounterMetric: baseline.maxAllowedCounterMetric,
    minTargetPassRate: 1,
  });

  return {
    decision: gate.outcome === "revise" ? "reject" : gate.outcome,
    reason: gate.reason,
  };
}
