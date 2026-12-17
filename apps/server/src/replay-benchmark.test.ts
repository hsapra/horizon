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
        toolCalls: 1,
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

  it("separates scheduled check costs from observed delivery evidence", () => {
    const sessions: SessionRecord[] = [
      // Three scheduled checks are candidates for review, not proven savings.
      ...["s_idle_1", "s_idle_2", "s_idle_3"].map((sid) =>
        makeSession(
          sid,
          [
            {
              seq: 0,
              atMs: 500,
              kind: "inbound_trigger",
              triggerKind: "schedule",
              actor: "goal-reconciler",
              topic: "crew.goal.tick",
              payload: {},
              scope: "service",
              provenance: "recorded",
            },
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
          toolCalls: 1,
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
    expect(patterns.scheduledChecks).toBe(3);
    expect(patterns.duplicateExternalWrites).toBe(1);
    expect(patterns.unverifiedDeliverySessions).toBe(1);
    expect(patterns.softwareCandidates[0]?.tools).toEqual(["github.listPullRequests"]);
    expect(patterns.softwareCandidates[0]?.suggestedTrigger).toBe("schedule");

    const report = evaluateRecordedSessionsCounterfactual(sessions);
    expect(report.observed).toMatchObject({
      liveServiceSessions: 5,
      totalCostUsd: 1.36,
      duplicateExternalWrites: 1,
      unverifiedDeliverySessions: 1,
      sessionsWithPriorVerification: 1,
      avgExecutionScore: null,
    });
    expect(report.candidates).toMatchObject({ scheduledChecks: 3, savingsUpperBoundUsd: 0.36 });
  });

  it("requires a completed verifier before the write and ignores unsent or simulated attempts", () => {
    const write = {
      seq: 2,
      atMs: 200,
      kind: "tool_call",
      scope: "service",
      effect: "write",
      tool: "slack.postMessage",
      args: { channel: "ops", text: "Update" },
      result: { ts: "123.456" },
      provenance: [{ path: "/", kind: "recorded" }],
    } as const;
    const pass = {
      seq: 1,
      atMs: 100,
      kind: "worker_status",
      workerId: "w",
      parentId: "lead",
      role: "Reviewer",
      mode: "verify",
      depth: 1,
      model: "test",
      status: "completed",
      verdict: "pass",
      toolCalls: 1,
    } as const;
    const attempts = [
      {},
      null,
      { ok: false },
      { error: "failed" },
      { status: "queued_for_inbox" },
      { status: "deduped_already_executed" },
      { status: "uncertain_reconcile" },
      { status: "dry_run_drafted" },
    ];
    const report = evaluateRecordedSessionsCounterfactual([
      ...attempts.map((result, i) => makeSession(String(i), [pass, { ...write, result }])),
      makeSession("replay", [pass, write], { mode: "replay" }),
      { ...makeSession("personal", [pass, write]), scope: "personal" },
      makeSession("overlay", [pass, { ...write, provenance: [{ path: "/", kind: "overlay" }] }]),
      makeSession("late", [
        {
          ...write,
          seq: 1,
          atMs: 100,
          tool: "fleet.delegate",
          effect: "read",
          args: { specialists: [{ mode: "verify" }] },
          result: { started: true },
        },
        write,
        { ...pass, seq: 3, atMs: 300 },
      ]),
      { ...makeSession("no-check", [{ ...pass, toolCalls: 0 }, write]), crewId: "other" },
    ]);
    expect(report.observed).toMatchObject({
      duplicateExternalWrites: 0,
      unverifiedDeliverySessions: 2,
      sessionsWithPriorVerification: 0,
    });
    expect(report.candidates.scheduledChecks).toBe(0);
  });
});
