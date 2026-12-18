import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { canonicalIdempotencyKey, openGoalRuntime } from "@horizon/runtime";
import { expect, it, onTestFinished } from "vitest";
import { revenueOps } from "./test/revenue-ops.js";

const digest = (input: unknown) => createHash("sha256").update(JSON.stringify(input)).digest("hex");

function journal(path: string, cut?: number) {
  const end = cut ?? Number.MAX_SAFE_INTEGER;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = (sql: string) => db.prepare(sql).all();
    const [goal] = rows("SELECT id,revision,objective,owner FROM goals");
    if (!goal || goal.owner !== "operator") throw new Error("Missing trial owner");
    const facts =
      rows(`SELECT kind,generation,at,data FROM events WHERE seq<${end} AND kind NOT IN ('intent','receipt','approve')
      ORDER BY generation,kind,json_extract(data,'$.task')`);
    const event = (kind: string) => JSON.parse(String(facts.find((e) => e.kind === kind)?.data));
    const source = event("source");
    const proposal = event("proposal");
    const grant = JSON.parse(
      String(rows(`SELECT data FROM events WHERE kind='approve' AND seq<${end}`)[0]?.data),
    );
    const { budgetMicroUsd } = grant;
    const seq = rows("SELECT min(seq) seq FROM events WHERE kind='reading'")[0]?.seq;
    expect(grant).toMatchObject({
      owner: goal.owner,
      baselineHash: digest({ ...event("reading"), seq }),
      contractHash: digest({ ...goal, source, proposal, evaluator: "window.v1", budgetMicroUsd }),
    });
    const crewId = String(goal.id);
    // The task table holds final results, not historical snapshots.
    const tasks = cut ? [] : rows("SELECT * FROM tasks ORDER BY id");
    const ids = [...new Set(tasks.map((t) => String(t.principal)))];
    // Sibling completion order can vary. Compare each accepted operation by its key.
    const operations = rows(`SELECT o.*,i.seq,i.data intent,r.data settlement FROM operations o
      LEFT JOIN events i ON i.kind='intent' AND json_extract(i.data,'$.key')=o.key
      LEFT JOIN events r ON r.kind='receipt' AND r.seq<${end} AND json_extract(r.data,'$.key')=o.key
      ${cut ? `WHERE i.seq<=${cut} ORDER BY i.seq` : "ORDER BY o.generation,o.key"}`).map((o) => {
      const { input, assignment, hash, capability, reserve } = JSON.parse(String(o.intent));
      const key = String(o.key);
      const intent = { inputHash: hash, capability, reserved: reserve };
      expect(o).toMatchObject(intent);
      expect(hash).toBe(digest(input));
      const request = { key, at: o.accepted, capability, assignment, input, reserve };
      if (cut && input.messages) {
        const principal = JSON.parse(input.messages[1].content).principal;
        if (principal && !ids.includes(principal)) ids.push(principal);
      }
      if (o.seq === cut) {
        expect(capability).toBe("model.inference.v1");
        return { ...request, receipt: null, cost: null };
      }
      expect(o.status).toBe("confirmed");
      const receipt = JSON.parse(String(o.receipt));
      const { cost, status } = o;
      const settlement = { key, status, cost, receiptHash: digest(receipt) };
      expect(JSON.parse(String(o.settlement))).toEqual(settlement);
      if (input.operationId) {
        const { tool: actionType, args } = input;
        const identity = { crewId, logicalOpKey: key, actionType, args };
        expect(input.operationId).toBe(canonicalIdempotencyKey(identity));
        ids.push(input.operationId);
      }
      return { ...request, receipt, cost };
    });
    const objective = String(goal.objective);
    return { source, objective, budgetMicroUsd, ids, tasks, facts, operations };
  } finally {
    db.close();
  }
}

// HORIZON_REPLAY_REVOPS=/path/to/b-adaptive.sqlite node_modules/.bin/vitest run apps/server/src/goal-replay.test.ts
const path = process.env.HORIZON_REPLAY_REVOPS;
it.skipIf(!path)("replays a closed RevenueOps journal without contacting a provider", () =>
  replay(),
);

