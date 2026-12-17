import type { ModelSelection } from "./llm-adapter.js";

export interface ToolDescription {
  readonly name: string;
  readonly description: string;
}

export interface NativeTool extends ToolDescription {
  readonly hostName?: string;
  readonly inputSchema: Record<string, unknown>;
}

export function supportsNativeTools(config: ModelSelection): boolean {
  return (
    (config.provider === "anthropic" && config.mode === "cli") ||
    (config.mode === "api_key" && config.provider !== "ollama")
  );
}

export const nativeToolInstructions =
  "Choose exactly one registered tool. Supply its parameters inside args and a short reason. Horizon executes the request and returns the observation next turn. Choose finish only when ready to report. Use only observed results as evidence. Do not send tool requests as text.";

const requestSchema = {
  type: "object",
  properties: {
    args: {
      type: "object",
      description: "Parameters listed in the tool description. Use {} for none.",
    },
    reason: { type: "string" },
  },
  required: ["args"],
  additionalProperties: false,
};

// Providers restrict function names. Retain the original identity instead of
// decoding by substitution, which would alias distinct MCP tools.
export function buildNativeTools(
  catalog: readonly ToolDescription[],
  stepSchema: Readonly<Record<string, unknown>>,
): readonly NativeTool[] {
  const used = new Set(["finish"]);
  const tools: NativeTool[] = [];
  for (const tool of catalog) {
    // Leave room for the CLI prefix mcp__horizon__ and collision suffixes.
    const base = tool.name.replace(/[^a-zA-Z0-9_-]/g, "__").slice(0, 44);
    let name = base;
    for (let n = 2; used.has(name); n++) name = `${base}_${n}`;
    used.add(name);
    tools.push({
      name,
      hostName: tool.name,
      description: `${tool.name} ${tool.description}`,
      inputSchema: requestSchema,
    });
  }
  const properties = { ...(stepSchema.properties as Record<string, unknown>) };
  for (const key of ["type", "tool", "args"]) delete properties[key];
  tools.push({
    name: "finish",
    description:
      "End this run with a factual summary. Only request human input for decisions or permissions that require a person.",
    inputSchema: {
      type: "object",
      properties,
      required: "status" in properties ? ["status", "summary"] : ["summary"],
      additionalProperties: false,
    },
  });
  return tools;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Normalize provider actions at the boundary. All effects still belong to the runner. */
export function encodeNativeStep(
  tools: readonly NativeTool[],
  name: string,
  input: unknown,
): string {
  const tool = tools.find((t) => t.name === name);
  if (!tool || !isObject(input)) throw new Error("Invalid or unavailable native tool");
  const properties = tool.inputSchema.properties as Record<string, unknown>;
  if (
    Object.keys(input).some((key) => !Object.hasOwn(properties, key)) ||
    (input.reason !== undefined && typeof input.reason !== "string")
  ) {
    throw new Error("Invalid native tool parameters");
  }
  if (tool.hostName !== undefined) {
    if (!isObject(input.args)) throw new Error("Expected an object for tool args");
    return JSON.stringify({
      type: "tool_call",
      tool: tool.hostName,
      args: input.args,
      reason: input.reason,
    });
  }
  if (
    name !== "finish" ||
    typeof input.summary !== "string" ||
    !input.summary.trim() ||
    ("status" in properties &&
      (typeof input.status !== "string" ||
        !["progressed", "needs_human_input", "blocked", "waiting"].includes(input.status)))
  ) {
    throw new Error("Invalid native finish");
  }
  return JSON.stringify({ ...input, type: "final" });
}
