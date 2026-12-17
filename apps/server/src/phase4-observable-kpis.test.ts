import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Crew,
  type ResponsibilityMetric,
  type SessionRecord,
  createInitialWorkbenchState,
  evaluateResponsibilityMetric,
  launchCrew,
  selectPrimaryMetric,
  validateCrewLaunchDefinition,
} from "@horizon/core";
import { createGoalReconciler, createRuntimeStore } from "@horizon/runtime";
import { afterEach, describe, expect, it } from "vitest";
import { applyEmpiricalCrewMetrics } from "./daemon-helpers.js";
import { createHorizonControlPlane } from "./server.js";

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid] ?? 0;
  }
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

function makeSupportCrew(metricOverrides?: Partial<ResponsibilityMetric>): Crew {
  const base = createInitialWorkbenchState().crews[0];
  if (!base) {
    throw new Error("Expected initial fixture crew");
  }
  const metric: ResponsibilityMetric = {
    id: "m-support-frt",
    responsibilityId: "crew/support-ops/resp_1",
    label: "Median first response time",
    current: "—",
    target: "< 3 hours",
    delta: "no runs yet",
    status: "unknown",
    direction: "lower_is_better",
    targetValue: 180,
    unit: "minutes",
    baselineValue: 240,
    source: "support.metrics",
    population: "all inbound support tickets",
    window: "7d",
    minCoverage: 0.8,
    maxAgeMs: 24 * 60 * 60 * 1000,
    guardrails: [
      {
        id: "g-reopen-rate",
        label: "Ticket reopen rate",
        direction: "lower_is_better",
        threshold: 10,
        unit: "%",
      },
    ],
    ...metricOverrides,
  };
  return {
    ...base,
    id: "crew/support-ops",
    name: "Support Responsiveness",
    summary: "Keep median first response within 3 hours without increasing reopens",
    responsibilities: [
      {
        id: "crew/support-ops/resp_1",
        title: "Inbound support responsiveness",
        outcome: "Median first response under 3 hours",
        deterministicRatio: 0,
        metrics: [metric],
      },
    ],
    goal: {
      headline: "Keep median first response under 3 hours",
      kpiLabel: metric.label,
      primaryMetricId: metric.id,
      currentLabel: "—",
      targetLabel: metric.target,
      progress: 0,
      status: "unknown",
    },
  };
}

function makeSupportSession(input: {
  readonly crewId: string;
  readonly nowMs: number;
  readonly observedMinutes: number;
  readonly reportedMinutes?: number;
  readonly sourceTool?: string;
  readonly includeToolEvent?: boolean;
  readonly measuredAtMs?: number;
  readonly sampleSize?: number;
  readonly populationSize?: number;
  readonly guardrailReadings?: Record<string, number>;
}): SessionRecord {
  const reported = input.reportedMinutes ?? input.observedMinutes;
  const sourceTool = input.sourceTool ?? "support.metrics";
  return {
    sessionId: `sess_${input.nowMs}_${reported}`,
    crewId: input.crewId,
    configVersion: "v1.0.0",
    startedAtMs: input.nowMs,
    mode: "live",
    scope: "service",
    events:
      input.includeToolEvent === false
        ? []
        : [
            {
              seq: 1,
              atMs: input.nowMs,
              kind: "tool_call",
              tool: sourceTool,
              effect: "read",
              scope: "service",
              args: { window: "7d" },
              result: {
                medianResponseMinutes: input.observedMinutes,
                sampleCount: input.sampleSize ?? 120,
                populationCount: input.populationSize ?? 120,
                sourceRevision: "rev_tickets_42",
              },
              provenance: [{ path: "/", kind: "recorded" }],
            },
          ],
    outcome: {
      passed: true,
      primaryScore: 0.9,
      counterMetric: 0,
      summary: `Observed ${reported}m median response time`,
      kpiReadings: {
        "m-support-frt": {
          value: reported,
          unit: "minutes",
          display: `${reported}m`,
          evidence: `Computed from ${input.sampleSize ?? 120}/${input.populationSize ?? 120} tickets`,
          measuredAtMs: input.measuredAtMs ?? input.nowMs,
          sampleSize: input.sampleSize ?? 120,
          populationSize: input.populationSize ?? 120,
          source: sourceTool,
          sourceRevision: "rev_tickets_42",
          ...(input.guardrailReadings ? { guardrailReadings: input.guardrailReadings } : {}),
        },
      },
    },
  };
}

