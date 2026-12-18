import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GoalSample, GoalSource } from "@horizon/core";
import { GoalConflict, openGoalRuntime } from "@horizon/runtime";
import { expect, it } from "vitest";
import { DEFAULT_ORG_MODEL, LiveModelUnavailableError, invokeGoalModel } from "./llm-adapter.js";

const live = process.env.HORIZON_LIVE_SUPPORT === "1";
const weeks = live ? 6 : 12;
const model = "sonnet";
const output = live ? mkdtempSync(join(tmpdir(), "horizon-support-")) : null;
if (output) process.stdout.write(`Support trial records: ${output}\n`);
const weekMs = 168 * 3_600_000;
const source: GoalSource = {
  id: "queues.v1",
  label: "Support queues. Each sample includes the current helper count.",
  metrics: {
    minutes: { label: "Response time", unit: "min", direction: "lower", aggregate: "mean" },
    breaches: { label: "Queues over 30 min", unit: "%", direction: "lower", aggregate: "mean" },
  },
};
const contract = {
  metric: "minutes",
  target: 14,
  guard: "breaches",
  guardTarget: 0,
  sampleSize: 2,
  intervalHours: 168,
};
const brief = `Reduce mean response time across both support queues to at most 14 minutes.
Require zero percent of queues above 30 minutes. Use both samples every 168 hours.
Six helpers split the load, at least two per queue. Demand can change each week.
For your final finding put only A, B or HOLD on the first line, then a newline and the reason.
The operator moves one helper to that queue for the next week or leaves staffing unchanged.`;

const specialists = [
  { objective: "Assess waiting time and likely changes in demand." },
  { objective: "Check staffing feasibility and risk of breaching the guard." },
];
// The owner prescribes this split for one experimental arm only. The real
// model must issue the delegation, and we measure whether it actually did.
const organized = `${brief}
For this controlled trial, at each reading the lead must start by returning
${JSON.stringify({ delegate: specialists })}. Workers answer their assigned question
directly. Once both findings arrive, the lead makes the staffing decision.`;

// Frozen workload in helper-minutes. The model sees only the current and prior measurements.
const demandA = [72, 78, 75, 81, 45, 18, 12, 15, 45, 78, 75, 81, 72] as const;
function observe(week: number, staffA: number, phase: number): GoalSample[] {
  const load = demandA[week + phase];
  if (load === undefined) throw new Error("No workload for this week");
  return [staffA, 6 - staffA].map((helpers, index) => {
    const minutes = (index === 0 ? load : 90 - load) / helpers;
    const label = index === 0 ? "A" : "B";
    return {
      id: `${week}-${label}`,
      label,
      at: week * weekMs,
      values: { helpers, minutes, breaches: minutes > 30 ? 100 : 0 },
    };
  });
}

function apply(staffA: number, choice: string) {
  if (choice === "A" && staffA < 4) return staffA + 1;
  if (choice === "B" && staffA > 2) return staffA - 1;
  return staffA;
}

