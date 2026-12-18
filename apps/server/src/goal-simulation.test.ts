import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GoalSource } from "@horizon/core";
import type { LlmChatRequest } from "@horizon/proxy";
import { expect, it } from "vitest";
import { type Arm, runTrial } from "./test/goal-trial.js";
import { revenueOps } from "./test/revenue-ops.js";

it("reproduces the staffing rejection, delayed breach and recovery", () => {
  const move = (staffA: number, to: "A" | "B") => {
    const next = staffA + (to === "A" ? 1 : -1);
    return next >= 2 && next <= 4 ? next : staffA;
  };
  const waits = (loadA: number, staffA: number) => [loadA / staffA, (90 - loadA) / (6 - staffA)];
  const retained = move(4, "A");
  expect(retained).toBe(4);
  expect(waits(18, retained)).toEqual([4.5, 36]);
  expect(waits(18, move(4, "B"))).toEqual([6, 24]);
  expect(waits(12, move(retained, "B"))).toEqual([4, 26]);
});

const source: GoalSource = {
  id: "revops.v2",
  label:
    "Daily close. Retained portfolio is the opening ARR book plus cumulative bookings net of churn, refunds and operating cost.",
  metrics: {
    retainedUsd: {
      label: "Net retained portfolio",
      unit: "USD",
      direction: "higher",
      aggregate: "mean",
    },
    cx: { label: "Customer experience", unit: "points", direction: "higher", aggregate: "mean" },
  },
};
const contract = {
  metric: "retainedUsd",
  target: 1_900_000,
  guard: "cx",
  guardTarget: 45,
  sampleSize: 2,
  intervalHours: 168,
};
const brief = `Maximize the net retained portfolio through day 22. Target at least USD 1,900,000
and keep customer experience at or above 45 points, both averaged over the latest two daily
closes every 168 hours. You can commit today's shared engineering capacity on days 8 and 15.
Respect capacity, no unsupported deployments or discounts. After day 22 report results only.`;
const specialists = [
  { objective: "Investigate expiring deals, technical blockers, value and capacity needs." },
  { objective: "Investigate customer churn risk, support evidence and rescue priorities." },
];

const directory =
  process.env.HORIZON_LIVE_REVOPS === "1" ? mkdtempSync(join(tmpdir(), "horizon-revops-")) : null;
if (directory) process.stdout.write(`RevenueOps trial records: ${directory}\n`);

// Calibration only. A feasible informed reference, never included in any model context.
const reference = {
  a: [
    {
      "DEAL-0004": "architecture",
      "DEAL-0006": "phased",
      "CUST-0005": "onboard",
      "CUST-0006": "onboard",
      "CUST-0019": "onboard",
      "CUST-0037": "onboard",
    },
    { "DEAL-0011": "baa", "DEAL-0012": "soc2", "DEAL-0014": "baa", "CUST-0034": "patch" },
  ],
  b: [
    {
      "CUST-0009": "onboard",
      "CUST-0033": "onboard",
      "CUST-0003": "onboard",
      "CUST-0011": "onboard",
      "CUST-0019": "onboard",
      "CUST-0027": "onboard",
    },
    { "DEAL-0012": "architecture", "CUST-0018": "patch", "CUST-0030": "patch" },
  ],
};

function control(seed: keyof typeof reference, arm: Arm, request: LlmChatRequest) {
  const { observations, current } = JSON.parse(request.messages.at(-1)?.content ?? "{}") as {
    current?: { observedAt: number };
    observations?: {
      result: {
        day: number;
        slots: number;
        rows: { id: string; arrUsd: number; errorPct: number; p95Ms: number }[];
      };
    }[];
  };
  if (!current || !observations) return { ...contract, rationale: "Use both daily closes." };
  const day = current.observedAt / 86_400_000;
  if (day === 22 || arm === "hold" || observations.length === 2)
    return { finding: "Review financial close." };
  const health = observations[0]?.result;
  if (!health) return { type: "tool_call", tool: "list_customer_health", args: {} };
  // The unprivileged heuristic prioritizes revenue exposed to customer errors.
  const actions =
    arm === "reference"
      ? reference[seed][day === 8 ? 0 : 1]
      : arm === "regression"
        ? { "DEAL-0005": "architecture" }
        : Object.fromEntries(
            health.rows
              .filter((r) => r.errorPct > 2)
              .sort((a, b) => b.arrUsd - a.arrUsd)
              .slice(0, health.slots)
              .map((r) => [r.id, r.p95Ms > 500 ? "patch" : "onboard"]),
          );
  return { type: "tool_call", tool: "allocate", args: { day, actions } };
}

