import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { canonicalIdempotencyKey, openGoalRuntime } from "@horizon/runtime";
import { expect, it, onTestFinished } from "vitest";
import { revenueOps } from "./test/revenue-ops.js";

const digest = (input: unknown) => createHash("sha256").update(JSON.stringify(input)).digest("hex");

function journal(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = (sql: string) => db.prepare(sql).all();
    const [goal] = rows("SELECT id,revision,objective,owner FROM goals");
    if (!goal || goal.owner !== "operator") throw new Error("Missing trial owner");
    const facts =
      rows(`SELECT kind,generation,at,data FROM events WHERE kind NOT IN ('intent','receipt','approve')
      ORDER BY generation,kind,json_extract(data,'$.task')`);
    const event = (kind: string) => JSON.parse(String(facts.find((e) => e.kind === kind)?.data));
    const source = event("source");
    const proposal = event("proposal");
    const grant = JSON.parse(String(rows("SELECT data FROM events WHERE kind='approve'")[0]?.data));
    const { budgetMicroUsd } = grant;
    const seq = rows("SELECT min(seq) seq FROM events WHERE kind='reading'")[0]?.seq;
    expect(grant).toMatchObject({
      owner: goal.owner,
      baselineHash: digest({ ...event("reading"), seq }),
      contractHash: digest({ ...goal, source, proposal, evaluator: "window.v1", budgetMicroUsd }),
    });
    const crewId = String(goal.id);
    const tasks = rows("SELECT * FROM tasks ORDER BY id");
    const ids = [...new Set(tasks.map((t) => String(t.principal)))];
    // Sibling completion order can vary. Compare each accepted operation by its key.
    const operations = rows(`SELECT o.*,i.data intent,r.data settlement FROM operations o
      LEFT JOIN events i ON i.kind='intent' AND json_extract(i.data,'$.key')=o.key
      LEFT JOIN events r ON r.kind='receipt' AND json_extract(r.data,'$.key')=o.key
      ORDER BY o.generation,o.key`).map((o) => {
      const { input, assignment, hash, capability, reserve } = JSON.parse(String(o.intent));
      const receipt = JSON.parse(String(o.receipt));
      const key = String(o.key);
      const intent = { inputHash: hash, capability, reserved: reserve, status: "confirmed" };
      expect(o).toMatchObject(intent);
      expect(hash).toBe(digest(input));
      const { cost, status } = o;
      const settlement = { key, status, cost, receiptHash: digest(receipt) };
      expect(JSON.parse(String(o.settlement))).toEqual(settlement);
      if (input.operationId) {
        const { tool: actionType, args } = input;
        const identity = { crewId, logicalOpKey: key, actionType, args };
        expect(input.operationId).toBe(canonicalIdempotencyKey(identity));
        ids.push(input.operationId);
      }
      return { key, at: o.accepted, capability, assignment, input, receipt, cost, reserve };
    });
    const objective = String(goal.objective);
    return { source, objective, budgetMicroUsd, ids, tasks, facts, operations };
  } finally {
    db.close();
  }
}

// HORIZON_REPLAY_REVOPS=/path/to/b-adaptive.sqlite node_modules/.bin/vitest run apps/server/src/goal-replay.test.ts
const path = process.env.HORIZON_REPLAY_REVOPS;
it.skipIf(!path)("replays a closed RevenueOps journal without contacting a provider", async () => {
  const [, seed, arm] =
    /^([ab])-(single|specialists|adaptive)\.sqlite$/.exec(basename(path ?? "")) ?? [];
  if (!path || (seed !== "a" && seed !== "b"))
    throw new Error("Use an original RevenueOps journal filename.");
  const saved = journal(path);
  const turns = saved.operations.filter((o) => o.capability === "model.inference.v1");
  const assignment = (messages: readonly { content: string }[]) =>
    JSON.parse(messages[1]?.content ?? "{}").assignment;
  const world = revenueOps(seed);
  const tmp = mkdtempSync(join(tmpdir(), "revops-replay-"));
  const scratch = join(tmp, "replay.sqlite");
  onTestFinished(() => rmSync(tmp, { recursive: true, force: true }));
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
      const question = assignment(messages);
      const index = turns.findIndex((t) => assignment(t.input.messages) === question);
      if (index < 0) throw new Error("No recorded decision for this assignment");
      return turns.splice(index, 1)[0]?.receipt;
    },
  });
  try {
    const { id, revision } = await runtime.create("operator", saved.objective);
    await runtime.command("operator", id, "approve", revision, "", saved.budgetMicroUsd);
    for (const day of [8, 15]) {
      const { plan, value, guardValue } = world.advance();
      const write = saved.operations.find(
        (o) => o.capability === "tool.write.v1" && o.input.args.day === day,
      );
      expect(plan).toEqual(write?.input.args.actions ?? {});
      await runtime.runDue();
      const latest = runtime.list("operator")[0]?.readings.at(-1);
      expect(latest).toMatchObject({ observedAt: world.now(), value, guardValue });
    }
    expect(turns).toHaveLength(0);
  } finally {
    await runtime.close();
  }
  // Only freshly generated identities vary. All prompts, receipts and permissions must still match.
  const replay = journal(scratch);
  expect(replay.ids.length).toBe(saved.ids.length);
  let text = JSON.stringify(replay);
  replay.ids.forEach((id, i) => {
    text = text.replaceAll(id, saved.ids[i] ?? "");
  });
  expect(JSON.parse(text)).toEqual(saved);
});
