import type { GoalSample, ToolCallRequest } from "@horizon/core";
import type { RpcToolDefinition } from "@horizon/proxy";
import { type Activation, GoalConflict, type GoalStore, digest } from "./goal-store.js";
import { canonicalIdempotencyKey } from "./runner.js";

// A connector's descriptive schema alone cannot validate an action or identify a retry.
export type GoalTool = Pick<
  RpcToolDefinition,
  "name" | "scope" | "effect" | "description" | "inputSchema"
> & {
  readonly costMicroUsd?: number;
  validate(args: ToolCallRequest["args"]): boolean;
  execute(args: ToolCallRequest["args"], operationId: string): Promise<unknown>;
};

export function describe({
  name: tool,
  scope,
  effect,
  description,
  inputSchema,
  costMicroUsd,
}: GoalTool) {
  return { tool, scope, effect, description, inputSchema, costMicroUsd };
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