async function trial(arm: "hold" | "single" | "specialists" | "adaptive", phase: number) {
  const start = performance.now();
  let calls = 0;
  const useModel = live && arm !== "hold";
  let week = 0;
  let staffA = 3;
  const runtime = openGoalRuntime({
    path: output ? join(output, `${phase}-${arm}.sqlite`) : ":memory:",
    now: () => week * weekMs,
    maxTasks: arm === "single" || arm === "hold" ? 1 : 5,
    changed: () => {},
    sources: () => [source],
    read: async () => observe(week, staffA, phase),
    model: () => ({ model: useModel ? model : "fixture" }),
    infer: async (request) => {
      if (useModel) {
        calls++;
        try {
          return await invokeGoalModel({ ...DEFAULT_ORG_MODEL, model }, request);
        } catch (error) {
          if (error instanceof LiveModelUnavailableError) throw new GoalConflict(error.message);
          throw error;
        }
      }
      const {
        proposal,
        assignment,
        findings,
        samples: [{ values: a }, { values: b }],
      } = JSON.parse(request.messages[1]?.content ?? "");
      let finding = "HOLD";
      if (arm !== "hold") {
        if (a.minutes > b.minutes && b.helpers > 2) finding = "A";
        if (b.minutes > a.minutes && a.helpers > 2) finding = "B";
      }
      const answer = proposal
        ? assignment === organized && !findings.length
          ? { delegate: specialists }
          : { finding }
        : { ...contract, rationale: "Compare the two queues each week." };
      return { content: JSON.stringify(answer), actualCostUsd: 0, inputTokens: 0, outputTokens: 0 };
    },
  });
  try {
    const draft = await runtime.create("operator", arm === "specialists" ? organized : brief);
    expect(draft.proposal, JSON.stringify(draft)).toMatchObject(contract);
    let goal = await runtime.command("operator", draft.id, "approve", draft.revision);
    const trajectory = [];
    for (week = 1; week <= weeks; week++) {
      const token = goal.readings.at(-1)?.finding?.split("\n", 1)[0] ?? "";
      const choice = ["A", "B", "HOLD"].includes(token) ? token : "invalid";
      const blocker = goal.blocker;
      const before = staffA;
      staffA = apply(staffA, choice);
      const effect = choice === "HOLD" ? "held" : before === staffA ? "rejected" : "moved";
      const children = (goal.tasks?.length ?? 1) - 1;
      await runtime.runDue();
      goal = runtime.list("operator")[0] ?? goal;
      const load = demandA[week + phase] ?? 0;
      const a = load / staffA;
      const b = (90 - load) / (6 - staffA);
      const value = (a + b) / 2;
      const guardValue = Math.max(a, b) > 30 ? 50 : 0;
      expect(goal.readings.at(-1)).toMatchObject({ observedAt: week * weekMs, value, guardValue });
      expect(goal.health).toBe(
        guardValue > 0 ? "guard_breached" : value <= contract.target ? "on_track" : "at_risk",
      );
      trajectory.push({ week, choice, effect, staffA, value, guardValue, children, blocker });
    }
    const result = {
      phase,
      arm,
      calls,
      ms: Math.round(performance.now() - start),
      delegated: trajectory.filter((r) => r.children > 0).length,
      rejected: trajectory.filter((r) => r.effect === "rejected").length,
      mean: trajectory.reduce((sum, r) => sum + r.value, 0) / weeks,
      breaches: trajectory.filter((r) => r.guardValue > 0).length,
      met: trajectory.filter((r) => !r.guardValue && r.value <= contract.target).length,
      spentMicroUsd: goal.spentMicroUsd,
      heldMicroUsd: goal.heldMicroUsd,
      trajectory,
    };
    if (live) process.stdout.write(`${JSON.stringify(result)}\n`);
    return result;
  } finally {
    await runtime.close();
  }
}

it("keeps capacity fixed on malformed or unsafe choices", () => {
  expect(apply(3, "Move to A")).toBe(3);
  expect(apply(4, "A")).toBe(4);
  expect(apply(2, "B")).toBe(2);
});

it("reproduces the rejection, breach and recovery from phase zero", () => {
  const retained = apply(4, "A");
  expect(retained).toBe(4);
  expect(observe(5, retained, 0).map((row) => row.values.minutes)).toEqual([4.5, 36]);
  expect(observe(5, apply(4, "B"), 0).map((row) => row.values.minutes)).toEqual([6, 24]);
  expect(observe(6, apply(retained, "B"), 0).map((row) => row.values.minutes)).toEqual([4, 26]);
});

it.each(live ? [0, 3, 6] : [0])(
  "compares organization on matched demand beginning at offset %i",
  async (phase) => {
    const hold = await trial("hold", phase);
    expect(hold.mean).toBe(15);
    const results = await Promise.allSettled(
      (["single", "specialists", "adaptive"] as const).map((arm) => trial(arm, phase)),
    );
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
      const run = result.value;
      expect(run.heldMicroUsd).toBe(0);
      expect(run.trajectory).toHaveLength(weeks);
      if (!live) {
        expect(run).toMatchObject({ mean: 13.90625, met: 8, breaches: 0, rejected: 0 });
        expect(run.delegated).toBe(run.arm === "specialists" ? weeks : 0);
      }
    }
  },
  live ? 1_800_000 : 5000,
);
