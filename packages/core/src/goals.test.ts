import { expect, it } from "vitest";
import {
  type GoalProposal,
  type GoalSample,
  type GoalSource,
  evaluateGoal,
  goalHealth,
  parseGoalBudgetUsd,
  parseGoalProposal,
} from "./goals.js";

it("converts decimal allowances to exact microdollars without rounding or overflow", () => {
  expect(parseGoalBudgetUsd("1")).toBe(1_000_000);
  expect(parseGoalBudgetUsd("1.01")).toBe(1_010_000);
  expect(parseGoalBudgetUsd("9007199254.740991")).toBe(Number.MAX_SAFE_INTEGER);
  for (const input of ["", "0.99", "1.0000001", "NaN", "1e4", "-1", "9007199254.740992"]) {
    expect(parseGoalBudgetUsd(input)).toBeUndefined();
  }
});

const source: GoalSource = {
  id: "deliveries.v1",
  label: "Deliveries",
  metrics: {
    delay: { label: "Delay", unit: "min", direction: "lower", aggregate: "median" },
    complete: { label: "Completed", unit: "%", direction: "higher", aggregate: "mean" },
  },
};
const proposal: GoalProposal = {
  metric: "delay",
  target: 0,
  guard: "complete",
  guardTarget: 100,
  sampleSize: 2,
  intervalHours: 1,
  rationale: "Keep every delivery in the denominator.",
};
const now = 10_000_000;
function sample(id: number, delay = 0, complete = 100): GoalSample {
  return { id: String(id), label: "Delivery", at: now, values: { delay, complete } };
}
const reading = evaluateGoal(source, proposal, [sample(1), sample(2)]);

it("accepts a zero target and requires a bounded, distinct guard and sample", () => {
  expect(parseGoalProposal(source, proposal)).toEqual(proposal);
  for (const override of [
    { target: Number.NaN },
    { guard: "constructor" },
    { guard: proposal.metric },
    { guardTarget: Number.POSITIVE_INFINITY },
    { guardTarget: -1 },
    { guardTarget: 101 },
    { sampleSize: 1 },
    { sampleSize: 51 },
    { sampleSize: 2.5 },
    { intervalHours: 0 },
  ])
    expect(parseGoalProposal(source, { ...proposal, ...override })).toBeNull();
});

it("computes only the approved window from authoritative samples", () => {
  const samples = [10, 2, 1, 5].map((n, i) => sample(i, n, i === 0 ? 0 : 100));
  const evaluate = (sampleSize: number) =>
    evaluateGoal(source, { ...proposal, sampleSize }, samples);
  expect(evaluate(3).value).toBe(2);
  expect(evaluate(4)).toMatchObject({ value: 3.5, guardValue: 75 });
  expect(evaluate(2).evidence.map((e) => e.id)).toEqual(["0", "1"]);
});

it("requires a valid guard at every position in every supported window", () => {
  for (let n = 2; n <= 50; n++) {
    // Rotate 1…n and stretch the largest delay where it cannot move the median.
    const samples = Array.from({ length: n }, (_, i) => {
      const delay = 1 + ((i + Math.floor(n / 2)) % n);
      return sample(i, n > 2 && delay === n ? 100 : delay, i % 4 === 0 ? 0 : 100);
    });
    const median = (n + 1) / 2;
    const mean = ((n - Math.ceil(n / 4)) * 100) / n;
    const contract = { ...proposal, sampleSize: n, target: median, guardTarget: mean };
    const point = evaluateGoal(source, contract, samples);
    expect(point).toMatchObject({ value: median, guardValue: mean });
    expect(goalHealth(source, contract, point, now, now)).toBe("on_track");
    expect(goalHealth(source, { ...contract, target: median - 1 }, point, now, now)).toBe(
      "at_risk",
    );
    expect(goalHealth(source, { ...contract, guardTarget: mean + 1 }, point, now, now)).toBe(
      "guard_breached",
    );
    for (const [i, row] of samples.entries()) {
      const broken = samples.slice();
      for (const bad of [
        { ...row, values: { delay: 1 } },
        sample(i, 1, 101),
        sample((i + 1) % n),
      ]) {
        broken[i] = bad;
        const invalid = evaluateGoal(source, contract, broken);
        expect(invalid.guardValue).toBeNull();
        expect(goalHealth(source, contract, invalid, now, now)).toBe("unknown");
      }
    }
  }
});

it("does not infer zero from incomplete, duplicated or missing evidence", () => {
  const first = sample(1);
  for (const samples of [[], [first], [first, first]]) {
    expect(evaluateGoal(source, proposal, samples)).toMatchObject({
      value: null,
      guardValue: null,
    });
  }
  expect(
    evaluateGoal(source, proposal, [first, { ...sample(2), values: { delay: 0 } }]).guardValue,
  ).toBeNull();
});

it("respects both directions with guard breaches taking priority", () => {
  expect(goalHealth(source, proposal, reading, now, now)).toBe("on_track");
  expect(goalHealth(source, proposal, { ...reading, value: 1 }, now, now)).toBe("at_risk");
  expect(goalHealth(source, proposal, { ...reading, value: 1, guardValue: 99 }, now, now)).toBe(
    "guard_breached",
  );
  const higher = { ...proposal, metric: "complete", guard: "delay", guardTarget: 0, target: 100 };
  expect(
    goalHealth(source, higher, evaluateGoal(source, higher, [sample(1), sample(2)]), now, now),
  ).toBe("on_track");
});
it("rejects stale and future evidence", () => {
  expect(goalHealth(source, proposal, reading, now, now + 3_600_000)).toBe("unknown");
  expect(goalHealth(source, proposal, reading, now - 1, now)).toBe("unknown");
});
it.each([{ value: -1 }, { guardValue: 101 }, { guardValue: null }, { value: Number.NaN }])(
  "keeps invalid readings unknown %j",
  (partial) => {
    expect(goalHealth(source, proposal, { ...reading, ...partial }, now, now)).toBe("unknown");
  },
);
