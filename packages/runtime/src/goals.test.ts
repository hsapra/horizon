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
import { GoalStore } from "./goal-store.js";
import { openGoalRuntime } from "./goals.js";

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

function fixture() {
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
