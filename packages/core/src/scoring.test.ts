import { describe, expect, it } from "vitest";
import type { TraceEvent } from "./replay.js";
import { computeRunOutcomeScore, extractRunScoreSignalsFromEvents } from "./scoring.js";

describe("Multi-dimensional outcome-grounded run scoring", () => {
  it("caps pure repetitive read-only research runs with zero tangible output at <= 0.48", () => {
    const res = computeRunOutcomeScore({
      validFinal: true,
      status: "progressed",
      toolErrorCount: 0,
      totalToolCalls: 9,
      backlogUpdates: 0,
      priorArtAudits: 0,
      codeModeRuns: 0,
      groundedKpiReadings: 0,
      coderEdits: 0,
      verifyPassCount: 0,
      verifyFailCount: 0,
      browserChecks: 0,
      externalDeliverables: 0,
    });

    expect(res.score).toBeLessThanOrEqual(0.48);
    expect(res.label).toBe("low-signal-research");
    expect(res.breakdown.executionHygiene).toBe(0.2);
    expect(res.breakdown.discoveryRigor).toBe(0);
    expect(res.breakdown.deliveryVerification).toBe(0);
  });

  it("scores grounded backlog + prior-art + Code-Mode discovery cleanly in 0.60..0.78", () => {
    const res = computeRunOutcomeScore({
      validFinal: true,
      status: "progressed",
      toolErrorCount: 0,
      totalToolCalls: 4,
      backlogUpdates: 1,
      priorArtAudits: 1,
      codeModeRuns: 1,
      groundedKpiReadings: 0,
      coderEdits: 0,
      verifyPassCount: 0,
      verifyFailCount: 0,
      browserChecks: 0,
      externalDeliverables: 0,
    });

    expect(res.score).toBeGreaterThanOrEqual(0.6);
    expect(res.score).toBeLessThanOrEqual(0.78);
    expect(res.label).toBe("grounded-discovery");
    expect(res.breakdown.discoveryRigor).toBeGreaterThanOrEqual(0.25);
  });

  it("scores verified delivery (coder edits + independent verify pass + deliverable) at >= 0.82", () => {
    const res = computeRunOutcomeScore({
      validFinal: true,
      status: "progressed",
      toolErrorCount: 0,
      totalToolCalls: 8,
      backlogUpdates: 1,
      priorArtAudits: 1,
      codeModeRuns: 0,
      groundedKpiReadings: 1,
      coderEdits: 2,
      verifyPassCount: 1,
      verifyFailCount: 0,
      browserChecks: 1,
      externalDeliverables: 1,
    });

    expect(res.score).toBeGreaterThanOrEqual(0.82);
    expect(res.label).toBe("verified-delivery");
    expect(res.breakdown.deliveryVerification).toBe(0.35);
  });

  it("applies real downstream outcome feedback bonuses and rejection penalties within bounds", () => {
    const baseInput = {
      validFinal: true,
      status: "progressed" as const,
      toolErrorCount: 0,
      totalToolCalls: 4,
      backlogUpdates: 1,
      priorArtAudits: 1,
      codeModeRuns: 1,
      groundedKpiReadings: 0,
      coderEdits: 0,
      verifyPassCount: 0,
      verifyFailCount: 0,
      browserChecks: 0,
      externalDeliverables: 0,
    };

    const neutral = computeRunOutcomeScore(baseInput);
    const boosted = computeRunOutcomeScore({ ...baseInput, positiveFeedbackCount: 2 });
    const penalized = computeRunOutcomeScore({ ...baseInput, negativeFeedbackCount: 2 });

    expect(boosted.breakdown.outcomeFeedback).toBeGreaterThan(0);
    expect(boosted.breakdown.outcomeFeedback).toBeLessThanOrEqual(0.15);
    expect(boosted.score).toBeGreaterThan(neutral.score);

    expect(penalized.breakdown.outcomeFeedback).toBeLessThan(0);
    expect(penalized.breakdown.outcomeFeedback).toBeGreaterThanOrEqual(-0.15);
    expect(penalized.score).toBeLessThan(neutral.score);
  });

  it("extracts discovery and delivery signals directly from TraceEvents", () => {
    const events: readonly TraceEvent[] = [
      {
        seq: 1,
        atMs: 1000,
        kind: "tool_call",
        tool: "sandbox.runCode",
        effect: "read",
        scope: "service",
        args: { path: "scripts/analyze.py" },
        result: { exitCode: 0, json: { rows: 120 } },
        provenance: [{ path: "/", kind: "recorded" }],
      },
      {
        seq: 2,
        atMs: 2000,
        kind: "tool_call",
        tool: "backlog.upsert",
        effect: "write",
        scope: "service",
        args: {
          title: "Retry queue backoff",
          status: "implementing",
          existingPriorArt: "Found existing retry helper in jobs/retry.ts",
        },
        result: { ok: true, created: true },
        provenance: [{ path: "/", kind: "recorded" }],
      },
      {
        seq: 3,
        atMs: 3000,
        kind: "tool_call",
        tool: "sandbox.fs",
        effect: "write",
        scope: "service",
        args: { op: "patch", path: "repos/app/jobs/retry.ts" },
        result: { ok: true, replacements: 1 },
        provenance: [{ path: "/", kind: "recorded" }],
      },
      {
        seq: 4,
        atMs: 4000,
        kind: "worker_status",
        workerId: "w_1_4",
        parentId: "lead",
        role: "Verifier",
        mode: "verify",
        depth: 1,
        model: "sonnet",
        status: "completed",
        verdict: "pass",
        stepsUsed: 2,
        toolCalls: 2,
        costUsd: 0.01,
      },
      {
        seq: 5,
        atMs: 5000,
        kind: "tool_call",
        tool: "github.createPullRequest",
        effect: "write",
        scope: "service",
        args: { repo: "acme/app", branch: "fix/retry-backoff" },
        result: { url: "https://github.com/acme/app/pull/42" },
        provenance: [{ path: "/", kind: "recorded" }],
      },
    ];

    const signals = extractRunScoreSignalsFromEvents({
      events,
      validFinal: true,
      status: "progressed",
      groundedKpiReadings: 1,
    });
    expect(signals.codeModeRuns).toBe(1);
    expect(signals.backlogUpdates).toBe(1);
    expect(signals.priorArtAudits).toBe(1);
    expect(signals.coderEdits).toBe(1);
    expect(signals.verifyPassCount).toBe(1);
    expect(signals.externalDeliverables).toBe(1);

    const scored = computeRunOutcomeScore(signals);
    expect(scored.score).toBeGreaterThanOrEqual(0.85);
    expect(scored.label).toBe("verified-delivery");
  });

  it("separates Execution, Live Delivery (strictly 0 during replay), and Objective Impact", () => {
    const events: readonly TraceEvent[] = [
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
        toolCalls: 2,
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

    const withOutcomes = computeRunOutcomeScore({
      ...liveSignals,
      positiveFeedbackCount: 3,
      negativeFeedbackCount: 1,
    });
    expect(withOutcomes.axes.objectiveScore).toBe(0.75);
  });
});