// Set HORIZON_REPLAY_FORK=1 with either #55 journal to stop at the last
// model intent before the day 15 write. Never feed its response back into a fork.
const checkpoints = [
  { file: "b-single.sqlite", seq: 47, hold: [1788102, 40.7], patch: [1916102, 47.9] },
  { file: "b-adaptive.sqlite", seq: 43, hold: [1735102, 37.1], patch: [1863102, 44.3] },
];
if (process.env.HORIZON_REPLAY_FORK === "1") {
  it.each(["hold", "patch"] as const)(
    "settles the day 15 %s alternative from the same history",
    async (choice) => {
      const point = checkpoints.find((p) => p.file === basename(path ?? ""));
      if (!point) throw new Error("Use #55 b-single.sqlite or b-adaptive.sqlite.");
      expect(await replay(choice, point.seq)).toEqual(point[choice]);
    },
  );
}

async function replay(choice?: "hold" | "patch", cut?: number) {
  const [, seed, arm] =
    /^([ab])-(single|specialists|adaptive)\.sqlite$/.exec(basename(path ?? "")) ?? [];
  if (!path || (seed !== "a" && seed !== "b"))
    throw new Error("Use an original RevenueOps journal filename.");
  const saved = journal(path, cut);
  const turns = saved.operations.filter((o) => o.capability === "model.inference.v1");
  const assignment = (messages: readonly { content: string }[]) =>
    JSON.parse(messages[1]?.content ?? "{}").assignment;
  const world = revenueOps(seed);
  const tmp = mkdtempSync(join(tmpdir(), "revops-replay-"));
  const scratch = join(tmp, "replay.sqlite");
  onTestFinished(() => rmSync(tmp, { recursive: true, force: true }));
  let branched = false;
  const stop = {
    content: JSON.stringify({ finding: "Wait for the close." }),
    inputTokens: 0,
    outputTokens: 0,
    actualCostUsd: 0,
  };
  const runtime = openGoalRuntime({
    path: scratch,
    now: world.now,
    read: world.read,
    tools: () => world.tools,
    sources: () => [saved.source],
    changed: () => {},
    maxTasks: arm === "single" ? 1 : 5,
    model: () => ({ model: "sonnet" }),
    infer: async ({ messages }) => {
      if (branched) return stop;
      const question = assignment(messages);
      const index = turns.findIndex((t) => assignment(t.input.messages) === question);
      const turn = index < 0 ? undefined : turns.splice(index, 1)[0];
      if (!turn) throw new Error("No recorded decision for this assignment");
      if (!choice || turn.receipt !== null) return turn.receipt;
      branched = true;
      if (choice === "hold") return stop;
      const { observations } = JSON.parse(messages[1]?.content ?? "{}");
      const { rows, day, slots } = observations.find(
        (o: { tool: string }) => o.tool === "list_customer_health",
      ).result;
      const actions = Object.fromEntries(
        rows
          .filter((row: { p95Ms: number }) => row.p95Ms > 500)
          .slice(0, slots)
          .map((row: { id: string }) => [row.id, "patch"]),
      );
      return {
        ...stop,
        content: JSON.stringify({ type: "tool_call", tool: "allocate", args: { day, actions } }),
      };
    },
  });
  let close: number[] | undefined;
  try {
    const { id, revision } = await runtime.create("operator", saved.objective);
    await runtime.command("operator", id, "approve", revision, "", saved.budgetMicroUsd);
    for (const day of [8, 15]) {
      const { plan, value, guardValue } = world.advance();
      const write = saved.operations.find(
        (o) => o.capability === "tool.write.v1" && o.input.args.day === day,
      );
      if (day === 15 && choice) {
        expect(branched).toBe(true);
        expect(Object.keys(plan)).toHaveLength(choice === "hold" ? 0 : 4);
        close = [value, Number(guardValue.toFixed(1))];
      } else expect(plan).toEqual(write?.input.args.actions ?? {});
      await runtime.runDue();
      const latest = runtime.list("operator")[0];
      if (choice) {
        expect(latest?.blocker).toBeUndefined();
        expect(latest?.heldMicroUsd).toBe(0);
      }
      expect(latest?.readings.at(-1)).toMatchObject({ observedAt: world.now(), value, guardValue });
    }
    expect(turns).toHaveLength(0);
  } finally {
    await runtime.close();
  }
  // Only freshly generated identities vary. All prompts, receipts and permissions must still match.
  const replay = journal(scratch, cut);
  expect(replay.ids.length).toBe(saved.ids.length);
  let text = JSON.stringify(replay);
  replay.ids.forEach((id, i) => {
    text = text.replaceAll(id, saved.ids[i] ?? "");
  });
  expect(JSON.parse(text)).toEqual(saved);
  return close;
}
