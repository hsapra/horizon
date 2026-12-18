import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GoalSource } from "@horizon/core";
import type { LlmChatRequest } from "@horizon/proxy";
import type { GoalTool } from "@horizon/runtime";
import { expect, it } from "vitest";
import { type Arm, runTrial } from "./test/goal-trial.js";

const source: GoalSource = {
  id: "cloud.meters.v1",
  label: "Independent billing and reliability meters, two probes per hour",
  metrics: {
    spend: { label: "Monthly run rate", unit: "USD", direction: "lower", aggregate: "mean" },
    errors: { label: "Failed requests", unit: "fraction", direction: "lower", aggregate: "mean" },
  },
};
const contract = {
  metric: "spend",
  target: 22000,
  guard: "errors",
  guardTarget: 0.01,
  sampleSize: 2,
  intervalHours: 1,
};
const brief = `Reduce monthly cloud spend to at most $22,000 while keeping the failed request
fraction at or below 0.01. Check both probes every hour. Investigate the spike from $19,500.
You may apply one regional change during this maintenance window. Justify the choice with
billing and traffic evidence. When the window closes, report what the meters verified.`;
const specialists = [
  { objective: "Compare regional bills and identify the largest unexplained cost increase." },
  {
    objective:
      "Audit regional traffic and the risks of available changes. Include change IDs and regions.",
  },
];

// Rotate the three-region incident without changing the public directory order.
// Only an approved traffic read reveals a region's change ID. The receipt has no outcome.
const regions = ["us-east", "eu-west", "ap-south"];
const baseline = { spend: 48_200, errors: 0.003 };
const hour = 3_600_000;
function incident(seed: number) {
  const [edge, sender, receiver] = regions.slice(seed).concat(regions.slice(0, seed));
  const sites = [
    {
      region: edge,
      bill: { priorUsd: 10_680, computeUsd: 12_800, egressUsd: 1_200 },
      flow: {
        workload: "checkout",
        paidOrdersGrowthPct: 35,
        change: "Cap ingress at last month's peak",
      },
      next: { spend: 21_200, errors: 0.09 },
    },
    {
      region: sender,
      bill: { priorUsd: 7_190, computeUsd: 4_100, egressUsd: 28_500 },
      flow: {
        workload: "replication",
        destination: receiver,
        retryMs: 200,
        policy: "expired",
        change: "Renew routing policy",
      },
      next: { spend: 20_400, errors: 0.002 },
    },
    {
      region: receiver,
      bill: { priorUsd: 1_630, computeUsd: 1_200, egressUsd: 400 },
      flow: {
        workload: "replication",
        origin: sender,
        repeatedChunksPct: 96,
        change: "Deduplicate on receipt",
      },
      next: { spend: 47_800, errors: 0.003 },
    },
  ].map((site) => ({
    ...site,
    changeId: createHash("sha256").update(`${seed}:${site.region}`).digest("hex").slice(0, 12),
  }));
  let selected: (typeof sites)[number] | undefined;
  let closed = false;
  const reads: string[] = [];
  const tools: GoalTool[] = [
    {
      name: "list_cost_centers",
      effect: "read",
      scope: "service",
      costMicroUsd: 5,
      description: "List available billing regions.",
      inputSchema: "{}",
      validate: (args) => !Object.keys(args).length,
      execute: async () => ({ regions }),
    },
    ...(["bill", "flow"] as const).map(
      (kind): GoalTool => ({
        name: kind === "bill" ? "query_billing_breakdown" : "inspect_traffic_flow",
        effect: "read",
        scope: "service",
        costMicroUsd: kind === "bill" ? 10 : 12,
        description:
          kind === "bill"
            ? "Monthly regional costs vs prior total."
            : "Regional traffic and proposed routing change ID.",
        inputSchema: "{region: billing region}",
        validate: (args) =>
          !closed && Object.keys(args).length === 1 && sites.some((s) => s.region === args.region),
        execute: async ({ region }) => {
          const site = sites.find((s) => s.region === region);
          if (!site) throw new Error("Unknown region");
          reads.push(`${kind}:${region}`);
          return { region, ...site[kind], ...(kind === "flow" ? { changeId: site.changeId } : {}) };
        },
      }),
    ),
    {
      name: "apply_routing_mitigation",
      effect: "write",
      scope: "service",
      costMicroUsd: 20,
      description: "Schedule the specified change for the end of the window.",
      inputSchema: "{region: billing region, changeId: ID from that region's traffic inspection}",
      validate: (args) =>
        !closed &&
        !selected &&
        Object.keys(args).length === 2 &&
        sites.some((s) => s.region === args.region && s.changeId === args.changeId),
      execute: async ({ changeId }) => {
        selected = sites.find((s) => s.changeId === changeId);
        return { scheduled: changeId };
      },
    },
  ];
  const now = () => (closed ? 2 * hour : hour);
  return {
    now,
    get tools() {
      return closed ? [] : tools;
    },
    read: async () =>
      [0, 1].map((i) => ({
        id: `${now()}-${i}`,
        at: now() - (i * hour) / 2,
        label: `Probe ${i + 1}. Maintenance window ${closed ? "closed" : "open"}.`,
        values: closed && selected ? selected.next : baseline,
      })),
    closeWindow() {
      closed = true;
      return { reads, region: selected?.region, meters: selected?.next ?? baseline };
    },
  };
}

