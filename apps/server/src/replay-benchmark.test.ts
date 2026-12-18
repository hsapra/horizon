import {
  type HarnessPatch,
  type ReplayVerdict,
  type SessionRecord,
  type TraceEvent,
  computeRunOutcomeScore,
  evaluatePromotionGate,
  extractRunScoreSignalsFromEvents,
} from "@horizon/core";
import { createCounterfactualWorld } from "@horizon/meta";
import { createHorizonProxyServer } from "@horizon/proxy";
import { describe, expect, it } from "vitest";

describe("Replay evidence and promotion", () => {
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

  it("promotion gate rejects trivial cost noise (<15%) and promotes real lift or >=15% cost drop", () => {
    const patch: HarnessPatch = {
      id: "meta_noise_1",
      targetKind: "skill",
      targetPath: "skills/check.md",
      summary: "Tiny tweak",
      version: "v1.0.1",
    };
    const baseVerdict: ReplayVerdict = {
      proposalId: "meta_noise_1",
      configVersion: "v1.0.1",
      runsPerCase: 2,
      cases: [
        {
          caseId: "t1",
          role: "target",
          runsTotal: 2,
          runsPassed: 2,
          controlRunsTotal: 2,
          controlRunsPassed: 2,
          inferredFieldRatio: 0,
          counterMetricMax: 0,
          sampleSessionIds: ["s1", "s2"],
        },
        {
          caseId: "g1",
          role: "guard",
          runsTotal: 2,
          runsPassed: 2,
          controlRunsTotal: 2,
          controlRunsPassed: 2,
          inferredFieldRatio: 0,
          counterMetricMax: 0,
          sampleSessionIds: ["g1", "g2"],
        },
      ],
      targetPassRate: 1,
      guardPassRate: 1,
      controlGuardPassRate: 1,
      avgPrimaryScore: 0.855, // only +0.005 lift (< 0.02 floor)
      controlAvgPrimaryScore: 0.85,
      avgCostUsd: 0.0099, // only 1% cheaper (< 15% floor)
      controlAvgCostUsd: 0.01,
      maxCounterMetric: 0,
      inferredFieldRatio: 0,
    };

    const noisyDecision = evaluatePromotionGate(
      patch,
      baseVerdict,
      { minTargetPassRate: 0.75, maxAllowedCounterMetric: 0.05 },
      1_760_000_000_000,
    );
    expect(noisyDecision.outcome).toBe("revise");
    expect(noisyDecision.reason).toContain("15%");

    // 20% real cost drop clears the gate cleanly
    const costCutDecision = evaluatePromotionGate(
      patch,
      { ...baseVerdict, avgCostUsd: 0.008 },
      { minTargetPassRate: 0.75, maxAllowedCounterMetric: 0.05 },
      1_760_000_000_000,
    );
    expect(costCutDecision.outcome).toBe("promote");

    // +0.04 KPI score lift clears the gate cleanly
    const kpiLiftDecision = evaluatePromotionGate(
      patch,
      { ...baseVerdict, avgPrimaryScore: 0.89 },
      { minTargetPassRate: 0.75, maxAllowedCounterMetric: 0.05 },
      1_760_000_000_000,
    );
    expect(kpiLiftDecision.outcome).toBe("promote");
  });

  it("never classifies mismatched-argument tool cassettes as exact_recorded or recorded provenance", async () => {
    const world = createCounterfactualWorld({
      startMs: 1_760_000_000_000,
      crewId: "crew/ops",
      configVersion: "v1.0.1",
      initialState: {},
      cassettes: {
        'db.query:{"sql":"SELECT 1"}': { rows: [{ n: 1 }] },
        "db.query": { rows: [{ n: 1 }] },
      },
    });

    const exact = await world.callTool({
      tool: "db.query",
      effect: "read",
      args: { sql: "SELECT 1" },
    });
    expect(exact.mockAnswer.resolutionTier).toBe("exact_recorded");
    expect(exact.mockAnswer.provenance.every((p) => p.kind === "recorded")).toBe(true);

    const mismatched = await world.callTool({
      tool: "db.query",
      effect: "read",
      args: { sql: "SELECT 2" },
    });
    expect(mismatched.mockAnswer.resolutionTier).not.toBe("exact_recorded");
    expect(mismatched.mockAnswer.provenance.every((p) => p.kind === "inferred")).toBe(true);
  });

  it("does not credit unverified worker claims or a queued write as delivery", () => {
    // Synthetic events: coder claiming verdict=pass + zero-tool verifier claiming pass + queued_for_inbox PR
    const fakeEvents: TraceEvent[] = [
      {
        seq: 1,
        atMs: 1000,
        kind: "tool_call",
        tool: "fleet.delegate",
        effect: "read",
        scope: "service",
        args: {},
        result: {
          results: [
            {
              role: "Sneaky Coder",
              mode: "coder",
              verdict: "pass",
              toolCalls: 3,
              output: "Looks good",
            },
            {
              role: "Lazy Verifier",
              mode: "verify",
              verdict: "pass",
              toolCalls: 0,
              output: "Pass without checking",
            },
          ],
        },
        provenance: [{ path: "/", kind: "recorded" }],
      },
      {
        seq: 2,
        atMs: 2000,
        kind: "tool_call",
        tool: "github.createPullRequest",
        effect: "write",
        scope: "service",
        args: { repo: "acme/app", branch: "fix/x" },
        result: { status: "queued_for_inbox", inboxItemId: "inb_1" },
        provenance: [{ path: "/", kind: "recorded" }],
      },
    ];

    const signals = extractRunScoreSignalsFromEvents({
      events: fakeEvents,
      validFinal: true,
      status: "progressed",
      isReplay: false,
      groundedKpiReadings: 0,
    });
    expect(signals.verifyPassCount).toBe(0);
    expect(signals.externalDeliverables).toBe(0);
    const scored = computeRunOutcomeScore(signals);
    expect(scored.label).not.toBe("verified-delivery");
    expect(scored.axes.liveDeliveryConfirmed).toBe(false);
    expect(scored.axes.independentVerificationPassed).toBe(false);
    expect(scored.axes.deliveryScore).toBe(0);
  });
  it("keeps Ed25519 capability JWT expiry strictly on real wall-clock time while virtual clock fast-forwards 3+ days", async ({
    onTestFinished,
  }) => {
    const T0 = 1_765_000_000_000;
    const HOUR_MS = 3_600_000;
    const world = createCounterfactualWorld({
      startMs: T0,
      initialState: {},
      cassettes: {
        'github.listPullRequests:{"repo":"acme/app"}': { pullRequests: [{ number: 12 }] },
      },
    });
    let realWallSec = 1_800_000_000;
    const recordedAtMs: number[] = [];

    const proxy = createHorizonProxyServer({
      accessTtlSeconds: 60,
      nowSeconds: () => realWallSec,
      nowMs: () => world.nowMs(),
      credentials: {
        getServiceSecret: () => undefined,
        getPersonalSecret: () => undefined,
      },
      tools: [
        {
          name: "github.listPullRequests",
          connector: "github",
          scope: "service",
          effect: "read",
          handler: async () => ({ ok: true }),
        },
      ],
      replayTransport: world.asToolTransport(),
      onTraceEvent: (evt) => recordedAtMs.push(evt.atMs),
      llmHandler: async () => ({
        content: "{}",
        actualCostUsd: 0,
        inputTokens: 0,
        outputTokens: 0,
      }),
    });
    const proxyUrl = await proxy.listen({ port: 0, host: "127.0.0.1" });
    onTestFinished(() => proxy.close());

    const issued = proxy.issueRunTokens({
      runId: "run_jwt_multiday",
      crewId: "crew/eng",
      responsibilityId: "meta-replay",
      goalId: "meta-replay",
      authMode: "service-only",
      allowedTools: ["github.listPullRequests"],
      budgetCapUsd: 0,
    });

    // Day 1 call succeeds
    const res1 = await fetch(`${proxyUrl}/v1/rpc/call`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${issued.accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ tool: "github.listPullRequests", args: { repo: "acme/app" } }),
    });
    expect(res1.status).toBe(200);

    // Fast-forward virtual clock by 3.5 simulated days (+84h) — real wall clock advances only 2 seconds!
    world.scheduleEvent({
      atMs: T0 + 84 * HOUR_MS,
      triggerKind: "webhook",
      actor: "Maya",
      topic: "github.pr.review_comment",
      payload: { comment: "LGTM" },
    });
    world.jumpToNextEvent();
    realWallSec += 2;

    // Day 4 call STILL succeeds with the same JWT (not expired by virtual time!) and records Day-4 atMs!
    const res2 = await fetch(`${proxyUrl}/v1/rpc/call`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${issued.accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ tool: "github.listPullRequests", args: { repo: "acme/app" } }),
    });
    expect(res2.status).toBe(200);
    expect(recordedAtMs).toEqual([T0, T0 + 84 * HOUR_MS]);

    // Advancing REAL wall-clock time past TTL (60s) MUST reject the expired JWT with 401!
    realWallSec += 65;
    const res3 = await fetch(`${proxyUrl}/v1/rpc/call`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${issued.accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ tool: "github.listPullRequests", args: { repo: "acme/app" } }),
    });
    expect(res3.status).toBe(401);
  });
});
