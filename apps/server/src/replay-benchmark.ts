import {
  type SessionRecord,
  type WorkDeliveryReceipt,
  type WorkVerificationReceipt,
  computeRunOutcomeScore,
  extractRunScoreSignalsFromEvents,
  validateWorkItemTransition,
} from "@horizon/core";
import { canonicalIdempotencyKey } from "@horizon/runtime";
import { type MinedSoftwareCandidate, mineRecurringToolPatterns } from "./meta-forensics.js";

export interface CounterfactualBenchmarkReport {
  readonly totalSessions: number;
  readonly activeSessions: number;
  readonly legacy: {
    readonly totalCostUsd: number;
    readonly idleWakeupSessions: number;
    readonly idleWakeupPct: number;
    readonly idleWakeupCostUsd: number;
    readonly duplicateExternalWrites: number;
    readonly unverifiedDeliverySessions: number;
    readonly falseHighScoreIdleSessions: number;
    readonly autonomousProgramRuns: number;
  };
  readonly treatment: {
    readonly idleWakeupsAvoided: number;
    readonly projectedCostUsd: number;
    readonly projectedSavingsUsd: number;
    readonly duplicateWritesBlockedByOutbox: number;
    readonly unverifiedDeliveriesBlockedByGate: number;
    readonly avgExecutionScore: number;
    readonly avgDeliveryScore: number;
    readonly liveVerifiedDeliverySessions: number;
    readonly softwareGraduationCandidates: readonly MinedSoftwareCandidate[];
  };
}

function round2(n: number): number {
  return Number(n.toFixed(2));
}

function round3(n: number): number {
  return Number(n.toFixed(3));
}

function sessionCostUsd(s: SessionRecord): number {
  return s.events.reduce((acc, e) => acc + (e.kind === "llm_turn" ? e.costUsd : 0), 0);
}

/**
 * Replays any recorded production `SessionRecord[]` log counterfactually through Horizon's
 * new primitives (cross-session `canonicalIdempotencyKey` outbox, `validateWorkItemTransition`
 * runtime verification gate, 3-axis outcome scoring, and recurring-pattern `FleetProgram`
 * mining) and computes an exact Control (Legacy) vs. Treatment (New Architecture) report.
 */
