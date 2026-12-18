import type { GoalProposal, GoalSample, ToolCallRequest } from "@horizon/core";
import type { RpcToolDefinition } from "@horizon/proxy";
import { type Activation, GoalConflict, type GoalStore, digest } from "./goal-store.js";
import { canonicalIdempotencyKey } from "./runner.js";

// A connector's descriptive schema alone cannot validate an action or identify a retry.
export type GoalTool = Pick<
  RpcToolDefinition,
  "name" | "scope" | "effect" | "description" | "inputSchema"
> & {
  readonly costMicroUsd?: number;
  readonly reportVersion?: string;
  validate(args: ToolCallRequest["args"]): boolean;
  execute(
    args: ToolCallRequest["args"],
    operationId: string,
    evidence?: readonly GoalSample[],
    contract?: GoalProposal,
  ): Promise<unknown>;
};

export function describe({
  name: tool,
  scope,
  effect,
  description,
  inputSchema,
  costMicroUsd,
  reportVersion,
}: GoalTool) {
  return { tool, scope, effect, description, inputSchema, costMicroUsd, reportVersion };
}

export async function invokeTool(
  store: GoalStore,
  task: Activation,
  reading: number,
  window: readonly GoalSample[],
  assignment: number,
  index: number,
  call: Pick<ToolCallRequest, "tool" | "args">,
  catalog: readonly GoalTool[],
) {
  const grant = store.source(task)?.tools?.find((t) => t.tool === call.tool);
  const matches = catalog.filter((t) => t.name === call.tool);
  const def = matches[0];
  if (
    !grant ||
    !def ||
    matches.length !== 1 ||
    digest(grant) !== digest(describe(def)) ||
    !def.validate(call.args)
  )
    throw new GoalConflict("Tool or arguments outside the approved scope.");
  const write = grant.effect === "write";
  if (
    grant.reportVersion &&
    (write ||
      !store.db.prepare("SELECT 1 FROM tasks WHERE id=? AND parent IS NULL").get(assignment))
  )
    throw new GoalConflict("Only a lead can test a read-only report.");
  // Exactly one write slot per observation, regardless of restarts or model turns.
  const key = write
    ? `write:${digest(window.map(({ id, at }) => [id, at]).sort())}`
    : `tool:${reading}:${assignment}:${index}`;
  const operationId = canonicalIdempotencyKey({
    crewId: task.id,
    logicalOpKey: key,
    actionType: call.tool,
    args: call.args,
  });
  const request: ToolCallRequest = {
    tool: call.tool,
    args: call.args,
    scope: grant.scope,
    effect: grant.effect,
  };
  return store.invoke(
    task,
    key,
    write ? "tool.write.v1" : "tool.read.v1",
    { reading, operationId, ...request },
    async () => {
      const receipt = { operationId, tool: call.tool, args: call.args };
      if (grant.reportVersion)
        return {
          ...receipt,
          program: digest([grant, call.args]),
          reading,
          result: await def.execute(
            call.args,
            operationId,
            window,
            store.latest(task, "proposal") as GoalProposal,
          ),
        };
      try {
        return { ...receipt, result: await def.execute(call.args, operationId) };
      } catch (error) {
        // The attempt still uses a call slot. Never send connector diagnostics
        // or turn an authority failure or an uncertain effect into an observation.
        if (write || grant.costMicroUsd || error instanceof GoalConflict) throw error;
        return { ...receipt, result: { ok: false, error: "read_failed" } };
      }
    },
    undefined,
    assignment,
    grant.costMicroUsd,
  );
}

// A missing receipt can mean that the host never confirmed container
// removal. Disable this report for the revision, including after a restart.
export function reportInterrupted(store: GoalStore, task: Activation, tool: string) {
  return store.db
    .prepare(`
    SELECT 1 FROM operations o JOIN events i ON i.goal=o.goal AND i.revision=o.revision
      AND i.kind='intent' AND json_extract(i.data,'$.key')=o.key
    WHERE o.goal=? AND o.revision=? AND o.capability='tool.read.v1'
      AND o.status<>'confirmed' AND json_extract(i.data,'$.input.tool')=? LIMIT 1`)
    .get(task.id, task.revision, tool);
}

// Only host-graded reports can replace a model turn. Two distinct successful
// windows are required. The latest failed check disables the program, even
// across restarts. Neither the program nor the model can choose the verdict.
export function reportCandidate(store: GoalStore, task: Activation, reading: number) {
  const rows = store.db
    .prepare(`
    SELECT o.receipt,json_extract(e.data,'$.receiptHash') hash FROM events e
    JOIN operations o ON o.goal=e.goal AND o.key=json_extract(e.data,'$.key')
    WHERE e.goal=? AND e.revision=? AND e.kind='receipt' AND e.seq<?
      AND o.revision=e.revision AND o.capability='tool.read.v1' AND o.status='confirmed'
      AND json_extract(o.receipt,'$.program') IS NOT NULL
    ORDER BY e.seq DESC LIMIT 2`)
    .all(task.id, task.revision, reading);
  const [last, prior] = rows.map((row) => {
    const receipt = JSON.parse(String(row.receipt));
    if (digest(receipt) !== row.hash) throw new GoalConflict("Report receipt mismatch.");
    return receipt as ToolCallRequest & {
      program: string;
      reading: number;
      result: { finding?: string };
    };
  });
  if (!last?.result?.finding) return;
  const live =
    prior?.program === last.program && prior.reading !== last.reading && !!prior.result?.finding;
  return { last, live };
}