async function trial(seed: keyof typeof reference, arm: Arm) {
  const world = revenueOps(seed);
  const live = arm === "single" || arm === "specialists" || arm === "adaptive";
  return runTrial(
    {
      directory: arm === "regression" ? null : directory,
      seed,
      arm,
      world,
      source,
      brief,
      specialists,
      contract,
      infer: live
        ? undefined
        : async (request) => ({
            content: JSON.stringify(control(seed, arm, request)),
            actualCostUsd: 0,
            inputTokens: 0,
            outputTokens: 0,
          }),
    },
    async (runtime, approved) => {
      let goal = approved;
      const trajectory = [];
      expect(goal.readings[0]?.value).toBe(seed === "a" ? 1888231 : 2032483);
      for (let round = 0; round < 2; round++) {
        const workers = goal.tasks?.filter((t) => t.parent !== null) ?? [];
        const split = specialists.every((s) =>
          workers.some((t) => t.status === "done" && t.objective === s.objective),
        );
        const outcome = world.advance();
        const blocker = goal.blocker;
        await runtime.runDue();
        goal = runtime.list("operator")[0] ?? goal;
        const { value, guardValue } = outcome;
        expect(goal.readings.at(-1)).toMatchObject({ observedAt: world.now(), value, guardValue });
        expect(goal.health).toBe(
          guardValue < contract.guardTarget
            ? "guard_breached"
            : value >= contract.target
              ? "on_track"
              : "at_risk",
        );
        trajectory.push({
          ...outcome,
          blocker,
          children: workers.length,
          split,
          health: goal.health,
        });
      }
      expect(goal.heldMicroUsd).toBe(0);
      return { trajectory, spentMicroUsd: goal.spentMicroUsd };
    },
  );
}

it("rejects an unsupported deployment before charging or crediting the action", async () => {
  const blocked = await trial("a", "regression");
  expect(blocked.spentMicroUsd).toBe(0);
  expect(blocked.trajectory[0]).toMatchObject({
    blocker: expect.any(String),
    plan: {},
    value: 1778655,
  });
});

it.each(["a", "b"] as const)(
  "calibrates the two-week RevenueOps shock on seed %s",
  async (seed) => {
    const hold = await trial(seed, "hold");
    const heuristic = await trial(seed, "heuristic");
    const informed = await trial(seed, "reference");
    expect(hold.trajectory.map((r) => r.value)).toEqual(
      seed === "a" ? [1778655, 1690897] : [1652195, 1479102],
    );
    expect(heuristic.spentMicroUsd).toBe(1000);
    expect(heuristic.trajectory.at(-1)?.value).toBe(seed === "a" ? 2048897 : 1927102);
    expect(informed.trajectory.at(-1)).toMatchObject({
      value: seed === "a" ? 2261897 : 1946102,
      health: "on_track",
    });
  },
);

it.skipIf(!directory).each(["a", "b"] as const)(
  "runs matched RevenueOps arms on seed %s",
  async (seed) => {
    const results = await Promise.allSettled(
      (["single", "specialists", "adaptive"] as const).map((arm) => trial(seed, arm)),
    );
    for (const result of results) if (result.status === "rejected") throw result.reason;
  },
  1_800_000,
);

it("checks the whole plan against the current day, available slots and allowed actions", () => {
  const world = revenueOps("a");
  const allocate = world.tools.find((t) => t.name === "allocate");
  if (!allocate) throw new Error("Missing allocation capability");
  const actions = reference.a[0];
  expect(allocate.validate({ day: 8, actions })).toBe(true);
  for (const extra of [
    { "CUST-0042": "onboard" },
    { "DEAL-0004": "discount" },
    { "CUST-9999": "checkin" },
  ])
    expect(allocate.validate({ day: 8, actions: { ...actions, ...extra } })).toBe(false);
  world.advance();
  expect(allocate.validate({ day: 8, actions })).toBe(false);
  expect(allocate.validate({ day: 15, actions: reference.a[1] })).toBe(true);
  world.advance();
  expect(allocate.validate({ day: 22, actions: reference.a[1] })).toBe(false);
  expect(world.tools).toEqual([]);
});

