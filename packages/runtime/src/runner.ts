import { createHash } from "node:crypto";

// A write's identity survives restarts and separate crew sessions.
export function canonicalIdempotencyKey(parts: {
  readonly crewId: string;
  readonly logicalOpKey: string;
  readonly actionType: string;
  readonly args: Record<string, unknown>;
}): string {
  const { crewId, logicalOpKey, actionType, args } = parts;
  const canonical = stableStringify({ crewId, logicalOpKey, actionType, args });
  return createHash("sha256").update(canonical).digest("hex");
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}

export function decisionJson(text: string): unknown {
  return JSON.parse(text.trim().replace(/^```(?:json)?\s*([\s\S]+?)\s*```$/i, "$1"));
}

export const toolProtocol =
  "Tools run on the Horizon host. Return exactly ONE raw JSON object per turn. No XML, <invoke> tags, markdown fences or prose. Horizon executes a valid tool_call and returns the observation next turn.";

// Model output describes a request only. The host assigns scope, effect and identity.
export function parseToolCall(value: Record<string, unknown>) {
  const { type, tool, args, reason } = value;
  if (
    type !== "tool_call" ||
    typeof tool !== "string" ||
    !tool.trim() ||
    !args ||
    typeof args !== "object" ||
    Array.isArray(args) ||
    Object.keys(value).some((key) => !["type", "tool", "args", "reason"].includes(key))
  )
    return;
  return {
    type: "tool_call" as const,
    tool: tool.trim(),
    args: args as Record<string, unknown>,
    reason: typeof reason === "string" && reason.trim() ? reason.trim() : `Invoke ${tool.trim()}`,
  };
}
