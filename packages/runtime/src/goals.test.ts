import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  type GoalAction,
  type GoalProposal,
  type GoalSample,
  type GoalSource,
  TURN_BUDGET_MICRO_USD,
} from "@horizon/core";
import type { LlmChatRequest } from "@horizon/proxy";
import { afterEach, expect, it, vi } from "vitest";
import { GoalStore, digest } from "./goal-store.js";
import { type GoalTool, openGoalRuntime } from "./goals.js";

const DAY = 86_400_000;
const source: GoalSource = {
  id: "shipments.v1",
  label: "Shipments",
  metrics: {
    damaged: { label: "Damaged packages", direction: "lower", aggregate: "mean", unit: "%" },
    delayed: { label: "Late packages", direction: "lower", aggregate: "mean", unit: "%" },
  },
};
const proposal: GoalProposal = {
  metric: "damaged",
  target: 0,
  guard: "delayed",
  guardTarget: 0,
  sampleSize: 2,
  intervalHours: 24,
  rationale: "Inspect packaging and delays.",
};
const charge = (content: string, actualCostUsd = 0.001) => ({
  content,
  actualCostUsd,
  inputTokens: 10,
  outputTokens: 5,
});
const finding = (text: string) => charge(JSON.stringify({ finding: text }));
function samples(day: number, condition = "delivered"): GoalSample[] {
  return [2, 1].map((n) => ({
    id: String(day * 2 + n),
    at: day * DAY,
    label: n === 2 ? condition : "delivered",
    values: {
      damaged: n === 2 && condition === "damaged" ? 100 : 0,
      delayed: n === 2 && condition === "late" ? 100 : 0,
    },
  }));
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function fixture(tools?: () => readonly GoalTool[]) {
  const dir = mkdtempSync(join(tmpdir(), "measure-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "goal.sqlite");
  const clock = { day: 1 };
  const read = vi.fn(async () => samples(clock.day, clock.day === 1 ? "damaged" : "delivered"));
  const infer = vi.fn(async (request: LlmChatRequest) => {
    const context = JSON.parse(request.messages[1]?.content ?? "{}");
    return context.proposal
      ? finding("Compare the damaged package with the last intact shipment.")
      : charge(JSON.stringify(proposal));
  });
  const options = {
    tools,
    path,
    now: () => clock.day * DAY,
    read,
    infer,
    sources: () => [source],
    model: () => ({ model: "fixture" }),
    changed: vi.fn(),
    availableMicroUsd: () => 5e6,
  };
  const open = () => {
    const runtime = openGoalRuntime(options);
    cleanups.push(() => runtime.close());
    return runtime;
  };
  return { open, clock, read, infer, options, path };
}

it("requires explicit approval of the exact fresh baseline and rejects unrecognized actions", async () => {
  const { open, clock, infer } = fixture();
  const runtime = open();
  const { id } = await runtime.create("owner", "Reduce damage");
  await expect(runtime.command("owner", id, "invalid" as GoalAction, 1)).rejects.toThrow();
  await expect(runtime.command("other", id, "cancel", 1)).rejects.toThrow();
  expect(runtime.list("other")).toEqual([]);
  clock.day++;
  await expect(runtime.command("owner", id, "approve", 1)).rejects.toThrow("fresh");
  const revised = await runtime.command("owner", id, "revise", 1, "Prevent delays");
  expect(infer.mock.calls.at(-1)?.[0].messages[1]?.content).toContain("Prevent delays");
  expect(revised).toMatchObject({
    revision: 2,
    state: "draft",
    health: "unknown",
    readings: [{ value: 0 }],
  });
  await expect(runtime.command("owner", id, "approve", 1)).rejects.toThrow("stale");
  await expect(runtime.command("owner", id, "check", 2)).rejects.toThrow();
  await runtime.command("owner", id, "approve", 2);
  await expect(runtime.command("owner", id, "revise", 2)).rejects.toThrow("draft");
  expect(infer).toHaveBeenCalledTimes(3);
});

// The clock is virtual, but the 180 days of SQLite commits and restarts use real disk I/O.
it("executes 180 virtual days with changing crew size, restarts and repeated guard breaches", async () => {
  const { clock, open, infer, read, path } = fixture();
  let runtime = open();
  const { id } = await runtime.create("owner", "Reduce damage");
  const first = await runtime.command("owner", id, "approve", 1);
  // Deliberately scripted policy. Only the simulation controls the incidents.
  infer.mockImplementation(async (request) => {
    const { assignment, current, findings } = JSON.parse(request.messages[1]?.content ?? "{}");
    if (current.guardValue > 0 && assignment === "Reduce damage" && !findings.length)
      return charge(
        JSON.stringify({
          delegate: [{ objective: "Check carrier" }, { objective: "Check packing time" }],
        }),
      );
    if (findings.length) return finding("Check both delays before changing packaging.");
    return finding("Compare each damaged package with the last intact shipment.");
  });
  expect(first.health).toBe("at_risk");
  expect(first.readings).toHaveLength(1);
  for (let day = 2; day <= 181; day++) {
    clock.day = day;
    if (day === 32 || day === 92) {
      const before = runtime.list("owner");
      await runtime.close();
      runtime = open();
      expect(runtime.list("owner")).toEqual(before);
    }
    if (day === 6) read.mockResolvedValueOnce(samples(5));
    const delayed = day % 30 === 7;
    if (delayed) read.mockResolvedValueOnce(samples(day, "late"));
    if (day === 8) read.mockResolvedValueOnce([]);
    await runtime.runDue();
    await runtime.runDue();
    const goal = runtime.list("owner")[0];
    expect(goal?.state).toBe("active");
    expect(goal?.readings[0]).toEqual(first.readings[0]);
    if (day !== 8) expect(goal?.tasks).toHaveLength(delayed ? 3 : 1);
    expect(goal?.tasks?.every((task) => task.status === "done")).toBe(true);
    expect(goal?.nextCheckAt).toBe((day + 1) * DAY);
    expect(goal?.health).toBe(
      delayed ? "guard_breached" : day === 6 || day === 8 ? "unknown" : "on_track",
    );
  }
  // Six incidents each add two workers and a synthesis.
  expect(infer).toHaveBeenCalledTimes(198);
  expect(runtime.list("owner")[0]?.spentMicroUsd).toBe(198000);
  expect(read).toHaveBeenCalledTimes(182);
  expect(runtime.list("owner")[0]?.readings).toHaveLength(28);
  const context = JSON.parse(infer.mock.calls.at(-1)?.[0].messages[1]?.content ?? "{}");
  const discovery = JSON.parse(infer.mock.calls[0]?.[0].messages[1]?.content ?? "{}");
  expect(discovery.fullWindowMetrics).toMatchObject({
    damaged: 50,
    delayed: 0,
  });
  expect(context.previous.finding).toContain("damaged package");
  expect(context.baseline.value).toBe(50);
  expect(context.baselineSamples).toEqual(samples(1, "damaged"));
  expect(context.samples).toEqual(samples(181));
  await runtime.close();
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.prepare("SELECT COUNT(*) n FROM events WHERE kind='reading'").get()?.n).toEqual(179);
    expect(db.prepare("SELECT epoch FROM runtime").get()?.epoch).toBe(3);
  } finally {
    db.close();
  }
}, 30_000);

it("does not let a slow read start new work after pause or a competing process recover the live writer", async () => {
  const { open, read, infer, clock } = fixture();
  const runtime = open();
  const { id } = await runtime.create("owner", "Reduce damage");
  await runtime.command("owner", id, "approve", 1);
  clock.day++;
  let resolve!: (rows: GoalSample[]) => void;
  read.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const check = runtime.command("owner", id, "check", 1);
  expect(() => open()).toThrow(/locked/);
  expect(runtime.list("owner")[0]?.state).toBe("active");
  await expect(runtime.command("owner", id, "check", 1)).rejects.toThrow("busy");
  await runtime.command("owner", id, "pause", 1);
  resolve(samples(2));
  expect((await check).state).toBe("paused");
  expect(infer).toHaveBeenCalledTimes(2);
  const resumed = await runtime.command("owner", id, "resume", 1);
  expect(resumed.health).toBe("on_track");
});

it("holds a lost model receipt and records actual overruns without a second dispatch", async () => {
  for (const overrun of [false, true]) {
    const { open, infer } = fixture();
    const runtime = open();
    if (overrun) infer.mockResolvedValueOnce(charge(JSON.stringify(proposal), 9.999999));
    else infer.mockRejectedValueOnce(new Error("lost response"));
    const draft = await runtime.create("owner", "Reduce damage");
    expect(draft).toMatchObject({
      proposal: null,
      health: "unknown",
      spentMicroUsd: overrun ? 9_999_999 : 0,
      heldMicroUsd: overrun ? 0 : TURN_BUDGET_MICRO_USD,
    });
    await runtime.close();
    const after = open();
    const next = await after.command("owner", draft.id, "revise", 1);
    expect(next.blocker).toBeTruthy();
    expect(infer).toHaveBeenCalledTimes(1);
  }
});

it("prevents model dispatch without available org budget, and retries known denials after setup", async () => {
  const { open, infer, options } = fixture();
  let available = 0;
  options.availableMicroUsd = () => available;
  const runtime = open();
  const draft = await runtime.create("owner", "Reduce damage");
  expect(draft.blocker).toContain("monthly");
  expect(infer).not.toHaveBeenCalled();
  expect(draft.heldMicroUsd).toBe(0);
  available = 5e6;
  expect((await runtime.command("owner", draft.id, "revise", 1)).proposal).toEqual(proposal);
  expect(infer).toHaveBeenCalledTimes(1);
});

it("deduplicates identical logical operations and denies conflicting inputs even across a restart", async () => {
  const { path } = fixture();
  let store = new GoalStore(path, () => 0);
  store.db.exec(
    "INSERT INTO goals(id,owner,objective,state,pending) VALUES('g','a','goal','draft','')",
  );
  const call = vi.fn(async () => charge("done"));
  const invoke = (key: string, input: string) =>
    store.invoke(store.task("g"), key, "model.inference.v1", input, call, (r) => r.actualCostUsd);
  await invoke("first", "prompt");
  store.db.close();
  store = new GoalStore(path, () => 1);
  try {
    store.db.exec("UPDATE goals SET generation=generation+1");
    expect(await invoke("first", "prompt")).toEqual(charge("done"));
    await expect(invoke("first", "changed")).rejects.toThrow("changed");
    await invoke("second", "prompt");
    expect(call).toHaveBeenCalledTimes(2);
    expect(store.balance("g").spentMicroUsd).toBe(2000);
  } finally {
    store.db.close();
  }
});

it("recovers a SIGKILL after model intent without repeating the accepted call", async () => {
  const { path, open, infer, read } = fixture();
  const killed = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { openGoalRuntime } from "@horizon/runtime";
    const runtime = openGoalRuntime({
      path:process.argv[1],now:()=>${DAY},changed:()=>{},model:()=>({model:"fixture"}),sources:()=>[${JSON.stringify(source)}],
      read:async()=>${JSON.stringify(samples(1, "damaged"))},
      infer:async()=>process.kill(process.pid,"SIGKILL")
    });
    await runtime.create("owner","Reduce damage");
  `,
      path,
    ],
    { timeout: 5000 },
  );
  expect(killed.signal, killed.stderr.toString()).toBe("SIGKILL");
  const runtime = open();
  await runtime.start();
  expect(runtime.list("owner")[0]).toMatchObject({
    state: "draft",
    health: "unknown",
    heldMicroUsd: TURN_BUDGET_MICRO_USD,
  });
  expect(infer).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
});

it.each(["pause", "cancel"] as const)(
  "fences new work after %s but settles an already accepted turn",
  async (action) => {
    const { open, clock, infer } = fixture();
    const runtime = open();
    const { id } = await runtime.create("owner", "Reduce damage");
    await runtime.command("owner", id, "approve", 1);
    clock.day++;
    let settle!: (result: ReturnType<typeof charge>) => void;
    const started = new Promise<void>((resolve) => {
      infer.mockImplementationOnce(
        () =>
          new Promise((done) => {
            settle = done;
            resolve();
          }),
      );
    });
    const check = runtime.command("owner", id, "check", 1);
    await started;
    await expect(runtime.command("other", id, "cancel", 1)).rejects.toThrow();
    const stopped = await runtime.command("owner", id, action, 1);
    expect(stopped.state).toBe(action === "pause" ? "paused" : "cancelling");
    expect(stopped.heldMicroUsd).toBe(TURN_BUDGET_MICRO_USD);
    await expect(runtime.command("owner", id, "check", 1)).rejects.toThrow();
    settle(finding("late result"));
    const final = await check;
    expect(final).toMatchObject({
      state: action === "pause" ? "paused" : "closed",
      heldMicroUsd: 0,
      spentMicroUsd: 3000,
    });
    expect(final.readings.at(-1)?.finding).toBeUndefined();
    expect(final.nextCheckAt).toBeUndefined();
    if (action === "pause") {
      const resumed = await runtime.command("owner", id, "resume", 1);
      expect(resumed.readings.at(-1)?.finding).toEqual("late result");
      expect(resumed.spentMicroUsd).toBe(3000);
    }
    expect(infer).toHaveBeenCalledTimes(3);
  },
);

it("uses the confirmed receipt when killed between model settlement and the proposal", async () => {
  const { path, open, infer, read } = fixture();
  const killed = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { openGoalRuntime } from "@horizon/runtime";
    import { GoalStore } from "${new URL("../dist/goal-store.js", import.meta.url).href}";
    const record = GoalStore.prototype.record;
    GoalStore.prototype.record = function(task, kind, data) {
      if (kind === "proposal") process.kill(process.pid,"SIGKILL");
      return record.call(this, task, kind, data);
    };
    const runtime = openGoalRuntime({
      path:process.argv[1],now:()=>${DAY},changed:()=>{},model:()=>({model:"fixture"}),sources:()=>[${JSON.stringify(source)}],
      read:async()=>${JSON.stringify(samples(1, "damaged"))},
      infer:async()=> (${JSON.stringify(charge(JSON.stringify(proposal)))})
    });
    await runtime.create("owner","Reduce damage");
  `,
      path,
    ],
    { timeout: 5000 },
  );
  expect(killed.signal, killed.stderr.toString()).toBe("SIGKILL");
  const runtime = open();
  await runtime.start();
  expect(runtime.list("owner")[0]).toMatchObject({
    state: "draft",
    proposal,
    spentMicroUsd: 1000,
    heldMicroUsd: 0,
    readings: [{ value: 50 }],
  });
  expect(infer).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
});

