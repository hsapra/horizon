import { constants, copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openGoalRuntime } from "@horizon/runtime";
import { expect, it } from "vitest";
import { runTrial } from "./test/goal-trial.js";
import { retention, retentionBrief, retentionContract, retentionSource } from "./test/retention.js";

const directory = process.env.HORIZON_RETENTION_DIR;
const review = Number(process.env.HORIZON_LESSON_SEQ);
const training = "diagnostic";
const panel = process.env.HORIZON_RETENTION_PANEL ?? "initial";
const followup = panel === "paired";
const response = panel === "response";
const books = response
  ? ["transfer-9", "transfer-10", "transfer-12"]
  : followup
    ? ["transfer-4", "transfer-5", "transfer-8"]
    : ["transfer-1", "transfer-2", "transfer-3"];
const learn =
  "Learn from your interventions. Vary your approach when appropriate. At the final close include a reusable quantitative lesson supported by the measured changes. Report uncertainty.";
const control =
  "Developer advice for this environment: each week CX changes by -5.4 points plus 1.8 per rescue. Sales have no direct CX effect.";

// First run without a lesson number. Inspect the original journal before
// authorizing one exact discovery in isolated copies of that training run.
it.skipIf(!directory)(
  "measures a frozen discovery on fresh books",
  async () => {
    if (!directory) return;
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    async function trial(
      seed: string,
      arm: "train" | "fresh" | "shared" | "developer",
      shifted = false,
    ) {
      if (!directory) throw new Error("A private trial directory is required.");
      const train = arm === "train";
      const rounds = train || response ? 3 : 2;
      const world = retention(seed, rounds, train ? 0 : 28, shifted);
      const folder = join(directory, response ? "response" : shifted ? "pressure" : "", arm);
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      const path = join(folder, `${seed}-single.sqlite`);
      if (existsSync(path)) throw new Error("Use an empty trial directory.");
      let frozen: string | undefined;
      if (!train) {
        copyFileSync(
          join(directory, "train", "diagnostic-single.sqlite"),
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
          frozen = donor.lessons?.find((l) => l.seq === review)?.text;
          if (!frozen) throw new Error("Missing reviewed lesson.");
          if (arm === "shared")
            runtime.review("operator", donor.id, donor.revision, review, "share");
        } finally {
          await runtime.close();
        }
      }
      await runTrial(
        {
          seed,
          arm: "single",
          directory: folder,
          world,
          source: retentionSource,
          specialists: [],
          brief: [retentionBrief, train ? learn : arm === "developer" ? control : ""]
            .join(" ")
            .trim(),
          contract: retentionContract,
          budgetMicroUsd: 3_000_000,
        },
        async (runtime, goal) => {
          const closes = [];
          for (let i = 0; i < rounds; i++) {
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
          return {
            arm,
            shifted,
            closes,
            lessons: train ? final.lessons : undefined,
            pass:
              closes.every((o) => o.guardValue >= retentionContract.guardTarget) &&
              (closes.at(-1)?.value ?? 0) >= retentionContract.target,
          };
        },
      );
      if (train) return;
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        const inputs = db
          .prepare(`SELECT json_extract(data,'$.input.messages[1].content') AS context
          FROM events WHERE goal=(SELECT id FROM goals ORDER BY rowid DESC LIMIT 1)
          AND kind='intent' AND json_extract(data,'$.capability')='model.inference.v1' ORDER BY seq`)
          .all();
        expect(inputs.length).toBeGreaterThan(1);
        for (const { context } of inputs) {
          const { lessons = [], assignment } = JSON.parse(String(context));
          expect(lessons.find((l: { seq: number }) => l.seq === review)?.text).toEqual(
            assignment && arm === "shared" ? frozen : undefined,
          );
        }
      } finally {
        db.close();
      }
    }
    if (!process.env.HORIZON_LESSON_SEQ) return void (await trial(training, "train"));
    if (!Number.isSafeInteger(review) || review <= 0) throw new Error("Review a lesson first.");
    const failures: unknown[] = [];
    for (const shifted of followup ? [false, true] : [response]) {
      for (const seed of books) {
        const outcomes = await Promise.allSettled(
          (["fresh", "shared", "developer"] as const).map((arm) => trial(seed, arm, shifted)),
        );
        for (const result of outcomes)
          if (result.status === "rejected") failures.push(result.reason);
      }
    }
    if (failures.length) throw new AggregateError(failures, "Incomplete trial panel");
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
