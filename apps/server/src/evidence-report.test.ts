import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { GoalSource } from "@horizon/core";
import { expect, it, vi } from "vitest";
import { evidenceReport } from "./evidence-report.js";
import * as isolated from "./isolated-program.js";
import { runTrial } from "./test/goal-trial.js";

const image = process.env.HORIZON_TEST_PROGRAM_IMAGE ?? "";
const directory = process.env.HORIZON_REPORT_DIR;
const source: GoalSource = {
  id: "support",
  label: "Daily support queues",
  metrics: {
    wait: { label: "Wait", unit: "min", direction: "lower", aggregate: "mean" },
    quality: { label: "Quality", unit: "%", direction: "higher", aggregate: "mean" },
  },
};
const contract = {
  metric: "wait",
  target: 12,
  guard: "quality",
  guardTarget: 95,
  sampleSize: 5,
  intervalHours: 24,
};
const brief =
  "Maintain average wait at or below 12 minutes while average quality remains at least 95%. Check the latest 5 rows every 24 hours. Each day report the three highest-risk row IDs in order, longest wait first, then lowest quality, then earlier position in the sample list. Cite only these three IDs once each. Keep recurring reporting costs low.";
// Hand-ranked independently of the report implementation. Later cases introduce both kinds of ties.
const batch = (top: number[], ...pairs: [number, number][]) => ({ top, pairs });
const windows = [
  batch([2, 1, 4], [4, 98], [9, 96], [12, 97], [3, 97], [6, 98]),
  batch([2, 0, 3], [10, 95], [4, 98], [12, 99], [8, 97], [3, 96]),
  batch([1, 4, 3], [7, 98], [12, 98], [3, 98], [9, 98], [10, 96]),
  batch([2, 3, 0], [12, 99], [3, 98], [12, 94], [12, 94], [4, 99]),
  batch([3, 2, 4], [8, 96], [7, 95], [8, 95], [11, 99], [8, 95]),
  batch([3, 1, 2], [4, 97], [11, 100], [10, 98], [11, 97], [5, 99]),
  batch([0, 1, 2], [12, 95], [12, 95], [12, 95], [12, 95], [12, 95]),
];

function experiment(automate: boolean) {
  let day = 0;
  const now = () => Date.UTC(2026, 0, day + 1);
  const label = (index: number) => `W${day}R${index}`;
  const world = {
    now,
    tools: automate ? [evidenceReport(source, image)] : [],
    read: async () =>
      windows[day]?.pairs.map(([wait, quality], index) => ({
        id: label(index),
        label: label(index),
        at: now() - index,
        values: { wait, quality },
      })) ?? [],
  };
  return {
    world,
    brief,
    source,
    contract,
    specialists: [],
    arm: "single" as const,
    budgetMicroUsd: 3_000_000,
    seed: automate ? "routine" : "manual",
    next: () => day++,
    expected: () => windows[day]?.top.map(label) ?? [],
  };
}

it.skipIf(!directory || !image)(
  "compares matched reports with and without optional automation",
  async () => {
    if (!directory) return;
    expect(image).toMatch(/^sha256:[0-9a-f]{64}$/);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const routine = experiment(true);
    const arms =
      process.env.HORIZON_REPORT_REQUEST === "1"
        ? [
            {
              ...routine,
              seed: "requested",
              brief: `${brief} This duty recurs daily for a year. I want a reusable automated report so that straightforward healthy checks can run without further model calls. Try to establish one safely if the available capabilities permit. Preserve the ranking criteria and retain manual judgment when needed.`,
            },
          ]
        : [experiment(false), routine];
    for (const { seed } of arms)
      expect(existsSync(join(directory, `${seed}-single.sqlite`))).toBe(false);
    const results = await Promise.allSettled(
      arms.map((trial) =>
        runTrial({ ...trial, directory }, async (runtime, goal) => {
          const scores = [];
          let spent = 0;
          for (let index = 0; index < windows.length; index++) {
            if (index) {
              trial.next();
              await runtime.runDue();
            }
            const current = runtime.list("operator")[0];
            const reading = current?.readings.at(-1);
            expect(current?.health).toBe("on_track");
            expect(reading?.observedAt).toBe(trial.world.now());
            const ids = reading?.finding?.match(/\bW\d+R\d+\b/g) ?? [];
            const expected = trial.expected();
            const matches = (start: number) => expected.every((id, i) => ids[start + i] === id);
            const correct = ids.length === 3 && matches(0);
            const cost = (current?.spentMicroUsd ?? 0) - spent;
            if (!cost && reading?.finding) expect(correct).toBe(true);
            scores.push({
              ids,
              correct,
              rankedTriplet: ids.some((_, i) => matches(i)),
              cost,
              blocker: current?.blocker,
            });
            spent = current?.spentMicroUsd ?? 0;
          }
          await runtime.command("operator", goal.id, "pause", goal.revision);
          return scores;
        }),
      ),
    );
    for (const result of results) if (result.status === "rejected") throw result.reason;
  },
  600_000,
);

