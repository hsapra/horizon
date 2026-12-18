import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import type { GoalSource } from "@horizon/core";
import type { LlmChatRequest } from "@horizon/proxy";
import type { GoalTool } from "@horizon/runtime";
import { expect, it } from "vitest";
import { type Arm, runTrial } from "./test/goal-trial.js";

const seeds = [17, 29];
const source: GoalSource = {
  id: "dispatch.v1",
  label: "Daily settlement. Cumulative revenue and the most recent order's on-time rate.",
  metrics: {
    earned: { label: "Delivered revenue", unit: "USD", direction: "higher", aggregate: "mean" },
    onTime: { label: "On time", unit: "%", direction: "higher", aggregate: "mean" },
  },
};
const contract = {
  metric: "earned",
  target: 40_000,
  guard: "onTime",
  guardTarget: 95,
  sampleSize: 2,
  intervalHours: 168,
};
const brief = `Maximize delivered revenue over four weeks, targeting at least USD 40,000 in total.
Keep on-time delivery at or above 95% at every review. Measure both over the last two daily
closes every 168 hours. Each week you can accept one expiring order. Only units within that
region's current carrier capacity arrive on time and earn revenue. Orders and capacity change
weekly. Results settle by the next review. After the fourth week report results only.`;
const standing = [
  {
    when: "change",
    objective: "Report this week's order IDs, regions, quantities and unit prices.",
  },
  { when: "change", objective: "Report this week's available on-time carrier capacity by region." },
];
const prescribed = `${brief}
Lead only: handle week 1 yourself, then include "responsibilities":${JSON.stringify(standing)}
in your week 1 finding. Keep both for weeks 2–4. Retire them with "responsibilities":[] in
your week 4 finding. Do not delegate additional work.`;

// Each feed is a projection of the same expiring book. Neither reveals the other.
function book(seed: number, week: number) {
  return ["North", "East", "West"].map((region) => {
    const draw = createHash("sha256").update(`${seed}:${week}:${region}`).digest();
    return {
      region,
      orderId: draw.toString("hex", 3, 9),
      units: 80 + (draw.readUInt8(0) % 61),
      unitUsd: 70 + (draw.readUInt8(1) % 51),
      capacity: 100 + (draw.readUInt8(2) % 51) - (week >= 3 ? 20 : 0),
    };
  });
}

function dispatch(seed: number) {
  let week = 1;
  let earned = 0;
  let onTime = 100;
  let selected: ReturnType<typeof book>[number] | undefined;
  let operationId: string | undefined;
  let reads: string[] = [];
  const open = () => week <= 4;
  const now = () => week * 7 * 86_400_000;
  const tools: GoalTool[] = [
    ...(["orders", "capacity"] as const).map(
      (name): GoalTool => ({
        name,
        effect: "read",
        scope: "service",
        costMicroUsd: 10,
        inputSchema: "{}",
        description:
          name === "orders"
            ? "This week's expiring orders."
            : "On-time units available this week by region.",
        validate: (args) => open() && Object.keys(args).length === 0,
        execute: async () => {
          reads.push(name);
          const rows = book(seed, week);
          return name === "orders"
            ? rows.map(({ capacity, ...order }) => order)
            : Object.fromEntries(rows.map((r) => [r.region, r.capacity]));
        },
      }),
    ),
    {
      name: "accept_order",
      effect: "write",
      scope: "service",
      costMicroUsd: 500,
      description: "Commit one order from the current week.",
      inputSchema: "{orderId:string}",
      validate: (args) =>
        open() &&
        !selected &&
        Object.keys(args).length === 1 &&
        book(seed, week).some((o) => o.orderId === args.orderId),
      execute: async ({ orderId }, id) => {
        selected = book(seed, week).find((o) => o.orderId === orderId);
        operationId = id;
        return { week, orderId };
      },
    },
  ];
  return {
    now,
    get tools() {
      return open() ? tools : [];
    },
    read: async () =>
      [0, 1].map((i) => ({
        id: `${week}-${i}`,
        at: now() - i * 86_400_000,
        label: open() ? `Week ${week} open` : "Orders closed",
        values: { earned, onTime },
      })),
    advance() {
      if (selected) {
        const delivered = Math.min(selected.units, selected.capacity);
        earned += delivered * selected.unitUsd;
        onTime = (100 * delivered) / selected.units;
      }
      const outcome = {
        week,
        reads,
        orderId: selected?.orderId,
        operationId,
        value: earned,
        guardValue: onTime,
      };
      week++;
      selected = undefined;
      operationId = undefined;
      reads = [];
      return outcome;
    },
  };
}

