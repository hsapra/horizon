import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  GOAL_BUDGET_MICRO_USD,
  type Goal,
  type GoalProposal,
  type GoalSource,
} from "@horizon/core";
import { GoalConflict, type GoalTool, openGoalRuntime } from "@horizon/runtime";
import {
  DEFAULT_ORG_MODEL,
  LiveModelUnavailableError,
  goalModelSelection,
  invokeGoalModel,
} from "../llm-adapter.js";

type Options = Parameters<typeof openGoalRuntime>[0];
export type Arm =
  | "single"
  | "specialists"
  | "standing"
  | "adaptive"
  | "hold"
  | "heuristic"
  | "regression"
  | "reference";

// Provides an owner and a provider. The normal scheduler owns every turn and operation.
export async function runTrial<T>(
  options: {
    directory: string | null;
    seed: string | number;
    arm: Arm;
    world: Pick<Options, "now" | "read"> & { tools: readonly GoalTool[] };
    source: GoalSource;
    brief: string;
    specialists: readonly { objective: string }[];
    contract: Omit<GoalProposal, "rationale">;
    infer?: Options["infer"];
    model?: Options["model"];
    budgetMicroUsd?: number;
    resume?: boolean;
  },
  measure: (runtime: ReturnType<typeof openGoalRuntime>, goal: Goal) => Promise<T>,
) {
  const {
    directory,
    seed,
    arm,
    world,
    brief,
    infer,
    budgetMicroUsd = GOAL_BUDGET_MICRO_USD,
  } = options;
  if (!infer && !directory) throw new Error("Live trials require an explicit output directory.");
  const objective =
    arm === "specialists"
      ? `${brief}
After measurement approval only, at the start of each open action window the lead must return
${JSON.stringify({ delegate: options.specialists })}. Workers answer their own questions directly.
The lead decides after both findings arrive. Once actions close, report results without delegation.`
      : brief;
  const start = performance.now();
  let calls = 0;
  const runtime = openGoalRuntime({
    path: directory ? join(directory, `${seed}-${arm}.sqlite`) : ":memory:",
    now: world.now,
    maxTasks: arm === "single" ? 1 : 5,
    changed: () => {},
    sources: () => [options.source],
    read: world.read,
    tools: () => world.tools,
    model:
      options.model ??
      (() => (infer ? { model: "fixture" } : goalModelSelection(DEFAULT_ORG_MODEL))),
    infer:
      infer ??
      (async (request) => {
        calls++;
        try {
          return await invokeGoalModel(DEFAULT_ORG_MODEL, request);
        } catch (error) {
          if (error instanceof LiveModelUnavailableError) throw new GoalConflict(error.message);
          throw error;
        }
      }),
  });
  let result: T | undefined;
  let failure: string | undefined;
  try {
    if (options.resume) {
      const [existing] = runtime.list("operator");
      if (
        !existing ||
        existing.objective !== objective ||
        existing.budgetMicroUsd !== budgetMicroUsd
      )
        throw new Error("No matching approved investigation to resume.");
      result = await measure(runtime, existing);
      return result;
    }
    const draft = await runtime.create("operator", objective);
    if (
      draft.blocker ||
      !isDeepStrictEqual(draft.proposal, {
        ...options.contract,
        rationale: draft.proposal?.rationale,
      })
    ) {
      throw new Error(
        draft.blocker ?? `Proposal differs from owner criteria: ${JSON.stringify(draft.proposal)}`,
      );
    }
    const goal = await runtime.command(
      "operator",
      draft.id,
      "approve",
      draft.revision,
      "",
      budgetMicroUsd,
    );
    result = await measure(runtime, goal);
    return result;
  } catch (error) {
    failure = String(error);
    throw error;
  } finally {
    const goal = runtime.list("operator")[0];
    await runtime.close();
    if (directory)
      process.stdout.write(
        `${JSON.stringify({
          seed,
          arm,
          model: infer ? "fixture" : DEFAULT_ORG_MODEL.model,
          calls,
          ms: Math.round(performance.now() - start),
          budgetMicroUsd,
          spentMicroUsd: goal?.spentMicroUsd,
          heldMicroUsd: goal?.heldMicroUsd,
          baseline: goal?.readings[0]?.value,
          latest: goal?.readings.at(-1)?.value,
          guard: goal?.readings.at(-1)?.guardValue,
          blocker: goal?.blocker,
          failure,
          result,
        })}\n`,
      );
  }
}