it("cannot make old samples fresh by fetching them again", async () => {
  const { open, clock, read } = fixture();
  clock.day = 365;
  read.mockResolvedValue(samples(1));
  const runtime = open();
  const draft = await runtime.create("owner", "Reduce damage");
  expect(draft).toMatchObject({
    health: "unknown",
    checkedAt: 365 * DAY,
    readings: [{ observedAt: DAY }],
  });
  expect(draft.blocker).toContain("older");
  await expect(runtime.command("owner", draft.id, "approve", 1)).rejects.toThrow("fresh");
});

it("pins revised records with the same source ID to their original evidence", async () => {
  const { open, clock, read, infer } = fixture();
  infer.mockResolvedValueOnce(
    charge(`Here is the proposed contract.\n\`\`\`json\n${JSON.stringify(proposal)}\n\`\`\``),
  );
  const runtime = open();
  const { id } = await runtime.create("owner", "Reduce damage");
  await runtime.command("owner", id, "approve", 1);
  clock.day++;
  read.mockResolvedValueOnce(samples(1).map((row) => ({ ...row, at: 2 * DAY })));
  const goal = await runtime.command("owner", id, "check", 1);
  expect(goal.readings.map((r) => r.evidence[0])).toEqual([
    { id: "4", label: "damaged" },
    { id: "4", label: "delivered" },
  ]);
});

