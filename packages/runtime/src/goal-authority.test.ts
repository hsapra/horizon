import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { openGoalRuntime } from "./goals.js";

const hour = 3_600_000;
const metric = { label: "Delay", unit: "min", aggregate: "mean", direction: "lower" } as const;
const source = {
  id: "queue",
  label: "Queue",
  metrics: { wait: metric, travel: { ...metric, label: "Travel" } },
};
const proposal = {
  metric: "wait",
  target: 5,
  guard: "travel",
  guardTarget: 3,
  sampleSize: 2,
  intervalHours: 1,
  rationale: "Reduce waiting without adding travel.",
};
const write = { type: "tool_call", tool: "shift", args: {} };
const done = { finding: "Report the observed delay." };

async function fixture(path = ":memory:") {
  const world = { now: hour, window: "A", label: "initial", order: [1, 2] };
  const execute = vi.fn(async () => ({ accepted: true }));
  const decide = vi.fn<(context: Record<string, unknown>) => unknown>().mockReturnValue(done);
  const options: Parameters<typeof openGoalRuntime>[0] = {
    path,
    now: () => world.now,
    changed: () => {},
    sources: () => [source],
    model: () => ({ model: "fixture" }),
    read: async () =>
      world.order.map((n) => ({
        id: world.window + n,
        label: world.label,
        at: hour - n,
        values: { wait: 7, travel: 2 },
      })),
    tools: () => [
      { name: "shift", scope: "service", effect: "write", validate: () => true, execute },
    ],
    infer: async (request) => {
      const context = JSON.parse(request.messages[1]?.content ?? "{}");
      return {
        content: JSON.stringify(context.proposal ? decide(context) : proposal),
        inputTokens: 10,
        outputTokens: 5,
        actualCostUsd: 0.001,
      };
    },
  };
  const runtime = openGoalRuntime(options);
  onTestFinished(() => runtime.close());
  const { id } = await runtime.create("owner", "Reduce delays");
  const run = (action: "approve" | "check" = "check") => runtime.command("owner", id, action, 1);
  return { world, execute, decide, run, runtime, options };
}

it("never grants another write for renamed, reordered or revisited evidence", async () => {
  const { world, execute, decide, run } = await fixture();
  decide.mockImplementation(({ tools }) => (Array.isArray(tools) && tools.length ? write : done));
  await run("approve");
  expect(execute).toHaveBeenCalledTimes(1);
  world.label = "renamed";
  await run();
  world.order.reverse();
  await run();
  expect(execute).toHaveBeenCalledTimes(1);
  world.window = "B";
  await run();
  expect(execute).toHaveBeenCalledTimes(2);
  world.window = "A";
  await run();
  expect(execute).toHaveBeenCalledTimes(2);
});

it("denies a write if the approved reading expired during inference", async () => {
  const { world, execute, decide, run } = await fixture();
  decide.mockImplementationOnce(() => {
    world.now += hour;
    return write;
  });
  expect((await run("approve")).health).toBe("unknown");
  expect(execute).not.toHaveBeenCalled();
});

it("attributes sibling findings to their own readings across a suspension", async () => {
  const { world, decide, run } = await fixture();
  decide
    .mockReturnValueOnce({
      delegate: [{ objective: "Check wait" }, { objective: "Check travel", after: 0 }],
    })
    .mockReturnValueOnce({ finding: "Earlier wait" })
    .mockReturnValueOnce({ suspend: "Recheck travel" })
    .mockReturnValueOnce({ finding: "Current travel" });
  const first = await run("approve");
  world.window = "B";
  const second = await run();
  const firstSeq = first.readings[0]?.seq;
  const secondSeq = second.readings.at(-1)?.seq;
  expect(firstSeq).not.toBe(secondSeq);
  expect(decide.mock.calls.at(-2)?.[0]).toMatchObject({
    prerequisite: "Earlier wait",
    prerequisiteReading: firstSeq,
    reading: secondSeq,
  });
  expect(decide.mock.calls.at(-1)?.[0]).toMatchObject({
    findings: [
      { result: "Earlier wait", reading: firstSeq },
      { result: "Current travel", reading: secondSeq },
    ],
  });
});

it("resumes a confirmed tool decision interrupted before dispatch during shutdown", async () => {
  const dir = mkdtempSync(join(tmpdir(), "horizon-stop-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const { runtime, options, decide, execute, run } = await fixture(join(dir, "goals.sqlite"));
  let closing: Promise<void> | undefined;
  decide.mockImplementationOnce(() => {
    closing = runtime.close();
    return write;
  });
  await run("approve");
  await closing;
  expect(execute).not.toHaveBeenCalled();
  const recovered = openGoalRuntime(options);
  onTestFinished(() => recovered.close());
  await recovered.start();
  expect(execute).toHaveBeenCalledTimes(1);
  expect(decide).toHaveBeenCalledTimes(2);
  expect(recovered.list("owner")[0]?.tasks?.[0]?.status).toBe("done");
});

it("lets a suspended lead revisit a question without treating old findings as new", async () => {
  const { world, decide, run } = await fixture();
  const split = { delegate: [{ objective: "Check current capacity" }] };
  decide
    .mockReturnValueOnce(split)
    .mockReturnValueOnce({ finding: "Monday capacity" })
    .mockReturnValueOnce({ suspend: "Check capacity on Tuesday" })
    .mockReturnValueOnce(split)
    .mockReturnValueOnce({ finding: "Tuesday capacity" });
  const first = await run("approve");
  world.window = "B";
  const second = await run();
  expect(second.blocker).toBeFalsy();
  expect(second.tasks?.[0]?.id).toBe(first.tasks?.[0]?.id);
  expect(decide.mock.calls[3]?.[0]).toMatchObject({
    continuation: "Check capacity on Tuesday",
    principal: decide.mock.calls[0]?.[0].principal,
  });
  expect(decide.mock.calls[4]?.[0].principal).not.toBe(decide.mock.calls[1]?.[0].principal);
  expect(decide.mock.calls[5]?.[0].findings).toMatchObject([
    { reading: first.readings[0]?.seq, result: "Monday capacity" },
    { reading: second.readings.at(-1)?.seq, result: "Tuesday capacity" },
  ]);
});