describe("Phase 4 — Observable KPIs, Guardrail Breaches & Launch Validation", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("evaluates fixed support fixture (baseline 240m, target 3h) independently from raw ticket timings", () => {
    const now = 1_765_900_000_000;
    const crew = makeSupportCrew();

    // Independently compute expected medians from synthetic ticket arrays
    const missTickets = [210, 230, 240, 250, 270];
    const missMedian = median(missTickets);
    expect(missMedian).toBe(240);

    const missSession = makeSupportSession({
      crewId: crew.id,
      nowMs: now,
      observedMinutes: missMedian,
    });
    const missedCrew = applyEmpiricalCrewMetrics(
      crew,
      [missSession],
      0.02,
      "Measured 240m response time",
      undefined,
      "2026-12-16",
      0.02,
      now,
    );
    const missedMetric = missedCrew.responsibilities[0]?.metrics[0];
    expect(missedMetric?.status).toBe("missed");
    expect(missedMetric?.evaluation?.nextAction).toBe("change_intervention");
    expect(missedCrew.goal?.status).toBe("missed");
    expect(missedCrew.goal?.progress).toBe(0);
    expect(missedCrew.goal?.nextAction).toBe("change_intervention");

    const hitTickets = [45, 55, 60, 65, 75];
    const hitMedian = median(hitTickets);
    expect(hitMedian).toBe(60);

    const hitSession = makeSupportSession({
      crewId: crew.id,
      nowMs: now + 60_000,
      observedMinutes: hitMedian,
      guardrailReadings: { "g-reopen-rate": 4.2 },
    });
    const hitCrew = applyEmpiricalCrewMetrics(
      crew,
      [missSession, hitSession],
      0.02,
      "Measured 60m response time",
      undefined,
      "2026-12-16",
      0.04,
      now + 60_000,
    );
    const hitMetric = hitCrew.responsibilities[0]?.metrics[0];
    expect(hitMetric?.status).toBe("exceeding");
    expect(hitMetric?.evaluation?.nextAction).toBe("sustain_check");
    expect(hitMetric?.evaluation?.coverage).toBe(1);
    expect(hitMetric?.evaluation?.freshnessOk).toBe(true);
    expect(hitCrew.goal?.progress).toBe(1);
    expect(hitCrew.goal?.status).toBe("exceeding");
    expect(hitCrew.goal?.nextAction).toBe("sustain_check");
  });

  it("rejects fabricated model readings, missing source observations, stale readings, and partial coverage", () => {
    const now = 1_765_900_000_000;
    const crew = makeSupportCrew();

    // 1. Fabricated reading with zero read tools
    const zeroToolSession = makeSupportSession({
      crewId: crew.id,
      nowMs: now,
      observedMinutes: 60,
      includeToolEvent: false,
    });
    const afterZeroTool = applyEmpiricalCrewMetrics(
      crew,
      [zeroToolSession],
      0.01,
      "Claimed 60m",
      undefined,
      "2026-12-16",
      0.01,
      now,
    );
    expect(afterZeroTool.responsibilities[0]?.metrics[0]?.status).toBe("unknown");
    expect(afterZeroTool.responsibilities[0]?.metrics[0]?.current).toBe("—");

    // 2. Fabricated number that contradicts the actual source tool result (tool said 240, model claimed 60)
    const contradictedSession = makeSupportSession({
      crewId: crew.id,
      nowMs: now,
      observedMinutes: 240,
      reportedMinutes: 60,
    });
    const afterContradicted = applyEmpiricalCrewMetrics(
      crew,
      [contradictedSession],
      0.01,
      "Model lied about 60m",
      undefined,
      "2026-12-16",
      0.01,
      now,
    );
    expect(afterContradicted.responsibilities[0]?.metrics[0]?.status).toBe("unknown");
    expect(afterContradicted.responsibilities[0]?.metrics[0]?.current).toBe("—");

    // 3. Missing configured source (only github.listIssues ran, never support.metrics)
    const wrongSourceSession = makeSupportSession({
      crewId: crew.id,
      nowMs: now,
      observedMinutes: 60,
      sourceTool: "github.listIssues",
    });
    const afterWrongSource = applyEmpiricalCrewMetrics(
      crew,
      [wrongSourceSession],
      0.01,
      "Wrong source",
      undefined,
      "2026-12-16",
      0.01,
      now,
    );
    expect(afterWrongSource.responsibilities[0]?.metrics[0]?.status).toBe("unknown");

    // 4. Stale reading (48 hours old > 24h maxAgeMs)
    const staleSession = makeSupportSession({
      crewId: crew.id,
      nowMs: now - 48 * 60 * 60 * 1000,
      observedMinutes: 60,
      measuredAtMs: now - 48 * 60 * 60 * 1000,
    });
    const afterStale = applyEmpiricalCrewMetrics(
      crew,
      [staleSession],
      0.01,
      "Stale reading",
      undefined,
      "2026-12-16",
      0.01,
      now,
    );
    expect(afterStale.responsibilities[0]?.metrics[0]?.status).toBe("stale");
    expect(afterStale.responsibilities[0]?.metrics[0]?.evaluation?.freshnessOk).toBe(false);
    expect(afterStale.goal?.progress).toBe(0);

    // 5. Partial coverage (40/120 = 33% < 80% minCoverage)
    const partialSession = makeSupportSession({
      crewId: crew.id,
      nowMs: now,
      observedMinutes: 60,
      sampleSize: 40,
      populationSize: 120,
    });
    const afterPartial = applyEmpiricalCrewMetrics(
      crew,
      [partialSession],
      0.01,
      "Partial coverage",
      undefined,
      "2026-12-16",
      0.01,
      now,
    );
    expect(afterPartial.responsibilities[0]?.metrics[0]?.status).toBe("unknown");
    expect(afterPartial.responsibilities[0]?.metrics[0]?.evaluation?.blocker).toContain(
      "Insufficient coverage",
    );
    expect(afterPartial.goal?.progress).toBe(0);
  });

  it("honors explicit primaryMetricId across reordered KPIs, rejects conflicting targets, and pauses on guardrail breach even on primary hit", async () => {
    const now = 1_765_900_000_000;
    const baseCrew = makeSupportCrew();
    const primaryMetric = baseCrew.responsibilities[0]?.metrics[0];
    if (!primaryMetric) {
      throw new Error("Expected primary metric");
    }

    // Reordered KPIs: unrelated metric placed FIRST, explicit primaryMetricId points to SECOND metric
    const unrelatedMetric: ResponsibilityMetric = {
      id: "m-secondary-volume",
      responsibilityId: "crew/support-ops/resp_1",
      label: "Tickets tagged",
      current: "—",
      target: "≥ 50",
      delta: "no runs yet",
      status: "unknown",
      direction: "higher_is_better",
      targetValue: 50,
    };
    const reorderedCrew: Crew = {
      ...baseCrew,
      responsibilities: [
        {
          id: "crew/support-ops/resp_1",
          title: "Inbound support responsiveness",
          outcome: "Median first response under 3 hours",
          deterministicRatio: 0,
          metrics: [unrelatedMetric, primaryMetric],
        },
      ],
      goal: {
        ...baseCrew.goal,
        headline: baseCrew.goal?.headline ?? "Keep median first response under 3 hours",
        kpiLabel: primaryMetric.label,
        primaryMetricId: "m-support-frt",
        currentLabel: "—",
        targetLabel: primaryMetric.target,
        progress: 0,
      },
    };
    expect(selectPrimaryMetric(reorderedCrew)?.id).toBe("m-support-frt");

    // Without primaryMetricId and without unique kpiLabel, never guess from array order
    const ambiguousCrew: Crew = {
      ...reorderedCrew,
      goal: {
        headline: "Ambiguous primary",
        kpiLabel: "Different label",
        currentLabel: "—",
        targetLabel: "100%",
        progress: 0,
      },
    };
    expect(selectPrimaryMetric(ambiguousCrew)).toBeUndefined();

    // Conflicting targets: target string says "< 60 min" while targetValue says 180 min
    const conflictingMetric: ResponsibilityMetric = {
      ...primaryMetric,
      target: "< 60 min",
      targetValue: 180,
      unit: "minutes",
    };
    const conflictEval = evaluateResponsibilityMetric(
      conflictingMetric,
      {
        reading: { value: 90, unit: "minutes", display: "90m", evidence: "test" },
      },
      now,
    );
    expect(conflictEval.status).toBe("unknown");
    expect(conflictEval.blocker).toContain("conflicting");

    // Guardrail breach despite primary target HIT (60m <= 180m, BUT reopen rate 18% > 10% guardrail!)
    const breachSession = makeSupportSession({
      crewId: reorderedCrew.id,
      nowMs: now,
      observedMinutes: 60,
      guardrailReadings: { "g-reopen-rate": 18 },
    });
    const breachedCrew = applyEmpiricalCrewMetrics(
      reorderedCrew,
      [breachSession],
      0.02,
      "Fast replies but reopens spiked",
      undefined,
      "2026-12-16",
      0.02,
      now,
    );
    expect(breachedCrew.goal?.status).toBe("breached");
    expect(breachedCrew.goal?.guardrailBreached).toBe(true);
    expect(breachedCrew.goal?.nextAction).toBe("pause_risky_action");
    expect(breachedCrew.goal?.progress).toBe(0);

    // GoalReconciler honors lower_is_better direction AND pauses on guardrailBreached
    const dir = mkdtempSync(join(tmpdir(), "horizon-phase4-reconciler-"));
    tempDirs.push(dir);
    const store = createRuntimeStore(join(dir, "runtime.json"));
    const dispatched: string[] = [];

    const lowerReconciler = createGoalReconciler({
      crewId: reorderedCrew.id,
      dailyBudgetUsd: 50,
      store,
      nowMs: () => now,
      async observeGoals() {
        return [
          {
            goalId: "m-support-frt",
            current: 240,
            target: 180,
            direction: "lower_is_better",
          },
        ];
      },
      async dispatchWork(dispatch) {
        dispatched.push(dispatch.goalId);
      },
    });
    const missTick = await lowerReconciler.tick();
    expect(missTick.status).toBe("dispatched");
    expect(dispatched).toEqual(["m-support-frt"]);

    const breachReconciler = createGoalReconciler({
      crewId: reorderedCrew.id,
      dailyBudgetUsd: 50,
      store,
      nowMs: () => now,
      async observeGoals() {
        return [
          {
            goalId: "m-support-frt",
            current: 60,
            target: 180,
            direction: "lower_is_better",
            guardrailBreached: true,
          },
        ];
      },
      async dispatchWork(dispatch) {
        dispatched.push(dispatch.goalId);
      },
    });
    const breachTick = await breachReconciler.tick();
    expect(breachTick.status).toBe("guardrail_paused");
    expect(dispatched).toEqual(["m-support-frt"]); // did NOT dispatch risky action
  });

  it("enforces launch definition validation and approval on POST /api/crews", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-phase4-launch-"));
    tempDirs.push(dir);
    const cp = createHorizonControlPlane({
      dataDir: dir,
      autoStartDaemon: false,
      allowLiveCli: false,
      skipCliProbes: true,
    });
    const baseUrl = await cp.listen(0, "127.0.0.1");
    const headers = {
      "content-type": "application/json",
      authorization: `Bearer ${cp.adminToken}`,
    };

    try {
      const initial = createInitialWorkbenchState();
      const baseCrew = makeSupportCrew();

      // 1. Reject unapproved launch
      const unapprovedRes = await fetch(`${baseUrl}/api/crews`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          crew: baseCrew,
          requireLaunchApproval: true,
          launchApproved: false,
        }),
      });
      expect(unapprovedRes.status).toBe(400);
      const unapprovedJson = (await unapprovedRes.json()) as { error?: string };
      expect(unapprovedJson.error).toBe("invalid_launch_definition");
      expect(cp.getState().crews.some((c) => c.id === baseCrew.id)).toBe(false);

      // 2. Reject pending launch check scenarios
      const pendingLaunch = launchCrew(initial, {
        crewId: "crew/pending-test",
        ownerId: "usr-1",
        name: "Pending Test",
        mode: "guarded",
        plan: {
          name: "Pending Test",
          domain: "account-management",
          goal: "Keep support response under 3 hours",
          kpis: [
            {
              label: "Median first response",
              target: "< 3 hours",
              direction: "lower_is_better",
              targetValue: 180,
              unit: "minutes",
            },
          ],
          sources: ["support.metrics"],
          trigger: { kind: "event", label: "Inbound ticket" },
          scripts: [],
          agents: [],
          guardrails: [],
          scenarios: [
            {
              id: "sc-1",
              account: "VIP Escalation",
              situation: "VIP waits 2h",
              action: "Escalate to Inbox",
              copy: "Waiting for approval",
              status: "pending",
            },
          ],
        },
      });
      const pendingCrew = pendingLaunch.crews.find((c) => c.id === "crew/pending-test");
      const pendingScenarios = pendingLaunch.refiningScenarios.filter(
        (s) => s.crewId === "crew/pending-test",
      );
      const pendingRes = await fetch(`${baseUrl}/api/crews`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          crew: pendingCrew,
          scenarios: pendingScenarios,
          requireLaunchApproval: true,
          launchApproved: true,
        }),
      });
      expect(pendingRes.status).toBe(400);

      // 3. Reject conflicting numeric target definition
      const conflictingCrew = makeSupportCrew({
        target: "< 60 min",
        targetValue: 180,
        unit: "minutes",
      });
      expect(validateCrewLaunchDefinition(conflictingCrew).ok).toBe(false);
      const conflictRes = await fetch(`${baseUrl}/api/crews`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          crew: conflictingCrew,
          requireLaunchApproval: true,
          launchApproved: true,
        }),
      });
      expect(conflictRes.status).toBe(400);

      // 4. Reject ambiguous non-numeric prose target when launch approval is required
      const ambiguousTargetCrew = makeSupportCrew({
        target: "improve significantly",
        targetValue: undefined,
        direction: undefined,
      });
      const ambiguousRes = await fetch(`${baseUrl}/api/crews`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          crew: ambiguousTargetCrew,
          requireLaunchApproval: true,
          launchApproved: true,
        }),
      });
      expect(ambiguousRes.status).toBe(400);

      // 5. Approve valid launch -> 201 + persisted
      const validRes = await fetch(`${baseUrl}/api/crews`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          crew: baseCrew,
          scenarios: pendingScenarios.map((s) => ({ ...s, status: "verified" })),
          requireLaunchApproval: true,
          launchApproved: true,
        }),
      });
      expect(validRes.status).toBe(201);
      expect(cp.getState().crews.some((c) => c.id === baseCrew.id)).toBe(true);
    } finally {
      await cp.close();
    }
  });
});
