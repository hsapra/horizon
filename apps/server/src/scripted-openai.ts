/** Mirror the wire format requested by the caller, including text-only replay,
 * guardrail, synthesis and wrap-up turns that can share a crew's fetch mock. */
export function scriptedOpenAiReply(
  init: RequestInit | undefined,
  content: string,
  usage?: { prompt_tokens?: number; completion_tokens?: number },
): Response {
  const request = JSON.parse(String(init?.body ?? "{}")) as { tools?: unknown[] };
  if (request.tools?.length) {
    let step: Record<string, unknown>;
    try {
      step = JSON.parse(content) as Record<string, unknown>;
    } catch {
      // Malformed output fixtures must reach the runner unchanged.
      return Response.json({ choices: [{ message: { content } }], usage });
    }
    if (step.type === "tool_call" || step.type === "final") {
      const { type, tool, nextCheckSeconds: _deprecatedNextCheck, ...input } = step;
      const name = type === "final" ? "finish" : String(tool).replace(/[^a-zA-Z0-9_-]/g, "__");
      const call = {
        id: "call_fixture",
        type: "function",
        function: { name, arguments: JSON.stringify(input) },
      };
      return Response.json({
        choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: [call] } }],
        usage,
      });
    }
  }
  return Response.json({ choices: [{ message: { content } }], usage });
}
