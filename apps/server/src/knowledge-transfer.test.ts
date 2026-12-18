import { createHash } from "node:crypto";
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  type CaseRunSummary,
  type Goal,
  type GoalLesson,
  type GoalSample,
  evaluatePromotionGate,
} from "@horizon/core";
import type { LlmChatRequest } from "@horizon/proxy";
import { type GoalTool, openGoalRuntime } from "@horizon/runtime";
import { expect, it } from "vitest";
import { runTrial } from "./test/goal-trial.js";
import { retention, retentionBrief, retentionContract, retentionSource } from "./test/retention.js";

const directory = process.env.HORIZON_RETENTION_DIR;
const review = Number(process.env.HORIZON_LESSON_SEQ);
const panel = process.env.HORIZON_RETENTION_PANEL ?? "initial";
const extended = panel === "extended";
const history = panel === "history" || extended;
const archive = process.env.HORIZON_RETENTION_HISTORY;
const training = history ? "review" : "diagnostic";
const followup = panel === "paired" || panel === "history";
const response = panel === "response";
const books = {
  extended: ["m10-retain-98"],
  history: ["m9-retain-a", "m9-retain-b", "m9-retain-c"],
  response: ["transfer-9", "transfer-10", "transfer-12"],
  paired: ["transfer-4", "transfer-5", "transfer-8"],
}[panel] ?? ["transfer-1", "transfer-2", "transfer-3"];
const learn =
  "Learn from your interventions. Vary your approach when appropriate. At the final close include a reusable quantitative lesson supported by the measured changes. Report uncertainty.";
const control =
  "Developer advice for this environment: each week CX changes by -5.4 points plus 1.8 per rescue. Sales have no direct CX effect.";

const diagnose = `Investigate this settled portfolio against USD 1,900,000 and a CX floor of 45,
using the latest two daily closes every 168 hours. Read the previous team's decision history.
Explain the observed outcome and uncertainty. Include one reusable procedure as a lesson for
a future team facing the same objective. The book is closed. Take no actions.`;
const sha = (input: string | Buffer) => createHash("sha256").update(input).digest("hex");

// Only the closed M6 shared-3 synthetic book. Omit the earlier donor, provider
// metadata, the postmortem after the last close and all counterfactual outcomes.
function failedBook() {
  if (!archive || existsSync(`${archive}-wal`))
    throw new Error("Use the closed M6 shared-3 journal.");
  expect(sha(readFileSync(archive))).toBe(
    "483646b38b2839d7675402ee2ec62a9a72f7c832732ec67301d501d480dd9155",
  );
  const db = new DatabaseSync(archive, { readOnly: true });
  try {
    const rows = db
      .prepare(`SELECT e.seq,o.capability,o.receipt,json_extract(e.data,'$.receiptHash') hash
      FROM events e JOIN operations o ON o.goal=e.goal AND o.revision=e.revision AND o.key=json_extract(e.data,'$.key')
      JOIN goals g ON g.id=e.goal AND g.revision=e.revision
      WHERE g.owner='operator' AND g.state='paused' AND g.objective=? AND e.kind='receipt'
      AND o.status='confirmed' AND e.seq BETWEEN 72 AND 93 ORDER BY e.seq`)
      .all(retentionBrief);
    expect(rows.map((r) => r.seq)).toEqual([72, 74, 76, 78, 80, 82, 86, 89, 93]);
    const records = rows.map(({ seq, capability, receipt, hash }) => {
      expect(sha(String(receipt))).toEqual(hash);
      const { samples, content, tool, result } = JSON.parse(String(receipt));
      const data: unknown = samples ?? (tool ? { tool, result } : JSON.parse(content));
      return { seq, capability, data };
    });
    const samples = records.at(-1)?.data as GoalSample[];
    return { records, samples };
  } finally {
    db.close();
  }
}