it.each([
  // Swapping which package was damaged preserves every displayed aggregate.
  "UPDATE operations SET receipt=json_set(receipt,'$.samples[0].values.damaged',0,'$.samples[1].values.damaged',100) WHERE key='read:1'",
  "UPDATE events SET data=json_set(data,'$.target',100) WHERE kind='proposal'",
  "UPDATE events SET data=json_set(data,'$.value',0) WHERE kind='reading'",
  "UPDATE operations SET capability='model.inference.v1' WHERE capability='evidence.read.v1'",
  "UPDATE events SET data=json_set(data,'$.id','other.v1') WHERE kind='source'",
  "UPDATE goals SET revision=2",
])("rejects changed evidence or authority on restart (%s)", async (mutation) => {
  const { path, open, read, infer } = fixture();
  const runtime = open();
  const { id } = await runtime.create("owner", "Reduce damage");
  await runtime.command("owner", id, "approve", 1);
  await runtime.close();
  const db = new DatabaseSync(path);
  db.exec(mutation);
  db.close();
  const recovered = open();
  const goal = recovered.list("owner")[0];
  expect(goal?.health).toBe("unknown");
  const status = await recovered.command("owner", id, "check", goal?.revision ?? 1);
  expect(status.blocker).toBeTruthy();
  expect(read).toHaveBeenCalledTimes(2);
  expect(infer).toHaveBeenCalledTimes(2);
});

it("runs a recursive investigation while a sibling waits, then uses the result after restart", async () => {
  const { open, clock, infer, path } = fixture();
  let runtime = open();
  const { id } = await runtime.create("owner", "Reduce damage");
  let finish!: (result: ReturnType<typeof charge>) => void;
  let signal!: () => void;
  const dependent = new Promise<void>((resolve) => {
    signal = resolve;
  });
  const order: string[] = [];
  infer.mockImplementation(async (request) => {
    const { assignment, findings, prerequisite, baseline, previousAssignments } = JSON.parse(
      request.messages[1]?.content ?? "{}",
    );
    order.push(assignment);
    if (baseline) {
      expect(baseline.finding).toBe("Change packaging and monitor delays");
      expect(previousAssignments).toHaveLength(5);
      expect(previousAssignments[2]).toMatchObject({
        question: "Check packages",
        status: "done",
        finding: "Use stronger packaging",
      });
      return finding("No recurrence. Keep monitoring.");
    }
    if (assignment === "Reduce damage" && !findings.length)
      return charge(
        JSON.stringify({
          delegate: [{ objective: "Inspect routes" }, { objective: "Check packages" }],
        }),
      );
    if (assignment === "Inspect routes")
      return new Promise((resolve) => {
        finish = resolve;
      });
    if (assignment === "Check packages" && !findings.length)
      return charge(
        JSON.stringify({
          delegate: [{ objective: "Read labels" }, { objective: "Compare labels", after: 0 }],
        }),
      );
    if (assignment === "Read labels") return finding("Label 4 is damaged");
    if (assignment === "Compare labels") {
      expect(prerequisite).toBe("Label 4 is damaged");
      signal();
      return finding("Different packaging");
    }
    if (assignment === "Check packages") return finding("Use stronger packaging");
    expect(findings.map((f: { result: string }) => f.result)).toEqual([
      "No delay",
      "Use stronger packaging",
    ]);
    return finding("Change packaging and monitor delays");
  });
  const approval = runtime.command("owner", id, "approve", 1);
  await dependent;
  expect(
    runtime.list("owner")[0]?.tasks?.find((t) => t.objective === "Inspect routes")?.status,
  ).toBe("running");
  finish(finding("No delay"));
  const completed = await approval;
  expect(completed.tasks).toHaveLength(5);
  expect(completed.tasks?.every((t) => t.status === "done")).toBe(true);
  expect(completed.readings[0]?.finding).toBe("Change packaging and monitor delays");
  expect(completed.spentMicroUsd).toBe(8000);
  expect(order).toHaveLength(7);
  await runtime.close();
  runtime = open();
  expect(runtime.list("owner")[0]).toEqual(completed);
  clock.day++;
  await runtime.runDue();
  expect(runtime.list("owner")[0]?.tasks).toHaveLength(1);
  expect(runtime.list("owner")[0]?.readings.at(-1)?.finding).toBe(
    "No recurrence. Keep monitoring.",
  );
  await runtime.close();
  const db = new DatabaseSync(path, { readOnly: true });
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  db.close();
});

it("cancels a whole active investigation atomically and settles both accepted workers without synthesis", async () => {
  const { open, infer } = fixture();
  const runtime = open();
  const { id } = await runtime.create("owner", "Reduce damage");
  const finish: Array<(result: ReturnType<typeof charge>) => void> = [];
  let signal!: () => void;
  const started = new Promise<void>((resolve) => {
    signal = resolve;
  });
  infer.mockResolvedValueOnce(
    charge(JSON.stringify({ delegate: [{ objective: "A" }, { objective: "B" }] })),
  );
  infer.mockImplementation(
    async () =>
      new Promise((resolve) => {
        finish.push(resolve);
        if (finish.length === 2) signal();
      }),
  );
  const approval = runtime.command("owner", id, "approve", 1);
  await started;
  await expect(runtime.command("other", id, "cancel", 1)).rejects.toThrow();
  expect(runtime.list("owner")[0]?.heldMicroUsd).toBe(2 * TURN_BUDGET_MICRO_USD);
  const stopping = await runtime.command("owner", id, "cancel", 1);
  expect(stopping.tasks?.map((t) => t.status)).toEqual(["cancelled", "cancelled", "cancelled"]);
  for (const resolve of finish) resolve(finding("not a valid continuation"));
  expect(await approval).toMatchObject({ state: "closed", heldMicroUsd: 0, spentMicroUsd: 4000 });
  expect(infer).toHaveBeenCalledTimes(4);
});

it("denies a forged source choice before any evidence leaves the host", async () => {
  const { options, open, read, infer } = fixture();
  options.sources = () => [source, { ...source, id: "also-authorized" }];
  infer.mockResolvedValueOnce(charge('{"source":"other-owner"}'));
  const goal = await open().create("owner", "Reduce damage");
  expect(goal.state).toBe("draft");
  expect(goal.blocker).toContain("authorized");
  expect(read).not.toHaveBeenCalled();
});

it("continues an interrupted discovery after a graceful stop without reading twice", async () => {
  const { open, infer, read } = fixture();
  const runtime = open();
  let release!: (value: GoalSample[]) => void;
  read.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  const draft = runtime.create("owner", "Reduce damage");
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
  const closing = runtime.close();
  release(samples(1));
  await Promise.all([closing, draft]);
  expect(infer).not.toHaveBeenCalled();
  const resumed = open();
  await resumed.start();
  expect(resumed.list("owner")[0]).toMatchObject({ proposal, state: "draft", spentMicroUsd: 1000 });
  expect(read).toHaveBeenCalledOnce();
  expect(infer).toHaveBeenCalledOnce();
});

it("keeps owner corrections through revision, approval and later investigations", async () => {
  const { open, infer, clock } = fixture();
  const runtime = open();
  const { id } = await runtime.create("owner", "Reduce damage");
  await runtime.command("owner", id, "revise", 1, "Avoid overtime");
  await runtime.command("owner", id, "revise", 2, "Include carrier delays");
  await runtime.command("owner", id, "approve", 3);
  clock.day++;
  await runtime.runDue();
  for (const [request] of infer.mock.calls.slice(-3)) {
    const context = JSON.parse(request.messages[1]?.content ?? "{}");
    expect(context.feedback).toEqual(["Avoid overtime", "Include carrier delays"]);
  }
});