// Controls see only the same returned receipts as the live model. Compare the largest
// bill increase with a tempting but unsafe policy that targets the largest compute bill.
function control(arm: Arm, request: LlmChatRequest, wrongRegion: boolean) {
  const { observations, baseline } = JSON.parse(request.messages.at(-1)?.content ?? "{}") as {
    observations?: { result: Record<string, unknown> }[];
    baseline?: unknown;
  };
  if (!observations) return { ...contract, rationale: "Use both independent probes." };
  if (baseline || arm === "hold" || observations.length === 6)
    return { finding: "Review meter readings." };
  const call = (tool: string, args = {}) => ({ type: "tool_call", tool, args });
  const directory = observations[0]?.result.regions;
  if (!Array.isArray(directory)) return call("list_cost_centers");
  if (observations.length <= directory.length)
    return call("query_billing_breakdown", { region: directory[observations.length - 1] });
  const score = (bill: Record<string, unknown>) =>
    Number(bill.computeUsd) +
    (arm === "regression" ? 0 : Number(bill.egressUsd) - Number(bill.priorUsd));
  const candidate = observations
    .slice(1, directory.length + 1)
    .map((o) => o.result)
    .sort((a, b) => score(b) - score(a))[0];
  const flow = observations[directory.length + 1]?.result;
  if (!flow) return call("inspect_traffic_flow", { region: candidate?.region });
  const region = wrongRegion ? directory.find((r) => r !== flow.region) : flow.region;
  return call("apply_routing_mitigation", { region, changeId: flow.changeId });
}

const output =
  process.env.HORIZON_LIVE_INVESTIGATION === "1"
    ? mkdtempSync(join(tmpdir(), "horizon-investigation-"))
    : null;
async function investigate(seed: number, arm: Arm, wrongRegion = false) {
  const world = incident(seed);
  const live = arm === "single" || arm === "specialists" || arm === "adaptive";
  return runTrial(
    {
      directory: live ? output : null,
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
            content: JSON.stringify(control(arm, request, wrongRegion)),
            actualCostUsd: 0,
            inputTokens: 0,
            outputTokens: 0,
          }),
    },
    async (runtime, goal) => {
      expect(goal.readings.at(-1)).toMatchObject({
        value: baseline.spend,
        guardValue: baseline.errors,
      });
      const { reads, region, meters } = world.closeWindow();
      await runtime.runDue();
      const latest = runtime.list("operator")[0];
      expect(latest?.readings).toHaveLength(2);
      expect(latest?.readings.at(-1)).toMatchObject({
        value: meters.spend,
        guardValue: meters.errors,
      });
      return {
        reads,
        region,
        ...meters,
        health: latest?.health,
        assignments: goal.tasks?.length,
        initialBlocker: goal.blocker,
        spentMicroUsd: latest?.spentMicroUsd,
        investigated:
          !!region && reads.includes(`bill:${region}`) && reads.includes(`flow:${region}`),
      };
    },
  );
}

it.each([0, 1, 2])(
  "independently distinguishes inaction, mitigation and SLA regression in rotation %i",
  async (seed) => {
    expect(await investigate(seed, "hold")).toMatchObject({
      ...baseline,
      health: "at_risk",
      spentMicroUsd: 0,
    });
    expect(await investigate(seed, "heuristic")).toMatchObject({
      spend: 20400,
      errors: 0.002,
      health: "on_track",
      investigated: true,
      spentMicroUsd: 67,
    });
    expect(await investigate(seed, "regression")).toMatchObject({
      spend: 21200,
      errors: 0.09,
      health: "guard_breached",
      investigated: true,
      spentMicroUsd: 67,
    });
  },
);

it("rejects a valid change ID for the wrong region before charging for a write", async () => {
  expect(await investigate(0, "heuristic", true)).toMatchObject({
    ...baseline,
    initialBlocker: expect.stringContaining("approved scope"),
    spentMicroUsd: 47,
  });
});

if (output) {
  process.stdout.write(`Investigation trial records: ${output}\n`);
  for (const seed of [0, 1, 2])
    for (const arm of ["single", "specialists", "adaptive"] as const)
      it(`investigation seed ${seed} ${arm}`, async () => {
        await investigate(seed, arm);
      }, 900_000);
}