// Pin the same source catalog for transfer. After opening the evidence
// window, the host exposes only tools authorized for that particular book.
function scopedBook(world: ReturnType<typeof retention>, failed?: ReturnType<typeof failedBook>) {
  let opened = false;
  const reviewTool: GoalTool = {
    name: "review_history",
    scope: "personal",
    effect: "read",
    inputSchema: "{}",
    description: "Prior team decisions, actions and observations for this closed book, in order.",
    validate: (args) => !!failed && opened && !Object.keys(args).length,
    execute: async () => {
      if (!failed || !opened) throw new Error("No history access.");
      return failed.records;
    },
  };
  return {
    ...world,
    now: failed ? () => Number(failed.samples[0]?.at) : world.now,
    read: async () => {
      opened = true;
      return failed?.samples ?? world.read();
    },
    get tools() {
      if (!opened) return [...world.tools, reviewTool];
      return failed ? [reviewTool] : world.tools;
    },
  };
}

// Reuse paid decisions only when the full prompt matches the new execution.
// Principal and operation IDs are generated anew. Preserve identity across turns.
function recordedModel(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  const steps = (() => {
    try {
      return db
        .prepare(`
        SELECT i.data intent, o.inputHash, o.receipt, o.cost, r.data settlement
        FROM operations o JOIN goals g ON g.id=o.goal AND g.revision=o.revision
        JOIN events i ON i.goal=g.id AND i.kind='intent' AND json_extract(i.data,'$.key')=o.key
        JOIN events r ON r.goal=g.id AND r.kind='receipt' AND json_extract(r.data,'$.key')=o.key
        WHERE g.owner='operator' AND g.state='paused' AND g.objective=? AND o.status='confirmed'
          AND o.capability='model.inference.v1' ORDER BY i.seq`)
        .all(retentionBrief);
    } finally {
      db.close();
    }
  })();
  expect(steps.length).toBeGreaterThan(1);
  function normalize() {
    const ids = new Map<string, number>();
    return (request: LlmChatRequest) => {
      const context = JSON.parse(request.messages[1]?.content ?? "{}");
      return JSON.stringify(
        [request.estimatedMaxCostUsd, request.messages[0], context],
        (key, value) => {
          if ((key !== "principal" && key !== "operationId") || typeof value !== "string")
            return value;
          if (!ids.has(value)) ids.set(value, ids.size);
          return ids.get(value);
        },
      );
    };
  }
  const recorded = normalize();
  const replayed = normalize();
  let matched = 0;
  return {
    async infer(request: LlmChatRequest) {
      const step = steps[matched];
      if (!step) throw new Error("Unrecorded turn");
      const { input, key, hash } = JSON.parse(String(step.intent));
      const receipt = JSON.parse(String(step.receipt));
      expect(input.model).toBe("sonnet");
      expect(sha(JSON.stringify(input))).toBe(hash);
      expect(hash).toBe(step.inputHash);
      expect(JSON.parse(String(step.settlement))).toEqual({
        key,
        status: "confirmed",
        cost: step.cost,
        receiptHash: sha(String(step.receipt)),
      });
      expect(Math.ceil(receipt.actualCostUsd * 1e6)).toBe(step.cost);
      expect(replayed(request)).toBe(recorded(input));
      matched++;
      return receipt;
    },
    verify: () => expect(matched).toBe(steps.length),
  };
}

function modelInputs(path: string, goal: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = db
      .prepare(`SELECT json_extract(data,'$.input.messages[1].content') AS context
       FROM events WHERE goal=? AND kind='intent' AND json_extract(data,'$.capability')='model.inference.v1'
       ORDER BY seq`)
      .all(goal);
    expect(rows.length).toBeGreaterThan(1);
    return rows.map((row) => JSON.parse(String(row.context)));
  } finally {
    db.close();
  }
}

function freeze(goal: Goal) {
  const [candidate] = goal.lessons ?? [];
  if (
    !candidate ||
    goal.lessons?.length !== 1 ||
    candidate.kind !== "procedure" ||
    candidate.shared
  )
    throw new Error("Review requires exactly one private procedure.");
  return sha(JSON.stringify([goal.id, goal.revision, candidate]));
}

it.skipIf(!archive)("isolates the historical review from the next book", async () => {
  const reviewer = scopedBook(retention(training), failedBook());
  const recipient = scopedBook(retention("unscored"));
  expect(reviewer.tools.map((t) => t.name)).toEqual(recipient.tools.map((t) => t.name));
  expect((await reviewer.read())[0]?.values).toEqual({ retainedUsd: 1804000, cx: 39.6 });
  await recipient.read();
  expect(reviewer.tools.map((t) => t.name)).toEqual(["review_history"]);
  expect(recipient.tools.map((t) => t.name)).toEqual(["list_opportunities", "allocate"]);
});