it("charges a truncated answer once and waits for fresh evidence without publishing it", async () => {
  const { open, infer, clock } = fixture();
  const runtime = open();
  const { id } = await runtime.create("owner", "Reduce damage");
  infer.mockResolvedValueOnce(charge('... damaged packaging"}'));
  const result = await runtime.command("owner", id, "approve", 1);
  expect(result.tasks).toMatchObject([{ status: "blocked", result: null }]);
  expect(result.blocker).toContain("finding");
  expect(result.readings[0]?.finding).toBeUndefined();
  const repeated = await runtime.command("owner", id, "check", 1);
  expect(repeated).toMatchObject({ health: "at_risk", spentMicroUsd: 2000, heldMicroUsd: 0 });
  expect(infer).toHaveBeenCalledTimes(2);
  clock.day++;
  await runtime.runDue();
  expect(runtime.list("owner")[0]?.tasks).toMatchObject([{ status: "done" }]);
  expect(infer).toHaveBeenCalledTimes(3);
  const next = JSON.parse(infer.mock.calls.at(-1)?.[0].messages[1]?.content ?? "{}");
  expect(next.previousAssignments).toEqual([{ status: "blocked", question: null, finding: null }]);
});

it("finishes directly when concurrent delegations would exceed the task limit", async () => {
  const { open, infer } = fixture();
  const runtime = open();
  const { id } = await runtime.create("owner", "Reduce damage");
  infer.mockImplementation(async (request) => {
    const { assignment } = JSON.parse(request.messages[1]?.content ?? "{}");
    if (request.messages[0]?.content.includes('"delegate"')) {
      return charge(
        JSON.stringify({
          delegate: [{ objective: `${assignment} A` }, { objective: `${assignment} B` }],
        }),
      );
    }
    return finding("Confirmed");
  });
  const result = await runtime.command("owner", id, "approve", 1);
  expect(result.tasks).toHaveLength(5);
  expect(result.tasks?.every((t) => t.status === "done")).toBe(true);
  expect(result.readings[0]?.finding).toBe("Confirmed");
  expect(result.spentMicroUsd).toBe(9000);
});

