import {
  type SessionRecord,
  computeRunOutcomeScore,
  extractRunScoreSignalsFromEvents,
} from "@horizon/core";
import { describe, expect, it } from "vitest";
import { mineRecurringToolPatterns } from "./meta-forensics.js";
import { evaluateRecordedSessionsCounterfactual } from "./replay-benchmark.js";

function makeSession(
  id: string,
  events: SessionRecord["events"],
  opts: { mode?: "live" | "replay"; primaryScore?: number } = {},
): SessionRecord {
  return {
    sessionId: id,
    crewId: "crew_oss",
    configVersion: "v1.0.0",
    startedAtMs: 1_765_000_000_000,
    mode: opts.mode ?? "live",
    scope: "service",
    events,
    outcome: {
      passed: true,
      primaryScore: opts.primaryScore ?? 0.9,
      counterMetric: 0,
      summary: "Cycle completed",
    },
  };
}

describe("PR #33: 3-Axis Outcome Scoring, Full Meta-Harness Mining & Counterfactual Replay Benchmark", () => {
  it("separates Execution, Live Delivery (0 during replay), and Objective Impact cleanly", () => {
    const events: SessionRecord["events"] = [
      {
        seq: 1,
        atMs: 1000,
        kind: "worker_status",
        workerId: "w_1",
        parentId: "lead",
        role: "Verifier",
        mode: "verify",
        depth: 1,
        model: "gpt-4.1",
        status: "completed",
        verdict: "pass",
        summary: "All tests pass",
      },
      {
        seq: 2,
        atMs: 2000,
        kind: "tool_call",
        tool: "github.createPullRequest",
        effect: "write",
        scope: "service",
        args: { owner: "acme", repo: "app", head: "fix/a", base: "main" },
        result: { number: 12, url: "https://github.com/acme/app/pull/12" },
        provenance: [{ path: "/", kind: "recorded" }],
      },
    ];

    // Live run -> Execution=1, Live Delivery=1, Objective=null (until post-delivery outcomes arrive)
    const liveSignals = extractRunScoreSignalsFromEvents({
      events,
      validFinal: true,
      status: "progressed",
      isReplay: false,
      groundedKpiReadings: 0,
    });
    const liveScore = computeRunOutcomeScore(liveSignals);
    expect(liveScore.axes.executionScore).toBe(1);
    expect(liveScore.axes.deliveryScore).toBe(1);
    expect(liveScore.axes.liveDeliveryConfirmed).toBe(true);
    expect(liveScore.axes.independentVerificationPassed).toBe(true);
    expect(liveScore.axes.objectiveScore).toBeNull();

    // Replay/simulated run with identical events -> deliveryScore MUST be strictly 0!
    const replaySignals = extractRunScoreSignalsFromEvents({
      events,
      validFinal: true,
      status: "progressed",
      isReplay: true,
      groundedKpiReadings: 0,
    });
    const replayScore = computeRunOutcomeScore(replaySignals);
    expect(replayScore.axes.executionScore).toBe(1);
    expect(replayScore.axes.deliveryScore).toBe(0);
    expect(replayScore.axes.liveDeliveryConfirmed).toBe(false);
    expect(replayScore.axes.independentVerificationPassed).toBe(false);

    // Real downstream outcomes populate Axis 3 (objectiveScore) cleanly
    const withOutcomes = computeRunOutcomeScore({
      ...liveSignals,
      positiveFeedbackCount: 3,
      negativeFeedbackCount: 1,
    });
    expect(withOutcomes.axes.objectiveScore).toBe(0.75);
  });

  it("quantifies idle wakeups, cross-session duplicate writes, unverified deliveries, and software graduation candidates on recorded sessions", () => {
    const sessions: SessionRecord[] = [
      // 3 idle polling sessions that burned LLM cost and got falsely scored 0.9
      ...["s_idle_1", "s_idle_2", "s_idle_3"].map((sid) =>
        makeSession(
          sid,
          [
            {
              seq: 1,
              atMs: 1000,
              kind: "llm_turn",
              model: "opus",
              durationMs: 1200,
              inputTokens: 2000,
              outputTokens: 150,
              costUsd: 0.12,
              promptPreview: "check",
              responsePreview: "poll",
            },
            {
              seq: 2,
              atMs: 2000,
              kind: "tool_call",
              tool: "github.listPullRequests",
              effect: "read",
              scope: "service",
              args: { owner: "acme", repo: "app" },
              result: [],
              provenance: [{ path: "/", kind: "recorded" }],
            },
          ],
          { primaryScore: 0.9 },
        ),
      ),
      // Active session 1: opens PR without independent verification
      makeSession("s_pr_1", [
        {
          seq: 1,
          atMs: 1000,
          kind: "llm_turn",
          model: "opus",
          durationMs: 2000,
          inputTokens: 4000,
          outputTokens: 300,
          costUsd: 0.5,
          promptPreview: "ship",
          responsePreview: "pr",
        },
        {
          seq: 2,
          atMs: 2000,
          kind: "tool_call",
          tool: "github.createPullRequest",
          effect: "write",
          scope: "service",
          args: { owner: "acme", repo: "app", head: "docs/oauth", base: "main" },
          result: { number: 7 },
          provenance: [{ path: "/", kind: "recorded" }],
        },
      ]),
      // Active session 2: repeats exact same PR across session restart (with verifier)
      makeSession("s_pr_2", [
        {
          seq: 1,
          atMs: 1000,
          kind: "llm_turn",
          model: "opus",
          durationMs: 2000,
          inputTokens: 4000,
          outputTokens: 300,
          costUsd: 0.5,
          promptPreview: "ship again",
          responsePreview: "pr",
        },
        {
          seq: 2,
          atMs: 1500,
          kind: "worker_status",
          workerId: "w_v1",
          parentId: "lead",
          role: "Verifier",
          mode: "verify",
          depth: 1,
          model: "sonnet",
          status: "completed",
          verdict: "pass",
        },
        {
          seq: 3,
          atMs: 2000,
          kind: "tool_call",
          tool: "github.createPullRequest",
          effect: "write",
          scope: "service",
          args: { owner: "acme", repo: "app", head: "docs/oauth", base: "main" },
          result: { number: 8 },
          provenance: [{ path: "/", kind: "recorded" }],
        },
      ]),
    ];

    const patterns = mineRecurringToolPatterns(sessions);
    expect(patterns.idleWakeupSessions).toBe(3);
    expect(patterns.duplicateExternalWrites).toBe(1);
    expect(patterns.unverifiedDeliverySessions).toBe(1);
    expect(patterns.softwareCandidates[0]?.tools).toEqual(["github.listPullRequests"]);
    expect(patterns.softwareCandidates[0]?.suggestedTrigger).toBe("schedule");

    const report = evaluateRecordedSessionsCounterfactual(sessions);
    expect(report.legacy.idleWakeupSessions).toBe(3);
    expect(report.legacy.falseHighScoreIdleSessions).toBe(3);
    expect(report.treatment.idleWakeupsAvoided).toBe(3);
    expect(report.treatment.projectedSavingsUsd).toBe(0.36);
    expect(report.treatment.duplicateWritesBlockedByOutbox).toBe(1);
    expect(report.treatment.unverifiedDeliveriesBlockedByGate).toBe(1);
    expect(report.treatment.liveVerifiedDeliverySessions).toBe(1);
  });
});
