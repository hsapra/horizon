import type { ReplayVerdict } from "@horizon/core";
import { describe, expect, it } from "vitest";
import { formatTrajectorySummary } from "./HowItRunsTab";

function makeVerdict(trajectorySummary?: ReplayVerdict["trajectorySummary"]): ReplayVerdict {
  return {
    proposalId: "meta_1",
    configVersion: "v1.0.1",
    runsPerCase: 1,
    cases: [],
    targetPassRate: 1,
    guardPassRate: 1,
    controlGuardPassRate: 1,
    avgPrimaryScore: 0.9,
    controlAvgPrimaryScore: 0.8,
    avgCostUsd: 0.002,
    controlAvgCostUsd: 0.01,
    maxCounterMetric: 0,
    inferredFieldRatio: 0,
    ...(trajectorySummary ? { trajectorySummary } : {}),
  };
}

describe("HowItRunsTab formatTrajectorySummary", () => {
  it("returns null when trajectorySummary is absent or single-cycle 0-day", () => {
    expect(formatTrajectorySummary(undefined)).toBeNull();
    expect(formatTrajectorySummary(makeVerdict())).toBeNull();
    expect(
      formatTrajectorySummary(
        makeVerdict({
          simulatedDays: 0,
          totalCycles: 1,
          clockJumps: 0,
          scheduledEventsFired: 0,
          programRunsAtZeroCost: 0,
        }),
      ),
    ).toBeNull();
  });

  it("formats multi-day trajectory metrics concisely with singular/plural grammar", () => {
    expect(
      formatTrajectorySummary(
        makeVerdict({
          simulatedDays: 2.5,
          totalCycles: 3,
          clockJumps: 2,
          scheduledEventsFired: 2,
          programRunsAtZeroCost: 1,
        }),
      ),
    ).toBe("Simulated 2.5d · 3 cycles · 2 world events · 1 $0 program run");

    expect(
      formatTrajectorySummary(
        makeVerdict({
          simulatedDays: 2,
          totalCycles: 3,
          clockJumps: 2,
          scheduledEventsFired: 1,
          programRunsAtZeroCost: 3,
        }),
      ),
    ).toBe("Simulated 2d · 3 cycles · 1 world event · 3 $0 program runs");
  });
});