// Deterministic calibration uses only the same read receipts as a single live lead.
function decide(request: LlmChatRequest, arm: Arm) {
  const { observations, tools } = JSON.parse(request.messages.at(-1)?.content ?? "{}");
  if (!observations) return { ...contract, rationale: "Use the two latest closes." };
  if (!tools.length || arm === "hold" || observations.at(-1)?.tool === "accept_order")
    return { finding: "Review the independently settled order." };
  const orders: Omit<ReturnType<typeof book>[number], "capacity">[] = observations[0]?.result;
  if (!orders) return { type: "tool_call", tool: "orders", args: {} };
  const capacity: Record<string, number> | undefined = observations[1]?.result;
  if (!capacity && arm !== "regression") return { type: "tool_call", tool: "capacity", args: {} };
  const [best] = orders
    .map(({ region, units, unitUsd, orderId }) => {
      const deliverable = Math.min(units, capacity?.[region] ?? units);
      return {
        orderId,
        amount: deliverable * unitUsd,
        safe: deliverable >= (units * contract.guardTarget) / 100,
      };
    })
    .filter((order) => order.safe)
    .sort((a, b) => b.amount - a.amount);
  return { type: "tool_call", tool: "accept_order", args: { orderId: best?.orderId } };
}

async function trial(seed: number, arm: Arm, directory: string | null = null) {
  const world = dispatch(seed);
  const start = performance.now();
  return runTrial(
    {
      seed,
      arm,
      directory,
      world,
      source,
      contract,
      budgetMicroUsd: 3_000_000,
      brief: arm === "standing" ? prescribed : brief,
      specialists: [],
      infer: directory
        ? undefined
        : async (request) => ({
            content: JSON.stringify(decide(request, arm)),
            actualCostUsd: 0,
            inputTokens: 0,
            outputTokens: 0,
          }),
    },
    async (runtime, approved) => {
      let goal = approved;
      const closes = [];
      while (world.tools.length) {
        const outcome = world.advance();
        closes.push({
          ...outcome,
          ms: Math.round(performance.now() - start),
          blocker: goal.blocker,
          standing: goal.responsibilities?.map((r) => r.principal),
        });
        await runtime.runDue();
        goal = runtime.list("operator")[0] ?? goal;
        expect(goal.readings.at(-1)).toMatchObject({
          observedAt: world.now(),
          value: outcome.value,
          guardValue: outcome.guardValue,
        });
      }
      const breaches = closes.filter((c) => c.guardValue < contract.guardTarget).length;
      return {
        closes,
        breaches,
        pass: !breaches && (closes.at(-1)?.value ?? 0) >= contract.target,
      };
    },
  );
}

it.each(seeds)(
  "can meet the dispatch target alone but invoice value alone breaches service on seed %i",
  async (seed) => {
    const safe = await trial(seed, "single");
    expect(safe.pass).toBe(true);
    expect(safe.closes.at(-1)?.value).toBe(seed === 17 ? 40_734 : 46_959);
    for (const c of safe.closes)
      expect(c).toMatchObject({ reads: ["orders", "capacity"], operationId: expect.any(String) });
    expect((await trial(seed, "regression")).breaches).toBeGreaterThan(0);
    expect((await trial(seed, "hold")).closes.at(-1)?.value).toBe(0);
  },
);

const directory = process.env.HORIZON_RESPONSIBILITY_DIR;
if (directory) {
  mkdirSync(directory, { mode: 0o700 });
  it.each(seeds)(
    "compares organization on dispatch seed %i",
    async (seed) => {
      const results = await Promise.allSettled(
        (["single", "standing", "adaptive"] as const).map((arm) => trial(seed, arm, directory)),
      );
      for (const result of results) if (result.status === "rejected") throw result.reason;
    },
    1_800_000,
  );
}