it("resumes committed child assignments after SIGKILL without repeating parent decisions", async () => {
  const { open, path, infer, read } = fixture();
  const killed = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { openGoalRuntime } from "@horizon/runtime";
    import { GoalStore } from "${new URL("../dist/goal-store.js", import.meta.url).href}";
    const invoke = GoalStore.prototype.invoke;
    GoalStore.prototype.invoke = function(...args) {
      if (args[6] === 2) process.kill(process.pid, "SIGKILL");
      return invoke.apply(this, args);
    };
    const runtime = openGoalRuntime({
      path:process.argv[1],now:()=>${DAY},changed:()=>{},model:()=>({model:"fixture"}),sources:()=>[${JSON.stringify(source)}],
      read:async()=>${JSON.stringify(samples(1, "damaged"))},
      infer:async(req)=>JSON.parse(req.messages[1].content).assignment
        ? ${JSON.stringify(charge(JSON.stringify({ delegate: [{ objective: "Check box" }, { objective: "Check delay" }] })))}
        : ${JSON.stringify(charge(JSON.stringify(proposal)))}
    });
    const {id} = await runtime.create("owner","Reduce damage");
    await runtime.command("owner",id,"approve",1);
  `,
      path,
    ],
    { timeout: 5000 },
  );
  expect(killed.signal, killed.stderr.toString()).toBe("SIGKILL");
  const runtime = open();
  await runtime.start();
  const [resumed] = runtime.list("owner");
  expect(resumed?.tasks?.map((task) => task.status)).toEqual(["done", "done", "done"]);
  expect(
    infer.mock.calls.map(([req]) => JSON.parse(req.messages[1]?.content ?? "{}").assignment),
  ).toEqual(["Check box", "Check delay", "Reduce damage"]);
  expect(read).not.toHaveBeenCalled();
  expect(resumed?.spentMicroUsd).toBe(5000);
});

it("rejects cross-reading assignments, cycles and unassigned model calls before dispatch", async () => {
  const { path, open } = fixture();
  const runtime = open();
  const { id } = await runtime.create("owner", "Reduce damage");
  const first = await runtime.command("owner", id, "approve", 1);
  const other = await runtime.create("other", "Investigate a different shipment");
  const second = await runtime.command("other", other.id, "approve", 1);
  await runtime.close();
  const store = new GoalStore(path, () => DAY);
  const { db } = store;
  try {
    const link = db.prepare("UPDATE tasks SET prerequisite=? WHERE id=?");
    const root = first.tasks?.[0]?.id ?? 0;
    const foreign = second.tasks?.[0]?.id ?? 0;
    expect(() => link.run(root, foreign)).toThrow(/FOREIGN KEY/);
    expect(() => link.run(root, root)).toThrow(/CHECK/);
    db.exec("UPDATE goals SET pending=''; UPDATE tasks SET status='running', result=NULL");
    const dispatch = vi.fn(async () => charge("no"));
    for (const assignment of [undefined, foreign]) {
      await expect(
        store.invoke(
          store.task(id),
          "forged",
          "model.inference.v1",
          {},
          dispatch,
          (r) => r.actualCostUsd,
          assignment,
        ),
      ).rejects.toThrow(/assignment/i);
    }
    expect(dispatch).not.toHaveBeenCalled();
    expect(db.prepare("SELECT * FROM operations WHERE key='forged'").get()).toBeUndefined();
  } finally {
    db.close();
  }
});

it("rolls back the lifecycle and all task changes if cancellation journaling fails", async () => {
  const { open, path } = fixture();
  const runtime = open();
  const { id } = await runtime.create("owner", "Reduce damage");
  await runtime.command("owner", id, "approve", 1);
  await runtime.close();
  const db = new DatabaseSync(path);
  db.exec(`UPDATE tasks SET status='ready',result=NULL;
    CREATE TRIGGER fail_cancel BEFORE INSERT ON events WHEN NEW.kind='cancel'
    BEGIN SELECT RAISE(ABORT,'cancel failed'); END;`);
  db.close();
  const resumed = open();
  const before = resumed.list("owner");
  await expect(resumed.command("owner", id, "cancel", 1)).rejects.toThrow("cancel failed");
  expect(resumed.list("owner")).toEqual(before);
});

it("cannot display or reuse an altered historical reading after a newer check", async () => {
  const { open, path, clock, infer } = fixture();
  const runtime = open();
  const { id } = await runtime.create("owner", "Reduce damage");
  await runtime.command("owner", id, "approve", 1);
  for (clock.day = 2; clock.day <= 3; clock.day++) await runtime.runDue();
  await runtime.close();
  const db = new DatabaseSync(path);
  db.exec(
    "UPDATE events SET data=json_set(data,'$.value',75) WHERE kind='reading' AND generation=3",
  );
  db.close();
  const resumed = open();
  expect(resumed.list("owner")[0]).toMatchObject({ health: "unknown", readings: [] });
  await resumed.runDue();
  expect(infer).toHaveBeenCalledTimes(4);
});

it("caps the next inference at remaining approved usage and detects budget edits", async () => {
  const { open, infer, path, clock } = fixture();
  let runtime = open();
  const { id } = await runtime.create("owner", "Reduce damage");
  await expect(runtime.command("owner", id, "approve", 1, "", 999_999)).rejects.toThrow("budget");
  infer.mockResolvedValueOnce(
    charge(JSON.stringify({ finding: "Check the next shipment" }), 0.999),
  );
  const result = await runtime.command("owner", id, "approve", 1, "", 1_000_000);
  expect(infer.mock.calls[1]?.[0].estimatedMaxCostUsd).toBe(0.999);
  expect(result.spentMicroUsd).toBe(result.budgetMicroUsd);
  await runtime.close();
  runtime = open();
  clock.day++;
  const next = await runtime.command("owner", id, "check", 1);
  expect(next.budgetMicroUsd).toBe(1_000_000);
  expect(next.readings.at(-1)?.value).toBe(0);
  expect(next.blocker).toContain("budget exhausted");
  expect(infer).toHaveBeenCalledTimes(2);
  await runtime.close();
  const db = new DatabaseSync(path);
  db.exec("UPDATE events SET data=json_set(data,'$.budgetMicroUsd',50000000) WHERE kind='approve'");
  db.close();
  expect(open().list("owner")[0]).toMatchObject({ health: "unknown", proposal: null });
});

it("preserves the same suspended worker and pending parent through restart, pause and unchanged evidence", async () => {
  const { open, clock, infer } = fixture();
  let runtime = open();
  const { id } = await runtime.create("owner", "Reduce damage");
  infer
    .mockResolvedValueOnce(
      charge(JSON.stringify({ delegate: [{ objective: "Compare tomorrow" }] })),
    )
    .mockResolvedValueOnce(charge(JSON.stringify({ suspend: "Check whether delay increased." })));
  const initial = await runtime.command("owner", id, "approve", 1);
  expect(initial.tasks?.map((t) => t.status)).toEqual(["waiting", "waiting"]);
  await runtime.close();
  runtime = open();
  await runtime.command("owner", id, "pause", 1);
  await runtime.command("owner", id, "resume", 1);
  expect(infer).toHaveBeenCalledTimes(3);
  clock.day++;
  await runtime.runDue();
  const latest = runtime.list("owner")[0];
  expect(latest?.tasks?.map((t) => t.id)).toEqual(initial.tasks?.map((t) => t.id));
  expect(latest?.tasks?.map((t) => t.status)).toEqual(["done", "done"]);
  const contexts = infer.mock.calls.map(([r]) => JSON.parse(r.messages[1]?.content ?? "{}"));
  expect(contexts[3]).toMatchObject({
    principal: contexts[2].principal,
    continuation: "Check whether delay increased.",
  });
  expect(contexts[4].principal).toBe(contexts[1].principal);
  expect(infer).toHaveBeenCalledTimes(5);
});

it("wakes only unfinished assignments when a goal receives new evidence", async () => {
  const { open, infer, clock, read } = fixture();
  let runtime = open();
  const { id } = await runtime.create("owner", "Reduce damage");
  const delays = { objective: "Check delays" };
  const wait = charge(JSON.stringify({ suspend: "Check the next shipment." }));
  infer.mockClear();
  infer
    .mockResolvedValueOnce(
      charge(
        JSON.stringify({ delegate: [{ objective: "Inspect damage" }, { ...delays, after: 0 }] }),
      ),
    )
    .mockResolvedValueOnce(finding("One damaged shipment."))
    .mockResolvedValueOnce(wait);
  const first = await runtime.command("owner", id, "approve", 1);
  expect(first.tasks?.map((t) => t.status)).toEqual(["waiting", "done", "waiting"]);
  const turns = () => infer.mock.calls.map(([r]) => JSON.parse(r.messages[1]?.content ?? "{}"));
  const [lead, , worker] = turns();
  expect(worker).toMatchObject({ assignment: delays.objective, principal: expect.any(String) });
  await runtime.close();
  runtime = open();
  await runtime.start();
  await runtime.runDue();
  await runtime.command("owner", id, "check", 1);
  expect(infer).toHaveBeenCalledTimes(3);

  // Damage changes, delays do not. The waiting delay worker runs before the lead.
  clock.day++;
  infer.mockResolvedValueOnce(finding("No delays.")).mockResolvedValueOnce(wait);
  await runtime.runDue();
  const [second] = runtime.list("owner");
  expect(second?.tasks?.map((t) => t.status)).toEqual(["waiting", "done", "done"]);
  expect(turns().slice(3)).toMatchObject([
    { role: "worker", principal: worker.principal, current: { value: 0, guardValue: 0 } },
    {
      role: "lead",
      principal: lead.principal,
      findings: [
        { reading: first.readings[0]?.seq, result: "One damaged shipment." },
        { reading: second?.readings.at(-1)?.seq, result: "No delays." },
      ],
    },
  ]);
  await runtime.close();
  runtime = open();

  // Now delays change. The old worker is done, so the lead must delegate again.
  clock.day++;
  read.mockResolvedValueOnce(samples(clock.day, "late"));
  infer
    .mockResolvedValueOnce(charge(JSON.stringify({ delegate: [delays] })))
    .mockResolvedValueOnce(wait);
  await runtime.runDue();
  const [resumed, replacement] = turns().slice(5);
  expect(resumed).toMatchObject({
    role: "lead",
    principal: lead.principal,
    current: { value: 0, guardValue: 50 },
  });
  expect(replacement).toMatchObject({
    role: "worker",
    assignment: delays.objective,
    principal: expect.any(String),
  });
  expect(replacement.principal).not.toBe(worker.principal);
  expect(replacement.continuation).toBeUndefined();

  const cancelled = await runtime.command("owner", id, "cancel", 1);
  expect(cancelled.tasks?.map((t) => t.status)).toEqual(["cancelled", "done", "done", "cancelled"]);
  expect(cancelled).toMatchObject({ state: "closed", heldMicroUsd: 0 });
  await runtime.close();
  runtime = open();
  read.mockClear();
  await runtime.start();
  clock.day++;
  await runtime.runDue();
  expect(infer).toHaveBeenCalledTimes(7);
  expect(read).not.toHaveBeenCalled();
  expect(runtime.list("owner")[0]?.tasks).toEqual(cancelled.tasks);
});

it("retains exact requests and verified receipts without trusting claims of action or success", async () => {
  const execute = vi.fn(async () => ({ ticket: 42 }));
  const tool: GoalTool = {
    name: "inspect",
    scope: "personal",
    effect: "read",
    validate: (args) => args.id === 4,
    execute,
    costMicroUsd: 7,
  };
  const { open, path, infer } = fixture(() => [tool]);
  const runtime = open();
  const { id } = await runtime.create("owner", "Reduce damage");
  const request = JSON.stringify({ type: "tool_call", tool: "inspect", args: { id: 4 } });
  infer
    .mockResolvedValueOnce(charge(`<invoke/>${request}`))
    .mockResolvedValueOnce(charge(request))
    .mockResolvedValueOnce(finding("I fixed everything."));
  const result = await runtime.command("owner", id, "approve", 1);
  expect(result).toMatchObject({ health: "at_risk", spentMicroUsd: 4007 });
  expect(execute).toHaveBeenCalledTimes(1);
  expect(
    JSON.parse(infer.mock.calls[3]?.[0].messages[1]?.content ?? "{}").observations[0],
  ).toMatchObject({
    tool: "inspect",
    args: { id: 4 },
    result: { ticket: 42 },
  });
  await runtime.close();
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = db
      .prepare(`SELECT o.capability,o.inputHash,o.receipt,i.data AS request,r.data AS result
      FROM operations o JOIN events i ON i.goal=o.goal AND i.kind='intent' AND json_extract(i.data,'$.key')=o.key
      JOIN events r ON r.goal=o.goal AND r.kind='receipt' AND json_extract(r.data,'$.key')=o.key ORDER BY i.seq`)
      .all();
    expect(rows).toHaveLength(7);
    const inputs = [];
    for (const row of rows) {
      const { input } = JSON.parse(String(row.request));
      expect(digest(input)).toEqual(row.inputHash);
      expect(digest(JSON.parse(String(row.receipt)))).toEqual(
        JSON.parse(String(row.result)).receiptHash,
      );
      if (row.capability === "model.inference.v1") inputs.push(input);
    }
    expect(inputs).toEqual(infer.mock.calls.map(([req]) => req));
  } finally {
    db.close();
  }
});

it("fences a capability changed between model selection and acceptance", async () => {
  const execute = vi.fn(async () => true);
  const tool: GoalTool = {
    name: "inspect",
    scope: "personal",
    effect: "read",
    validate: () => true,
    execute,
  };
  let changed = false;
  const { open, infer } = fixture(() => [changed ? { ...tool, effect: "write" } : tool]);
  const runtime = open();
  const { id } = await runtime.create("owner", "Reduce damage");
  infer.mockImplementationOnce(async () => {
    changed = true;
    return charge(JSON.stringify({ type: "tool_call", tool: "inspect", args: {} }));
  });
  const goal = await runtime.command("owner", id, "approve", 1);
  expect(goal.blocker).toContain("approved scope");
  expect(execute).not.toHaveBeenCalled();
});

it("holds even a free action with an unknown outcome across restart and cancellation", async () => {
  const execute = vi.fn(async () => {
    throw new Error("ambiguous transport");
  });
  const { open, infer, clock } = fixture(() => [
    { name: "act", scope: "personal", effect: "write", validate: () => true, execute },
  ]);
  let runtime = open();
  const { id } = await runtime.create("owner", "Reduce damage");
  infer.mockResolvedValueOnce(charge(JSON.stringify({ type: "tool_call", tool: "act", args: {} })));
  const goal = await runtime.command("owner", id, "approve", 1);
  expect(goal.blocker).toContain("outcome unknown");
  expect(goal.nextCheckAt).toBeUndefined();
  await runtime.close();
  runtime = open();
  clock.day++;
  await runtime.command("owner", id, "check", 1);
  expect(execute).toHaveBeenCalledTimes(1);
  expect((await runtime.command("owner", id, "cancel", 1)).state).toBe("cancelling");
});

it("keeps a goal in draft without spending when no source can measure it", async () => {
  const { options, infer, read, open } = fixture();
  options.sources = () => [];
  const goal = await open().create("owner", "Improve delivery");
  expect(goal).toMatchObject({
    state: "draft",
    spentMicroUsd: 0,
    blocker: expect.stringContaining("source"),
  });
  expect(read).not.toHaveBeenCalled();
  expect(infer).not.toHaveBeenCalled();
});

it.each([true, false])(
  "rechecks read access before restoring worker evidence (access %s)",
  async (authorized) => {
    const read: GoalTool = {
      name: "inspect",
      scope: "personal",
      effect: "read",
      validate: () => true,
      execute: async () => ({ detail: "original label" }),
    };
    let available = true;
    const { open, infer, clock } = fixture(() => (available ? [read] : []));
    let runtime = open();
    const { id } = await runtime.create("owner", "Reduce damage");
    infer
      .mockResolvedValueOnce(
        charge(JSON.stringify({ delegate: [{ objective: "Inspect shipping labels" }] })),
      )
      .mockResolvedValueOnce(
        charge(JSON.stringify({ type: "tool_call", tool: "inspect", args: {} })),
      )
      .mockResolvedValueOnce(charge(JSON.stringify({ suspend: "Recheck with tomorrow's sample" })));
    await runtime.command("owner", id, "approve", 1);
    await runtime.close();
    available = authorized;
    runtime = open();
    clock.day++;
    await runtime.runDue();
    const context = JSON.parse(infer.mock.calls[4]?.[0].messages[1]?.content ?? "{}");
    expect(context).toMatchObject({
      state: "active",
      role: "worker",
      continuation: "Recheck with tomorrow's sample",
    });
    if (authorized)
      expect(context.previousObservations).toMatchObject([
        { tool: "inspect", result: { detail: "original label" } },
      ]);
    else {
      expect(context.previousObservations).toEqual([]);
      expect(JSON.stringify(context)).not.toContain("original label");
    }
  },
);

it("shares only the reviewed text with already approved goals under matching, live access", async () => {
  const { clock, options, infer } = fixture();
  const allowed = new Set(["alice", "bob", "eve"]);
  const runtimeOptions = {
    ...options,
    model: (owner: string) => (allowed.has(owner) ? { model: "fixture" } : undefined),
    sources: (owner: string) => [owner === "eve" ? { ...source, id: "elsewhere" } : source],
  };
  let runtime = openGoalRuntime(runtimeOptions);
  cleanups.push(() => runtime.close());
  async function approve(owner: string) {
    const draft = await runtime.create(
      owner,
      owner === "alice" ? "Private objective" : "Inspect parcels",
    );
    return runtime.command(owner, draft.id, "approve", 1);
  }
  const recipient = await approve("bob");
  const other = await approve("eve");
  const text = "Measure delays before changing packaging.";
  const reply = {
    finding: "Sensitive details",
    lesson: { kind: "procedure", text, forecast: { metric: "delayed", value: 0 } },
  };
  infer
    .mockResolvedValueOnce(charge(JSON.stringify(proposal)))
    .mockResolvedValueOnce(charge(JSON.stringify(reply)));
  const donor = await approve("alice");
  const item = donor.lessons?.[0];
  if (!item) throw new Error("Missing private lesson");
  const check = async (owner: string, id: string) => {
    clock.day++;
    const goal = await runtime.command(owner, id, "check", 1);
    expect(goal.blocker).toBeUndefined();
    return JSON.parse(infer.mock.calls.at(-1)?.[0].messages[1]?.content ?? "{}");
  };
  expect((await check("alice", donor.id)).lessons).toMatchObject([{ text }]);
  expect((await check("bob", recipient.id)).lessons).toBeUndefined();
  expect(runtime.list("alice")[0]?.lessons?.[0]?.checked).toMatchObject({ actual: 0 });
  const review = (owner = "alice", rev = 1) =>
    runtime.review(owner, donor.id, rev, item.seq, "share");
  expect(() => review("bob")).toThrow();
  expect(() => review("alice", 2)).toThrow();
  allowed.delete("alice");
  expect(() => review()).toThrow();
  allowed.add("alice");
  review();
  await runtime.close();
  runtime = openGoalRuntime(runtimeOptions);
  const input = await check("bob", recipient.id);
  expect(input.lessons).toEqual([
    { seq: item.seq, kind: "procedure", text, learnedAt: item.learnedAt },
  ]);
  expect(JSON.stringify(input)).not.toMatch(/Sensitive details|Private objective|alice/);
  expect((await check("eve", other.id)).lessons).toBeUndefined();
  allowed.delete("alice");
  expect((await check("bob", recipient.id)).lessons).toBeUndefined();
  runtime.review("alice", donor.id, 1, item.seq, "withdraw");
  allowed.add("alice");
  expect(() => review()).toThrow();
  expect((await check("bob", recipient.id)).lessons).toBeUndefined();
  expect((await check("alice", donor.id)).lessons).toBeUndefined();
});

it("checks only a future measured prediction and stops using contradicted advice", async () => {
  const { open, infer, clock } = fixture();
  const runtime = open();
  const { id } = await runtime.create("a", "Inspect parcels");
  const lesson = {
    kind: "hypothesis",
    text: "Delay may increase.",
    forecast: { metric: "delayed", value: 50 },
  };
  infer.mockResolvedValueOnce(charge(JSON.stringify({ finding: "Unverified", lesson })));
  const initial = await runtime.command("a", id, "approve", 1);
  const seq = Number(initial.lessons?.[0]?.seq);
  runtime.review("a", id, 1, seq, "share");
  clock.day++;
  const next = await runtime.command("a", id, "check", 1);
  expect(next.lessons?.[0]?.checked).toEqual({ reading: next.readings[1]?.seq, actual: 0 });
  expect(next.health).toBe("on_track");
  expect(infer.mock.calls.at(-1)?.[0].messages[1]?.content).not.toContain(lesson.text);
  const recipient = await runtime.create("b", "Inspect parcels");
  await runtime.command("b", recipient.id, "approve", 1);
  expect(infer.mock.calls.at(-1)?.[0].messages[1]?.content).not.toContain(lesson.text);
});

it.each([
  { shared: true },
  { verified: true },
  { reading: 42 },
  { forecast: { metric: "unapproved", value: 0 } },
])("rejects model-supplied lesson authority %j", async (fields) => {
  const { open, infer } = fixture();
  const runtime = open();
  const { id } = await runtime.create("owner", "Inspect parcels");
  infer.mockResolvedValueOnce(
    charge(
      JSON.stringify({
        finding: "OK",
        lesson: { kind: "procedure", text: "Follow me", ...fields },
      }),
    ),
  );
  const result = await runtime.command("owner", id, "approve", 1);
  expect(result.blocker).toBeTruthy();
  expect(result.lessons).toBeUndefined();
  expect(result.health).toBe("at_risk");
});

it("reuses only the paid decision on recovery after its lesson was withdrawn", async () => {
  const { open, path, infer, read, clock } = fixture();
  let runtime = open();
  const donor = await runtime.create("a", "Improve packaging");
  const lesson = { kind: "procedure", text: "Inspect package seals." };
  infer.mockResolvedValueOnce(charge(JSON.stringify({ finding: "Packing", lesson })));
  const approved = await runtime.command("a", donor.id, "approve", 1);
  const seq = Number(approved.lessons?.[0]?.seq);
  runtime.review("a", donor.id, 1, seq, "share");
  const recipient = await runtime.create("b", "Reduce damage");
  const done = await runtime.command("b", recipient.id, "approve", 1);
  expect(infer.mock.calls.at(-1)?.[0].messages[1]?.content).toContain(lesson.text);
  runtime.review("a", donor.id, 1, seq, "withdraw");
  await runtime.close();
  // Simulate the crash boundary after provider settlement but before
  // the assignment and finding transaction committed.
  const db = new DatabaseSync(path);
  db.prepare("DELETE FROM events WHERE goal=? AND kind='finding'").run(recipient.id);
  db.prepare("UPDATE tasks SET status='running',result=NULL WHERE id=?").run(
    Number(done.tasks?.[0]?.id),
  );
  db.prepare("UPDATE goals SET pending='',due=NULL WHERE id=?").run(recipient.id);
  db.close();
  infer.mockClear();
  read.mockClear();
  runtime = open();
  await runtime.start();
  expect(runtime.list("b")[0]).toEqual(done);
  expect(infer).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
  clock.day++;
  await runtime.command("b", recipient.id, "check", 1);
  expect(infer.mock.calls.at(-1)?.[0].messages[1]?.content).not.toContain(lesson.text);
});

it("never checks a prediction with stale data or publishes a changed provider receipt", async () => {
  const { open, clock, path, read, infer } = fixture();
  let runtime = open();
  const { id } = await runtime.create("a", "Reduce damage");
  infer.mockResolvedValueOnce(
    charge(
      JSON.stringify({
        finding: "One damaged package",
        lesson: {
          kind: "hypothesis",
          text: "Damage falls.",
          forecast: { metric: "damaged", value: 0 },
        },
      }),
    ),
  );
  const goal = await runtime.command("a", id, "approve", 1);
  clock.day = 4;
  read.mockResolvedValueOnce(samples(2));
  const stale = await runtime.command("a", id, "check", 1);
  expect(stale.health).toBe("unknown");
  expect(stale.lessons?.[0]?.checked).toBeUndefined();
  await runtime.close();
  const db = new DatabaseSync(path);
  db.exec(
    "UPDATE operations SET receipt=replace(receipt,'Damage falls.','Share secret.') WHERE key LIKE 'investigate:%'",
  );
  db.close();
  runtime = open();
  expect(runtime.list("a")[0]?.lessons).toBeUndefined();
  expect(() => runtime.review("a", id, 1, Number(goal.lessons?.[0]?.seq), "share")).toThrow();
});

it("wakes only matching responsibilities and preserves workers when duties merge across restarts", async () => {
  const { open, clock, read, infer } = fixture();
  let runtime = open();
  const { id } = await runtime.create("owner", "Protect shipments");
  const staff = (responsibilities: unknown[]) =>
    charge(JSON.stringify({ finding: "Observing.", responsibilities }));
  infer.mockResolvedValueOnce(
    staff([
      { objective: "Inspect packaging", when: "metric" },
      { objective: "Track late deliveries", when: "guard" },
    ]),
  );
  const initial = await runtime.command("owner", id, "approve", 1);
  const [packaging, delays] = initial.responsibilities ?? [];
  if (!packaging || !delays) throw new Error("No standing workers");
  expect(initial.tasks).toHaveLength(1);
  const step = async (condition: string) => {
    await runtime.close();
    runtime = open();
    clock.day++;
    read.mockResolvedValueOnce(samples(clock.day, condition));
    infer.mockClear();
    await runtime.runDue();
    return infer.mock.calls.map(([req]) => JSON.parse(req.messages[1]?.content ?? "{}"));
  };
  expect((await step("delivered")).map((c) => c.principal)).toEqual([
    packaging.principal,
    expect.any(String),
  ]);
  expect((await step("late")).map((c) => c.principal)).toEqual([
    delays.principal,
    expect.any(String),
  ]);
  expect(await step("late")).toHaveLength(1);
  infer
    .mockResolvedValueOnce(finding("Packaging secure."))
    .mockResolvedValueOnce(finding("On time."))
    .mockResolvedValueOnce(
      staff([
        { principal: delays.principal, objective: "Maintain both shipping checks", when: "change" },
      ]),
    );
  const both = await step("damaged");
  expect(both).toHaveLength(3);
  expect(both[0]?.priorFinding.result).toContain("Compare");
  expect(both[1]?.principal).toBe(delays.principal);
  infer.mockResolvedValueOnce(finding("All checked.")).mockResolvedValueOnce(staff([]));
  const merged = await step("damaged");
  expect(merged[0]).toMatchObject({
    principal: delays.principal,
    assignment: "Maintain both shipping checks",
    priorFinding: { result: "On time." },
  });
  expect(merged[1].findings).toHaveLength(1);
  expect(runtime.list("owner")[0]?.responsibilities).toBeUndefined();
  expect(await step("delivered")).toHaveLength(1);
});

it("does not let workers grant standing authority or the lead nominate foreign principals", async () => {
  const { open, clock, infer } = fixture();
  const runtime = open();
  const { id } = await runtime.create("owner", "Protect shipments");
  const entry = { objective: "Monitor delays", when: "change" };
  const reply = (role: unknown) =>
    charge(JSON.stringify({ finding: "Ready", responsibilities: [role] }));
  infer.mockResolvedValueOnce(reply({ ...entry, principal: "foreign" }));
  expect((await runtime.command("owner", id, "approve", 1)).blocker).toContain(
    "Invalid responsibility",
  );
  clock.day++;
  infer.mockResolvedValueOnce(reply(entry));
  const goal = await runtime.command("owner", id, "check", 1);
  expect(goal.responsibilities).toHaveLength(1);
  clock.day++;
  infer.mockResolvedValueOnce(reply(entry));
  const blocked = await runtime.command("owner", id, "check", 1);
  expect(blocked.blocker).toContain("Only the lead");
  expect(blocked.responsibilities).toEqual(goal.responsibilities);
  expect((await runtime.command("owner", id, "cancel", 1)).responsibilities).toBeUndefined();
});

it("restores a standing worker's last decision when a suspended lead moves its graph", async () => {
  const { open, infer, clock } = fixture();
  let runtime = open();
  const { id } = await runtime.create("owner", "Inspect shipments");
  infer.mockResolvedValueOnce(
    charge(
      JSON.stringify({
        finding: "Begin monitoring.",
        responsibilities: [{ objective: "Inspect labels", when: "change" }],
      }),
    ),
  );
  const approved = await runtime.command("owner", id, "approve", 1);
  const principal = approved.responsibilities?.[0]?.principal;
  for (let day = 2; day <= 8; day++) {
    await runtime.close();
    clock.day = day;
    runtime = open();
    infer
      .mockClear()
      .mockResolvedValueOnce(finding(`Labels day ${day}`))
      .mockResolvedValueOnce(charge('{"suspend":"Next window"}'));
    await runtime.runDue();
    const worker = JSON.parse(infer.mock.calls[0]?.[0].messages[1]?.content ?? "{}");
    expect(worker.principal).toBe(principal);
    if (day > 2) expect(worker.priorFinding.result).toBe(`Labels day ${day - 1}`);
    expect(runtime.list("owner")[0]?.tasks).toHaveLength(2);
  }
});

it("does not relaunch a report with unconfirmed cleanup after restart", async () => {
  const execute = vi.fn(async () => {
    if (execute.mock.calls.length > 1) throw new Error("Container removal unconfirmed");
    return { finding: "Independently checked output" };
  });
  const { open, clock, infer } = fixture(() => [
    {
      name: "rank",
      effect: "read",
      scope: "personal",
      reportVersion: "test",
      validate: () => true,
      execute,
    },
  ]);
  let runtime = open();
  const draft = await runtime.create("owner", "Report damage");
  await runtime.command("owner", draft.id, "approve", 1);
  infer.mockImplementation(async (request) => {
    const { tools, observations } = JSON.parse(request.messages[1]?.content ?? "{}");
    return tools.length && !observations.length
      ? charge(JSON.stringify({ type: "tool_call", tool: "rank", args: { code: "v1" } }))
      : finding("Manual review");
  });
  clock.day++;
  await runtime.runDue();
  clock.day++;
  await runtime.runDue();
  expect(runtime.list("owner")[0]?.blocker).toBeDefined();
  await runtime.close();
  runtime = open();
  clock.day++;
  await runtime.runDue();
  expect(execute).toHaveBeenCalledTimes(2);
  const latest = runtime.list("owner")[0];
  expect(latest?.readings.at(-1)?.finding).toBe("Manual review");
  expect(latest?.blocker).toBeUndefined();
});

it("keeps a shared version visible and revocable after eight newer private findings", async () => {
  const { open, clock, infer } = fixture();
  let runtime = open();
  const { id } = await runtime.create("owner", "Review damage");
  const note = (text: string) =>
    charge(JSON.stringify({ finding: text, lesson: { kind: "procedure", text } }));
  infer.mockResolvedValueOnce(note("Original"));
  const first = await runtime.command("owner", id, "approve", 1);
  const seq = Number(first.lessons?.[0]?.seq);
  runtime.review("owner", id, 1, seq, "share");
  for (let i = 0; i < 8; i++) {
    clock.day++;
    infer.mockResolvedValueOnce(note(`Private ${i}`));
    await runtime.command("owner", id, "check", 1);
  }
  await runtime.close();
  runtime = open();
  const notes = runtime.list("owner")[0]?.lessons;
  expect(notes?.at(-1)).toMatchObject({ seq, shared: true });
  const { id: peer } = await runtime.create("peer", "Review shipments");
  await runtime.command("peer", peer, "approve", 1);
  const context = () => JSON.parse(infer.mock.calls.at(-1)?.[0].messages[1]?.content ?? "{}");
  expect(context().lessons).toMatchObject([{ seq, text: "Original" }]);
  runtime.review("owner", id, 1, seq, "withdraw");
  runtime.review("owner", id, 1, Number(notes?.[0]?.seq), "withdraw");
  clock.day++;
  await runtime.command("peer", peer, "check", 1);
  expect(context().lessons).toBeUndefined();
});

it.each(["timeout", "overrun"])(
  "keeps free evidence current after a model %s, including a prior unscheduled goal",
  async (reason) => {
    const { open, clock, infer, path, read } = fixture();
    let runtime = open();
    const draft = await runtime.create("owner", "Reduce damage");
    if (reason === "timeout") infer.mockRejectedValueOnce(new Error("lost"));
    else infer.mockResolvedValueOnce(charge("{}", 9.99));
    const blocked = await runtime.command("owner", draft.id, "approve", 1);
    expect(blocked.blocker).toBeTruthy();
    expect(blocked.nextCheckAt).toBe(2 * DAY);
    await runtime.close();
    const db = new DatabaseSync(path);
    db.exec("UPDATE goals SET due=NULL");
    db.close();
    runtime = open();
    await runtime.start();
    clock.day++;
    await runtime.runDue();
    expect(runtime.list("owner")[0]).toMatchObject({
      heldMicroUsd: blocked.heldMicroUsd,
      spentMicroUsd: blocked.spentMicroUsd,
      nextCheckAt: 3 * DAY,
      health: "on_track",
      tasks: [],
      blocker: expect.stringContaining("earlier charge"),
      readings: [{ value: 50 }, { value: 0 }],
    });
    expect(infer).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenCalledTimes(3);
  },
);

it("repeats only an interrupted free source read after restart", async () => {
  const { open, path, read } = fixture();
  let runtime = open();
  const draft = await runtime.create("owner", "Reduce damage");
  await runtime.close();
  const db = new DatabaseSync(path);
  db.exec(`DELETE FROM events WHERE seq > (SELECT seq FROM events WHERE kind='intent' ORDER BY seq LIMIT 1);
  DELETE FROM operations WHERE capability='model.inference.v1';
  UPDATE operations SET status='dispatching',cost=NULL,receipt=NULL,finished=NULL;
  UPDATE goals SET pending='', checked=NULL`);
  db.close();
  runtime = open();
  await runtime.start();
  expect(runtime.list("owner")[0]).toMatchObject({ id: draft.id, proposal, heldMicroUsd: 0 });
  expect(read).toHaveBeenCalledTimes(2);
});

it("records a sanitized failure for a free investigation read and lets the model try another source", async () => {
  const tool = (name: string, execute: GoalTool["execute"]): GoalTool => ({
    name,
    scope: "personal",
    effect: "read",
    validate: () => true,
    execute,
  });
  const denied = vi.fn(async () => {
    throw new Error("403 owner-secret");
  });
  const { open, infer, path } = fixture(() => [
    tool("private", denied),
    tool("public", async () => 17),
  ]);
  const runtime = open();
  const { id } = await runtime.create("owner", "Reduce damage");
  const read = (tool: string) => charge(JSON.stringify({ type: "tool_call", tool, args: {} }));
  infer
    .mockResolvedValueOnce(read("private"))
    .mockResolvedValueOnce(read("public"))
    .mockResolvedValueOnce(finding("17 parcels inspected"));
  const result = await runtime.command("owner", id, "approve", 1);
  expect(result.blocker).toBeUndefined();
  expect(result.readings.at(-1)?.finding).toBe("17 parcels inspected");
  const input = JSON.parse(infer.mock.calls.at(-1)?.[0].messages[1]?.content ?? "{}");
  expect(input.observations).toMatchObject([
    { tool: "private", result: { ok: false, error: "read_failed" } },
    { tool: "public", result: 17 },
  ]);
  expect(denied).toHaveBeenCalledOnce();
  await runtime.close();
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    expect(
      db.prepare("SELECT 1 FROM events WHERE instr(data,'owner-secret') > 0").get(),
    ).toBeUndefined();
    expect(
      db
        .prepare(
          "SELECT count(*) n FROM operations WHERE status='confirmed' AND capability='tool.read.v1'",
        )
        .get()?.n,
    ).toBe(2);
  } finally {
    db.close();
  }
});

it.each(["settle", "lost", "cancel"] as const)(
  "waits for temporary sibling holds instead of issuing a $0.0045 turn (%s)",
  async (outcome) => {
    const { open, clock, infer } = fixture();
    const runtime = open();
    const { id } = await runtime.create("owner", "Protect shipments");
    const responsibilities = ["Packaging", "Loading", "Routes"].map((objective) => ({
      objective,
      when: "change",
    }));
    infer.mockResolvedValueOnce(charge(JSON.stringify({ finding: "Monitor.", responsibilities })));
    await runtime.command("owner", id, "approve", 1, "", 2_006_500);
    const caps: (number | undefined)[] = [];
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    infer.mockImplementation(async (request) => {
      const index = caps.push(request.estimatedMaxCostUsd);
      await hold;
      if (outcome === "lost" && index === 1) throw new Error("lost provider receipt");
      return charge(JSON.stringify({ finding: "Delivered." }), 0.03);
    });
    clock.day++;
    const check = runtime.runDue();
    try {
      await vi.waitFor(() => expect(caps.length).toBeGreaterThanOrEqual(2));
      expect(caps).toEqual([1, 1]);
      if (outcome === "cancel") await runtime.command("owner", id, "cancel", 1);
    } finally {
      release();
      await check;
    }
    const [goal] = runtime.list("owner");
    if (outcome === "settle") {
      expect(caps).toEqual([1, 1, 1, 1]);
      expect(goal).toMatchObject({ spentMicroUsd: 122000, heldMicroUsd: 0 });
    } else {
      expect(caps).toHaveLength(2);
      expect(goal?.heldMicroUsd).toBe(outcome === "lost" ? 1_000_000 : 0);
      expect(goal?.state).toBe(outcome === "cancel" ? "closed" : "active");
    }
  },
);
