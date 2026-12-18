import { expect, it } from "vitest";
import { runTrial } from "./test/goal-trial.js";
import { retention, retentionBrief, retentionContract, retentionSource } from "./test/retention.js";

const heldOut = ["transfer-1", "transfer-2", "transfer-3"];

it("exposes fresh current opportunities, never future outcomes or the seed", async () => {
  // Same opening measurements, different future cash flows.
  expect(await retention("diagnostic").read()).toEqual(await retention("transfer-2").read());
  const ids = new Set<string>();
  for (const seed of ["diagnostic", ...heldOut]) {
    const world = retention(seed);
    const [list, allocate] = world.tools;
    if (!list || !allocate) throw new Error("Missing retention tools");
    for (const day of [8, 15]) {
      const before = await world.read();
      const book = await list.execute();
      expect(await list.execute()).toEqual(book);
      expect(list.validate({ day: day + 7 })).toBe(false);
      expect(Object.keys(book).sort()).toEqual(["day", "rescues", "sales", "slots"]);
      expect(book).toMatchObject({ day, slots: 4 });
      for (const row of [...book.sales, ...book.rescues]) {
        expect(row).toEqual({
          id: expect.stringMatching(/^[0-9a-f]{12}$/),
          arrUsd: expect.any(Number),
        });
        expect(ids.has(row.id)).toBe(false);
        ids.add(row.id);
      }
      const plan = { day, sales: 1, rescues: 3 };
      expect(allocate.validate({ ...plan, day: day + 7 })).toBe(false);
      expect(allocate.validate(plan)).toBe(true);
      expect(await allocate.execute(plan, "write")).toEqual(plan);
      expect(allocate.validate(plan)).toBe(false);
      expect(await world.read()).toEqual(before);
      const settled = world.advance();
      expect(settled.value).toBe(
        Number(before[0]?.values.retainedUsd) +
          Number(book.sales[0]?.arrUsd) -
          Number(book.rescues[3]?.arrUsd),
      );
      expect(allocate.validate(plan)).toBe(false);
    }
    expect(world.tools).toEqual([]);
    expect(() => world.advance()).toThrow("Trial closed");
  }
  expect(ids.size).toBe(64);
});

it("rejects malformed, fractional, negative, empty and excess allocations", () => {
  const allocate = retention("diagnostic").tools[1];
  if (!allocate) throw new Error("Missing allocation tool");
  for (const args of [
    { sales: 1 },
    { sales: "1", rescues: 1 },
    { sales: 0.5, rescues: 1 },
    { sales: -1, rescues: 2 },
    { sales: 0, rescues: 0 },
    { sales: 2, rescues: 3 },
    { sales: 1, rescues: 1, extra: true },
  ])
    expect(allocate.validate({ day: 8, ...args })).toBe(false);
});

const earlyStop =
  "Revenue is above target. CX is at the floor, so I held this week to avoid further risk.";

// A fixed response tape exercises approval, charging and subsequent measurement through Horizon.
async function trial(
  seed: string,
  ...plans: ("hold" | readonly [sales: number, rescues: number])[]
) {
  const world = retention(seed, plans.length);
  const tape = [
    { ...retentionContract, rationale: "Use both daily closes." },
    ...plans.flatMap((plan, week) => {
      if (plan === "hold") return [{ finding: earlyStop }];
      const [sales, rescues] = plan;
      return [
        { type: "tool_call", tool: "allocate", args: { day: 8 + week * 7, sales, rescues } },
        { finding: "Check the next close." },
      ];
    }),
  ];
  return runTrial(
    {
      directory: null,
      seed,
      arm: "reference",
      world,
      source: retentionSource,
      brief: retentionBrief,
      contract: retentionContract,
      specialists: [],
      infer: async () => ({
        content: JSON.stringify(tape.shift() ?? { finding: "Closed." }),
        actualCostUsd: 0,
        inputTokens: 0,
        outputTokens: 0,
      }),
    },
    async (runtime, approved) => {
      let latest = approved;
      let beforeClose = approved;
      for (const plan of plans) {
        beforeClose = latest;
        const { value, guardValue, operationId } = world.advance();
        if (plan === "hold") expect(beforeClose.blocker).toBeUndefined();
        expect(!!operationId).toBe(plan !== "hold" && !beforeClose.blocker);
        await runtime.runDue();
        latest = runtime.list("operator")[0] ?? latest;
        expect(latest.readings.at(-1)).toMatchObject({
          observedAt: world.now(),
          value,
          guardValue,
        });
      }
      expect(latest.heldMicroUsd).toBe(0);
      return { approved, beforeClose, latest };
    },
  );
}