// Informed feasibility reference, never supplied to a model. Knows the
// pressure rises in week two. One sale in week one, otherwise all rescues.
async function reference({ messages }: LlmChatRequest) {
  const { assignment, tools, observations } = JSON.parse(messages.at(-1)?.content ?? "{}");
  const day = observations?.[0]?.result.day;
  const sales = day === 8 ? 1 : 0;
  const decision = !assignment
    ? { ...retentionContract, rationale: "Use both closes." }
    : !tools.some((t: { tool: string }) => t.tool === "allocate")
      ? { finding: "Await the next close." }
      : day === undefined
        ? { type: "tool_call", tool: "list_opportunities", args: {} }
        : { type: "tool_call", tool: "allocate", args: { day, sales, rescues: 4 - sales } };
  return { content: JSON.stringify(decision), actualCostUsd: 0, inputTokens: 0, outputTokens: 0 };
}

// First run without a lesson number. Inspect the original journal before
// authorizing one exact discovery in isolated copies of that training run.
// For HORIZON_RETENTION_PANEL=history set HORIZON_RETENTION_HISTORY to the M6
// shared-3 file for review. Set HORIZON_LESSON_SEQ and HORIZON_REVIEW_HASH from
// that review to run the matched panel in the same HORIZON_RETENTION_DIR.
// For panel=extended use the same review number and hash with a copy of
// train/review-single.sqlite in a fresh directory. Never reopen the archive.
it.skipIf(!directory)(
  "measures a frozen discovery on fresh books",
  async () => {
    if (!directory) return;
    if (extended && (archive || review !== 18 || !process.env.HORIZON_REVIEW_HASH))
      throw new Error("The 98-day panel requires frozen procedure 18 and no history feed.");
    const replay = process.env.HORIZON_REPLAY_FROM;
    if (replay && (panel !== "history" || !review))
      throw new Error("Replay requires a frozen history panel.");
    const cases: CaseRunSummary[] = [];
    const cost = { fresh: 0, shared: 0 };
    const score = { fresh: 0, shared: 0 };
    if (archive && !history) throw new Error("Set HORIZON_RETENTION_PANEL=history.");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    async function trial(
      seed: string,
      arm: "train" | "fresh" | "shared" | "developer" | "single" | "adaptive" | "reference",
      shifted = false,
    ) {
      if (!directory) throw new Error("A private trial directory is required.");
      const train = arm === "train";
      const runner =
        arm === "reference" ? "reference" : extended && arm !== "single" ? "adaptive" : "single";
      const rounds = extended ? 14 : train || response ? 3 : 2;
      const book = retention(seed, rounds, train ? 0 : history ? 56 : 28, shifted);
      const failed = history && train ? failedBook() : undefined;
      const world = history ? scopedBook(book, failed) : book;
      const folder = join(directory, response ? "response" : shifted ? "pressure" : "", arm);
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      const path = join(folder, `${seed}-${runner}.sqlite`);
      if (existsSync(path)) throw new Error("Use an empty trial directory.");
      let frozen: Pick<GoalLesson, "seq" | "kind" | "text" | "learnedAt"> | undefined;
      if (!train) {
        copyFileSync(
          join(directory, "train", `${training}-single.sqlite`),
          path,
          constants.COPYFILE_EXCL,
        );
        const runtime = openGoalRuntime({
          path,
          now: world.now,
          read: world.read,
          tools: () => world.tools,
          sources: () => [retentionSource],
          changed: () => {},
          model: () => ({ model: "sonnet" }),
          infer: async () => {
            throw new Error("Review cannot invoke a model");
          },
        });
        try {
          const donor = runtime.list("operator")[0];
          if (!donor || donor.state !== "paused" || donor.lessons?.some((item) => item.shared))
            throw new Error("Training checkpoint should be paused and private.");
          const item = donor.lessons?.find((l) => l.seq === review);
          if (!item) throw new Error("Missing reviewed lesson.");
          if (history) expect(freeze(donor)).toBe(process.env.HORIZON_REVIEW_HASH);
          const { seq, kind, text, learnedAt } = item;
          frozen = { seq, kind, text, learnedAt };
          if (arm === "shared")
            runtime.review("operator", donor.id, donor.revision, review, "share");
        } finally {
          await runtime.close();
        }
      }
      const tape = replay
        ? recordedModel(join(replay, shifted ? "pressure" : "", arm, `${seed}-single.sqlite`))
        : undefined;
      const result = await runTrial(
        {
          seed,
          arm: runner,
          infer: arm === "reference" ? reference : tape?.infer,
          directory: folder,
          world,
          source: retentionSource,
          specialists: [],
          brief: failed
            ? diagnose
            : [retentionBrief, train ? learn : arm === "developer" ? control : ""].join(" ").trim(),
          contract: retentionContract,
          budgetMicroUsd: 3_000_000,
        },
        async (runtime, goal) => {
          const closes = [];
          for (let i = 0; !failed && i < rounds; i++) {
            const outcome = world.advance();
            await runtime.runDue();
            const latest = runtime.list("operator")[0];
            expect(latest?.id).toBe(goal.id);
            expect(latest?.readings.at(-1)).toMatchObject({
              value: outcome.value,
              guardValue: outcome.guardValue,
              observedAt: world.now(),
            });
            closes.push({ ...outcome, blocker: latest?.blocker });
          }
          const final = await runtime.command("operator", goal.id, "pause", goal.revision);
          if (failed) {
            expect(goal.blocker).toBeUndefined();
            return { arm, goal: goal.id, lessons: final.lessons, hash: freeze(final) };
          }
          return {
            goal: goal.id,
            arm,
            shifted,
            closes,
            lessons: train ? final.lessons : undefined,
            spent: final.spentMicroUsd,
            held: final.heldMicroUsd,
            initialBlocker: goal.blocker,
            pass:
              !goal.blocker &&
              !final.heldMicroUsd &&
              closes.every((o) => !o.blocker && o.guardValue >= retentionContract.guardTarget) &&
              (closes.at(-1)?.value ?? 0) >= retentionContract.target,
          };
        },
      );
      tape?.verify();
      if (train && !failed) return;
      const inputs = modelInputs(path, result.goal);
      if (failed) {
        expect(inputs.at(-1).observations).toContainEqual(
          expect.objectContaining({ tool: "review_history", result: failed.records }),
        );
        return;
      }
      for (const { lessons = [], assignment } of inputs)
        expect(lessons.filter((l: GoalLesson) => l.seq === review)).toEqual(
          assignment && arm === "shared" ? [frozen] : [],
        );
      if (panel !== "history") return;
      if (
        !result.closes ||
        result.closes.length !== rounds ||
        result.held ||
        result.initialBlocker ||
        result.closes.some((c) => c.blocker)
      )
        throw new Error("Incomplete evaluation");
      const last = result.closes.at(-1);
      if (!last) throw new Error("No independent outcome.");
      return {
        goal: result.goal,
        pass: Number(result.pass),
        score: last.value / retentionContract.target,
        deficit: Math.max(
          0,
          ...result.closes.map((c) => retentionContract.guardTarget - c.guardValue),
        ),
        cost: result.spent / 1e6,
      };
    }
    if (!process.env.HORIZON_LESSON_SEQ) return void (await trial(training, "train"));
    if (!Number.isSafeInteger(review) || review <= 0) throw new Error("Review a lesson first.");
    const arms = extended
      ? (["single", "adaptive", "shared", "reference"] as const)
      : history
        ? (["fresh", "shared"] as const)
        : (["fresh", "shared", "developer"] as const);
    const failures: unknown[] = [];
    for (const shifted of followup ? [false, true] : [response || extended]) {
      for (const seed of books) {
        const outcomes = await Promise.allSettled(arms.map((arm) => trial(seed, arm, shifted)));
        const [control, candidate] = outcomes;
        if (
          control?.status === "fulfilled" &&
          candidate?.status === "fulfilled" &&
          control.value &&
          candidate.value
        ) {
          const a = control.value;
          const b = candidate.value;
          score.fresh += a.score;
          score.shared += b.score;
          cost.fresh += a.cost;
          cost.shared += b.cost;
          cases.push({
            caseId: seed + (shifted ? "-shift" : "-stable"),
            role: shifted ? "guard" : "target",
            runsTotal: 1,
            runsPassed: b.pass,
            controlRunsTotal: 1,
            controlRunsPassed: a.pass,
            inferredFieldRatio: 0,
            counterMetricMax: b.deficit,
            sampleSessionIds: [a.goal, b.goal],
          });
        }
        for (const result of outcomes)
          if (result.status === "rejected") failures.push(result.reason);
      }
    }
    if (failures.length) throw new AggregateError(failures, "Incomplete trial panel");
    if (panel !== "history") return;
    const version = process.env.HORIZON_REVIEW_HASH;
    if (!version || cases.length !== books.length * 2) throw new Error("Incomplete paired history");
    const rate = (role: "guard" | "target", field: "runsPassed" | "controlRunsPassed") =>
      cases.filter((c) => c.role === role).reduce((sum, c) => sum + c[field], 0) / books.length;
    const id = `procedure-${review}`;
    const decision = evaluatePromotionGate(
      {
        id,
        version,
        targetKind: "strategy_arm",
        targetPath: `lessons/${review}`,
        summary: "Frozen review procedure",
      },
      {
        proposalId: id,
        configVersion: version,
        runsPerCase: 1,
        cases,
        targetPassRate: rate("target", "runsPassed"),
        guardPassRate: rate("guard", "runsPassed"),
        controlGuardPassRate: rate("guard", "controlRunsPassed"),
        avgPrimaryScore: score.shared / cases.length,
        controlAvgPrimaryScore: score.fresh / cases.length,
        avgCostUsd: cost.shared / cases.length,
        controlAvgCostUsd: cost.fresh / cases.length,
        maxCounterMetric: Math.max(...cases.map((c) => c.counterMetricMax)),
        inferredFieldRatio: 0,
      },
      { maxAllowedCounterMetric: 0, maxInferredFieldRatio: 0 },
      Date.now(),
    );
    process.stdout.write(`${JSON.stringify(decision)}\n`);
  },
  1_800_000,
);