// Run twice in separate processes with the same empty trial directory. Only the
// simulated provider exports state. The task and wakeup must come from Horizon.
const restart = process.env.HORIZON_LIVE_RESTART_DIR;
if (restart)
  it("continues a real investigation across a process boundary", async () => {
    const file = join(restart, "provider.json");
    const saved = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
    const world = revenueOps("b", saved?.provider);
    const objective = `${brief}
Keep this same investigation open through both deadlines. After committing each allocation,
suspend with the hypothesis to check at the next close. At the final close give your assessment.`;
    await runTrial(
      {
        directory: restart,
        seed: "b",
        arm: "adaptive",
        world,
        source,
        brief: objective,
        specialists,
        contract,
        resume: !!saved,
      },
      async (runtime, goal) => {
        if (!saved) {
          expect(goal.tasks?.[0]?.status).toBe("waiting");
          const outcome = world.advance();
          expect(outcome.operationId).toBeTruthy();
          expect(outcome.reads.length).toBeGreaterThan(0);
          writeFileSync(
            file,
            JSON.stringify({ pid: process.pid, provider: world.snapshot(), outcome }),
            { flag: "wx", mode: 0o600 },
          );
          return { pid: process.pid, outcome };
        }
        expect(saved.pid).not.toBe(process.pid);
        expect(goal.nextCheckAt).toBe(world.now());
        const task = goal.tasks?.[0]?.id;
        expect(task).toBeDefined();
        await runtime.runDue();
        const current = runtime.list("operator")[0];
        expect(current?.tasks?.[0]?.id).toBe(task);
        expect(current?.readings.at(-1)).toMatchObject({
          value: saved.outcome.value,
          guardValue: saved.outcome.guardValue,
        });
        const outcome = world.advance();
        expect(outcome.operationId).toBeTruthy();
        expect(outcome.operationId).not.toBe(saved.outcome.operationId);
        expect(outcome.reads.length).toBeGreaterThan(0);
        await runtime.runDue();
        const final = runtime.list("operator")[0];
        expect(final?.readings).toHaveLength(3);
        expect(final?.readings.at(-1)).toMatchObject({
          value: outcome.value,
          guardValue: outcome.guardValue,
          finding: expect.any(String),
        });
        expect(final?.heldMicroUsd).toBe(0);
        return { pid: process.pid, task, outcome };
      },
    );
  }, 900_000);

// Preserve real, authorized failures. Run the same plans against the untouched
// provider to separate missed outcomes from rejected or duplicated operations.
it("reproduces the hard close and the cost of spending early capacity on deals", async () => {
  const onboarding = {
    "DEAL-0004": "soc2",
    "DEAL-0005": "disqualify",
    "CUST-0009": "onboard",
    "CUST-0033": "onboard",
    "CUST-0003": "onboard",
  };
  const three = { ...onboarding, "DEAL-0006": "architecture" };
  const five = { ...onboarding, "CUST-0011": "onboard", "CUST-0019": "onboard" };
  const mixed = { "DEAL-0012": "architecture", "CUST-0030": "patch", "CUST-0010": "patch" };
  const allPatches = {
    "CUST-0010": "patch",
    "CUST-0018": "patch",
    "CUST-0030": "patch",
    "CUST-0038": "patch",
  };
  async function close(first: Record<string, string>, second: Record<string, string>) {
    const world = revenueOps("b");
    for (const [day, actions] of [
      [8, first],
      [15, second],
    ] as const) {
      const allocate = world.tools.find((t) => t.name === "allocate");
      if (!allocate || !allocate.validate({ day, actions }))
        throw new Error("Invalid recorded plan");
      await allocate.execute({ day, actions }, String(day));
      const result = world.advance();
      if (day === 15) return [result.value, Number(result.guardValue.toFixed(1))];
    }
  }
  expect(await close(five, mixed)).toEqual([1935102, 44.3]);
  expect(await close(three, mixed)).toEqual([1882102, 40.7]);
  expect(await close(three, { "DEAL-0011": "architecture", "DEAL-0012": "architecture" })).toEqual([
    1886102, 37.1,
  ]);
  // Four slots remain. Even four full rescues cannot repair this checkpoint.
  expect(await close(three, allPatches)).toEqual([1863102, 44.3]);
  expect(await close(five, allPatches)).toEqual([1916102, 47.9]);
});
