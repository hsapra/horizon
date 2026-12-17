import type { SessionRecord } from "@horizon/core";
import { isLiveServiceSession, mineRecurringToolPatterns } from "./meta-forensics.js";

function average(values: readonly number[]) {
  if (!values.length) return null;
  return Number((values.reduce((sum, v) => sum + v, 0) / values.length).toFixed(3));
}

/**
 * Historical traces can identify candidates for replay. They cannot prove a
 * dispatch would have been skipped or that its replacement would have cost $0.
 * Preserve recorded score axes when available, leaving missing scores unknown.
 */
export function evaluateRecordedSessionsCounterfactual(sessions: readonly SessionRecord[]) {
  const live = sessions.filter(isLiveServiceSession);
  const patterns = mineRecurringToolPatterns(live);
  let totalCostUsd = 0;
  let autonomousProgramRuns = 0;
  for (const session of live) {
    for (const evt of session.events) {
      if (evt.kind === "llm_turn") totalCostUsd += evt.costUsd;
      if (evt.kind === "tool_call" && evt.tool.startsWith("program:")) autonomousProgramRuns++;
    }
  }
  const axes = live.flatMap((session) => session.outcome?.outcomeAxes ?? []);
  return {
    totalSessions: sessions.length,
    observed: {
      liveServiceSessions: live.length,
      totalCostUsd: Number(totalCostUsd.toFixed(2)),
      autonomousProgramRuns,
      duplicateExternalWrites: patterns.duplicateExternalWrites,
      unverifiedDeliverySessions: patterns.unverifiedDeliverySessions,
      sessionsWithPriorVerification: patterns.sessionsWithPriorVerification,
      scoredSessions: axes.length,
      avgExecutionScore: average(axes.map((a) => a.executionScore)),
      avgDeliveryScore: average(axes.map((a) => a.deliveryScore)),
    },
    candidates: {
      scheduledChecks: patterns.scheduledChecks,
      savingsUpperBoundUsd: Number(patterns.scheduledCheckCostUsd.toFixed(2)),
      softwareGraduationCandidates: patterns.softwareCandidates,
    },
  };
}

export type CounterfactualBenchmarkReport = ReturnType<
  typeof evaluateRecordedSessionsCounterfactual
>;
