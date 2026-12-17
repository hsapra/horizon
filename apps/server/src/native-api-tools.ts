import type { ModelSelection } from "./llm-adapter.js";
import { type NativeTool, encodeNativeStep } from "./native-tools.js";

type Provider = ModelSelection["provider"];

export function apiToolOptions(provider: Provider, tools?: readonly NativeTool[]) {
  if (!tools?.length || provider === "ollama") {
    return {};
  }
  if (provider === "anthropic") {
    return {
      tools: tools.map(({ name, description, inputSchema }) => ({
        name,
        description,
        input_schema: inputSchema,
      })),
      tool_choice: { type: "any", disable_parallel_tool_use: true },
    };
  }
  if (provider === "gemini") {
    const functionDeclarations = tools.map(({ name, description, inputSchema }) => ({
      name,
      description,
      parametersJsonSchema: inputSchema,
    }));
    return {
      tools: [{ functionDeclarations }],
      toolConfig: { functionCallingConfig: { mode: "ANY" } },
    };
  }
  return {
    tools: tools.map(({ name, description, inputSchema }) => ({
      type: "function",
      function: { name, description, parameters: inputSchema },
    })),
    tool_choice: "required",
    parallel_tool_calls: false,
  };
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Malformed native tool response");
  }
  return value as Record<string, unknown>;
}

function records(value: unknown) {
  if (value == null) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error("Malformed native tool list");
  }
  return value.map(record);
}

// A runner step accepts exactly one action. Even providers configured for single
// calls can emit multiple candidates. Never dispatch just the first of a batch.
export function readApiToolCall(
  provider: Provider,
  body: unknown,
  tools?: readonly NativeTool[],
): string | undefined {
  if (!tools?.length || provider === "ollama") {
    return undefined;
  }
  const response = record(body);
  let step: string | undefined;
  const accept = (name: unknown, args: unknown) => {
    if (step !== undefined || typeof name !== "string") {
      throw new Error("Expected one named tool call");
    }
    step = encodeNativeStep(tools, name, args);
  };
  if (provider === "anthropic") {
    for (const block of records(response.content)) {
      if (block.type === "tool_use") {
        if (response.stop_reason && response.stop_reason !== "tool_use") {
          throw new Error("Incomplete tool call");
        }
        accept(block.name, block.input);
      }
    }
  } else if (provider === "gemini") {
    for (const candidate of records(response.candidates)) {
      for (const part of records(record(candidate.content ?? {}).parts)) {
        if (part.functionCall !== undefined) {
          if (candidate.finishReason && candidate.finishReason !== "STOP") {
            throw new Error("Incomplete function call");
          }
          const call = record(part.functionCall);
          accept(call.name, call.args === undefined ? {} : call.args);
        }
      }
    }
  } else {
    for (const choice of records(response.choices)) {
      const message = record(choice.message);
      for (const call of records(message.tool_calls)) {
        const fn = record(call.function);
        if (
          call.type !== "function" ||
          typeof fn.arguments !== "string" ||
          (choice.finish_reason &&
            choice.finish_reason !== "tool_calls" &&
            choice.finish_reason !== "stop")
        ) {
          throw new Error("Invalid function call");
        }
        let args: unknown;
        try {
          args = JSON.parse(fn.arguments);
        } catch {
          throw new Error("Invalid function arguments");
        }
        accept(fn.name, args);
      }
    }
  }
  return step;
}