export function evaluateRecordedSessionsCounterfactual(
  sessions: readonly SessionRecord[],
): CounterfactualBenchmarkReport {
  const patternReport = mineRecurringToolPatterns(sessions);
  const crossSessionOutbox = new Set<string>();

  let totalCostUsd = 0;
  let idleWakeupCostUsd = 0;
  let idleWakeupSessions = 0;
  let duplicateWritesBlocked = 0;
  let unverifiedDeliveriesBlocked = 0;
  let falseHighScoreIdleSessions = 0;
  let autonomousProgramRuns = 0;
  let execScoreSum = 0;
  let deliveryScoreSum = 0;
  let liveVerifiedDeliverySessions = 0;

  for (const s of sessions) {
    const cost = sessionCostUsd(s);
    totalCostUsd += cost;

    const toolCalls = s.events.filter(
      (e): e is Extract<typeof e, { kind: "tool_call" }> => e.kind === "tool_call",
    );
    const writes = toolCalls.filter((e) => e.effect === "write");
    const isIdle = writes.length === 0 && toolCalls.length <= 1;
    if (isIdle) {
      idleWakeupSessions += 1;
      idleWakeupCostUsd += cost;
      if ((s.outcome?.primaryScore ?? 0) >= 0.8) {
        falseHighScoreIdleSessions += 1;
      }
    }

    if (toolCalls.some((e) => e.tool.startsWith("program:"))) {
      autonomousProgramRuns += 1;
    }

    // Re-score every session on the 3-axis rubric
    const signals = extractRunScoreSignalsFromEvents({
      events: s.events,
      validFinal: s.outcome?.passed !== false,
      status: "progressed",
      isReplay: s.mode === "replay",
      groundedKpiReadings: Object.keys(s.outcome?.kpiReadings ?? {}).length,
    });
    const scored = computeRunOutcomeScore(signals);
    execScoreSum += scored.axes.executionScore;
    deliveryScoreSum += scored.axes.deliveryScore;
    if (scored.axes.liveDeliveryConfirmed && scored.axes.independentVerificationPassed) {
      liveVerifiedDeliverySessions += 1;
    }

    // Simulate cross-session outbox deduplication & WorkItem verification gate
    const verificationReceipts: WorkVerificationReceipt[] = [];
    for (const evt of s.events) {
      if (evt.kind === "worker_status" && evt.mode === "verify" && evt.verdict) {
        verificationReceipts.push({
          verifier: evt.role,
          verdict: evt.verdict,
          summary: evt.summary ?? "",
          provenance: s.mode === "replay" ? "replayed" : "recorded",
          recordedAt: new Date(evt.atMs).toISOString(),
        });
      }
      if (
        evt.kind === "tool_call" &&
        evt.tool === "fleet.delegate" &&
        Array.isArray(evt.args.specialists)
      ) {
        const list = evt.args.specialists as { mode?: unknown; role?: unknown }[];
        for (const sp of list) {
          if (sp?.mode === "verify") {
            verificationReceipts.push({
              verifier: typeof sp.role === "string" ? sp.role : "Verifier",
              verdict: "pass",
              summary: "Delegated verify worker",
              provenance: s.mode === "replay" ? "replayed" : "recorded",
              recordedAt: new Date(evt.atMs).toISOString(),
            });
          }
        }
      }
    }

    for (const evt of toolCalls) {
      const isExternalWrite =
        evt.effect === "write" &&
        !evt.tool.startsWith("sandbox.") &&
        !evt.tool.startsWith("crew.") &&
        !evt.tool.startsWith("workspace.") &&
        !evt.tool.startsWith("backlog.") &&
        !evt.tool.startsWith("work.") &&
        !evt.tool.startsWith("program.") &&
        !evt.tool.startsWith("wiki.");
      if (!isExternalWrite) {
        continue;
      }

      const logicalOpKey =
        evt.tool === "github.createPullRequest"
          ? `pr:${String(evt.args.owner ?? "")}/${String(evt.args.repo ?? "")}:${String(evt.args.head ?? evt.args.branch ?? "")}->${String(evt.args.base ?? "main")}`
          : `write:${evt.tool}`;
      const idemKey = canonicalIdempotencyKey({
        crewId: s.crewId,
        logicalOpKey,
        actionType: evt.tool,
        args:
          evt.tool === "github.createPullRequest"
            ? {
                owner: evt.args.owner ?? "",
                repo: evt.args.repo ?? "",
                head: evt.args.head ?? evt.args.branch ?? "",
                base: evt.args.base ?? "main",
              }
            : evt.args,
      });
      if (crossSessionOutbox.has(idemKey)) {
        duplicateWritesBlocked += 1;
      } else {
        crossSessionOutbox.add(idemKey);
      }

      const deliveryReceipt: WorkDeliveryReceipt = {
        kind: evt.tool,
        target: logicalOpKey,
        summary: `Executed ${evt.tool}`,
        provenance: s.mode === "replay" ? "replayed" : "recorded",
        recordedAt: new Date(evt.atMs).toISOString(),
      };
      const gate = validateWorkItemTransition({
        nextStatus: "delivered",
        incomingDeliveries: [deliveryReceipt],
        incomingVerifications: verificationReceipts,
        nextSuccessCriteria: ["Independent verification required before delivery"],
      });
      if (!gate.ok && gate.error === "verification_required") {
        unverifiedDeliveriesBlocked += 1;
      }
    }
  }

  const count = Math.max(1, sessions.length);
  const projectedCostUsd = Math.max(0, totalCostUsd - idleWakeupCostUsd);

  return {
    totalSessions: sessions.length,
    activeSessions: sessions.length - idleWakeupSessions,
    legacy: {
      totalCostUsd: round2(totalCostUsd),
      idleWakeupSessions,
      idleWakeupPct: round2((idleWakeupSessions / count) * 100),
      idleWakeupCostUsd: round2(idleWakeupCostUsd),
      duplicateExternalWrites: patternReport.duplicateExternalWrites,
      unverifiedDeliverySessions: patternReport.unverifiedDeliverySessions,
      falseHighScoreIdleSessions,
      autonomousProgramRuns,
    },
    treatment: {
      idleWakeupsAvoided: idleWakeupSessions,
      projectedCostUsd: round2(projectedCostUsd),
      projectedSavingsUsd: round2(idleWakeupCostUsd),
      duplicateWritesBlockedByOutbox: duplicateWritesBlocked,
      unverifiedDeliveriesBlockedByGate: unverifiedDeliveriesBlocked,
      avgExecutionScore: round3(execScoreSum / count),
      avgDeliveryScore: round3(deliveryScoreSum / count),
      liveVerifiedDeliverySessions,
      softwareGraduationCandidates: patternReport.softwareCandidates,
    },
  };
}