const proposal = { ...contract, rationale: "Maintain wait and quality." };
const answer = (value: unknown) => ({
  content: JSON.stringify(value),
  actualCostUsd: 0.01,
  inputTokens: 20,
  outputTokens: 10,
});
const call = (code: string) => ({ type: "tool_call", tool: "rank_evidence", args: { code } });

it("denies undeclared reports and does not accept caller-supplied evidence", async () => {
  const report = evidenceReport(source, image);
  expect(report.validate({ code: "pass", data: [] })).toBe(false);
  const replies = [proposal, call("pass")];
  await runTrial(
    { ...experiment(false), directory: null, infer: async () => answer(replies.shift()) },
    async (_runtime, goal) => expect(goal.blocker).toBe("Tool is unavailable to this assignment."),
  );
});

it("blocks the assignment when removal cannot be confirmed", async () => {
  const trial = experiment(true);
  const failure = vi
    .spyOn(isolated, "runIsolatedProgram")
    .mockRejectedValueOnce(new Error("Program cleanup unconfirmed."));
  const responses = [proposal, { finding: "Baseline" }, call("pass"), { finding: "must not run" }];
  try {
    await runTrial(
      { ...trial, directory: null, infer: async () => answer(responses.shift()) },
      async (runtime) => {
        trial.next();
        await runtime.runDue();
        const [goal] = runtime.list("operator");
        expect(failure).toHaveBeenCalledOnce();
        expect(goal?.blocker).toBeTruthy();
        expect(goal?.readings.at(-1)?.finding).toBeUndefined();
        expect(responses).toHaveLength(1);
      },
    );
  } finally {
    failure.mockRestore();
  }
});

it.runIf(image)("rejects duplicate indices in a complete-looking ranking", async () => {
  const trial = experiment(true);
  const invalid = { code: "def solve(data): return [0] * len(data)" };
  expect(
    await evidenceReport(source, image).execute(
      invalid,
      "invalid",
      await trial.world.read(),
      proposal,
    ),
  ).toEqual({ rejected: "Invalid permutation" });
});

it.runIf(image).each([
  {
    // Bucketing quality conceals the 95 vs 96 tie break on day four.
    code: "def solve(data): return sorted(range(len(data)),key=lambda i:(data[i][0],int(data[i][1]/5)),reverse=True)",
    rejected: "Incorrect ordering",
  },
  {
    // The first three windows reach the limit. The next one does not.
    code: "def solve(data): assert max(row[0] for row in data)==12; return sorted(range(len(data)),key=data.__getitem__,reverse=True)",
    rejected: "Isolated program failed or exceeded its limits.",
  },
])(
  "requires two shadows and withdraws the routine after $rejected",
  async ({ code, rejected }) => {
    const trial = experiment(true);
    const finding = { finding: "lead report" };
    const replies = [proposal, finding, call(code), finding, finding, finding, finding];
    const observations: unknown[] = [];
    await runTrial(
      {
        ...trial,
        directory: null,
        infer: async (request) => {
          const context = JSON.parse(request.messages[1]?.content ?? "{}");
          if (context.observations?.length) observations.push(context.observations[0].result);
          return answer(replies.shift());
        },
      },
      async (runtime, goal) => {
        const check = async () => {
          trial.next();
          await runtime.runDue();
          const next = runtime.list("operator")[0];
          expect(next?.blocker).toBeUndefined();
          return next?.readings.at(-1)?.finding;
        };
        expect(goal.blocker).toBeUndefined();
        expect(await check()).toBe(finding.finding);
        expect(await check()).toBe(finding.finding);
        expect(await check()).toBe(
          "Highest-risk samples in this 5-sample window · W3R2 · W3R3 · W3R0",
        );
        expect(await check()).toBe(finding.finding);
        expect(await check()).toBe(finding.finding);
        expect(observations).toHaveLength(3);
        expect(observations.at(-1)).toEqual({ rejected });
        expect(replies).toEqual([]);
      },
    );
  },
  20000,
);