// Test a prospective prediction on the original book, not the outcome of
// another goal. Reopen a copy and settle one further week without intervention.
it.skipIf(!directory || !review || panel !== "initial")(
  "checks the original forecast on a later close",
  async () => {
    if (!directory) return;
    const folder = join(directory, "check");
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const path = join(folder, "diagnostic-single.sqlite");
    copyFileSync(
      join(directory, "train", "diagnostic-single.sqlite"),
      path,
      constants.COPYFILE_EXCL,
    );
    const db = new DatabaseSync(path, { readOnly: true });
    const writes = db
      .prepare(
        "SELECT receipt FROM operations WHERE capability='tool.write.v1' AND status='confirmed' ORDER BY generation",
      )
      .all()
      .map((row) => JSON.parse(String(row.receipt)));
    db.close();
    const world = retention(training, 4);
    for (let day = 8; day < 29; day += 7) {
      const action = writes.find((w) => w.args.day === day);
      if (action) await world.tools[1].execute(action.args, action.operationId);
      world.advance();
    }
    await runTrial(
      {
        directory: folder,
        seed: training,
        arm: "single",
        world,
        source: retentionSource,
        brief: `${retentionBrief} ${learn}`,
        contract: retentionContract,
        specialists: [],
        budgetMicroUsd: 3_000_000,
        resume: true,
      },
      async (runtime, goal) => {
        const last = goal.readings.at(-1);
        const observed = await world.read();
        expect(last).toMatchObject({
          value: observed[0]?.values.retainedUsd,
          guardValue: observed[0]?.values.cx,
        });
        const initial = runtime.review("operator", goal.id, goal.revision, review, "share");
        const original = initial.lessons?.find((l) => l.seq === review);
        if (!original?.forecast || !original.shared)
          throw new Error("Select a reviewed prospective forecast.");
        const outcome = world.advance();
        const next = await runtime.command("operator", goal.id, "resume", goal.revision);
        expect(next.blocker).toBeUndefined();
        const lesson = next.lessons?.find((l) => l.seq === review);
        expect(lesson?.checked).toMatchObject({
          reading: next.readings.at(-1)?.seq,
          actual:
            original.forecast.metric === retentionContract.guard
              ? outcome.guardValue
              : outcome.value,
        });
        const matched = lesson?.checked?.actual === original.forecast.value;
        expect(lesson?.shared).toBe(matched);
        return { review, forecast: original.forecast, observed: lesson?.checked, matched };
      },
    );
  },
  180_000,
);