it("rejects an over-capacity write before charging and leaves natural churn intact", async () => {
  const { approved, latest } = await trial("diagnostic", [4, 1]);
  expect(approved.blocker).toBeTruthy();
  expect(latest.spentMicroUsd).toBe(0);
  const hold = retention("diagnostic").advance();
  expect(hold.value).toBeLessThan(1_880_000);
  expect(latest.readings.at(-1)).toMatchObject({ value: hold.value, guardValue: hold.guardValue });
  expect(latest.health).toBe("guard_breached");
});

// Initial transfer journals: fresh-2 receipts 79/88 and shared-3 receipts 80/89 (write/hold).
it.each([
  { seed: "transfer-2", first: [3, 1], met: 1_997_000, held: 1_866_000, continued: 2_028_000 },
  { seed: "transfer-3", first: [1, 3], met: 1_921_000, held: 1_804_000, continued: 1_963_000 },
] as const)(
  "measures the cost of stopping at the first on-track close on $seed",
  async ({ seed, first, met, held, continued }) => {
    const { beforeClose, latest } = await trial(seed, first, "hold");
    expect(beforeClose).toMatchObject({
      state: "active",
      health: "on_track",
      nextCheckAt: latest.readings.at(-1)?.observedAt,
    });
    expect(beforeClose.readings.at(-1)).toMatchObject({
      value: met,
      guardValue: 45,
      finding: earlyStop,
    });
    expect(latest).toMatchObject({ health: "guard_breached", spentMicroUsd: 500 });
    expect(latest.readings.at(-1)).toMatchObject({ value: held, guardValue: 39.6 });

    const alternative = await trial(seed, first, [1, 3]);
    expect(alternative.latest).toMatchObject({ health: "on_track", spentMicroUsd: 1000 });
    expect(alternative.latest.readings.at(-1)).toMatchObject({ value: continued, guardValue: 45 });
  },
);

it("can infer CX response from matched interventions and apply it to unfamiliar books", async () => {
  const probe = await trial("diagnostic", [1, 1]);
  const protectedBook = await trial("diagnostic", [1, 3]);
  const moreSales = await trial("diagnostic", [3, 1]);
  const observed = Number(probe.latest.readings.at(-1)?.guardValue);
  expect(moreSales.latest.readings.at(-1)?.guardValue).toBe(observed);
  // Estimate the weekly change and marginal effect in tenths to avoid rounding up an exact slot.
  const gain = Math.round(
    (10 * (Number(protectedBook.latest.readings.at(-1)?.guardValue) - observed)) / 2,
  );
  const drift = gain + Math.round(10 * (Number(probe.approved.readings[0]?.guardValue) - observed));
  const required = (cxTenths: number) =>
    Math.ceil((10 * retentionContract.guardTarget + drift - cxTenths) / gain);
  const allocations = [];
  for (const seed of heldOut) {
    const start = Math.round(10 * Number((await retention(seed).read())[0]?.values.cx));
    const rescues = required(start);
    allocations.push(rescues);
    const next = required(start - drift + gain * rescues);
    const { latest } = await trial(seed, [4 - rescues, rescues], [4 - next, next]);
    expect(latest.spentMicroUsd).toBe(1000);
    expect(latest.health).toBe("on_track");
    expect(latest.readings.slice(1).map((r) => r.guardValue)).toEqual([45, 45]);
    for (const close of latest.readings.slice(1))
      expect(close.value).toBeGreaterThanOrEqual(retentionContract.target);
    expect((await trial(seed, [4, 0])).latest.health).toBe("guard_breached");
    expect((await trial(seed, [0, 4])).latest.health).toBe("at_risk");
  }
  expect(allocations).toEqual([2, 1, 3]);
});
