import { type OrgModelConfig, invokeOrgModel, resolveFleetModels } from "./llm-adapter.js";

export interface GuardrailCheckInput {
  readonly crewName: string;
  readonly crewGoal: string;
  readonly guardrails: readonly string[];
  readonly learnedRules?: readonly string[];
  readonly tool: string;
  readonly args: Record<string, unknown>;
  readonly reason: string;
  readonly recentEvidence?: readonly string[];
  readonly orgModel: OrgModelConfig;
  readonly modelTier?: "economy" | "balanced" | "frontier";
  readonly apiKey?: string;
  readonly fetchImpl: typeof fetch;
  readonly allowLiveCli: boolean;
}

export interface GuardrailCheckResult {
  readonly decision: "allow" | "require_approval";
  readonly trippedGuardrail?: string;
  readonly reason: string;
}

function summarizeArgsForCheck(args: Record<string, unknown>): string {
  const compact: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(args)) {
    if (key === "files" && Array.isArray(val)) {
      compact.files = val.map((f) => {
        if (f && typeof f === "object" && !Array.isArray(f)) {
          const rec = f as Record<string, unknown>;
          return {
            path: rec.path,
            excerpt: typeof rec.content === "string" ? rec.content.slice(0, 300) : undefined,
          };
        }
        return f;
      });
    } else if (typeof val === "string") {
      compact[key] = val.slice(0, 500);
    } else {
      compact[key] = val;
    }
  }
  return JSON.stringify(compact).slice(0, 2_000);
}

function parseGateResponse(raw: string): GuardrailCheckResult | null {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1] ?? raw;
  const start = fenced.indexOf("{");
  const end = fenced.lastIndexOf("}");
  if (start === -1 || end <= start) {
    return null;
  }
  try {
    const parsed = JSON.parse(fenced.slice(start, end + 1)) as Record<string, unknown>;
    if (parsed.decision !== "allow" && parsed.decision !== "require_approval") {
      return null;
    }
    const trippedGuardrail =
      typeof parsed.trippedGuardrail === "string" && parsed.trippedGuardrail.trim()
        ? parsed.trippedGuardrail.trim()
        : undefined;
    const reason =
      typeof parsed.reason === "string" && parsed.reason.trim()
        ? parsed.reason.trim()
        : parsed.decision === "allow"
          ? "Action complies with all active guardrails."
          : "Action approaches an active guardrail.";
    return {
      decision: parsed.decision,
      ...(trippedGuardrail ? { trippedGuardrail } : {}),
      reason,
    };
  } catch {
    return null;
  }
}

/**
 * Evaluates a proposed external write tool call against the crew's active guardrails.
 * Only routes to human Inbox approval when the action violates/approaches a guardrail
 * or when a guardrail explicitly asks for human approval / tags a person before acting.
 */
export async function evaluateWriteGuardrails(
  input: GuardrailCheckInput,
): Promise<GuardrailCheckResult> {
  const activeGuardrails = input.guardrails.map((g) => g.trim()).filter(Boolean);
  if (activeGuardrails.length === 0) {
    return {
      decision: "allow",
      reason: "No active guardrails restrict this action.",
    };
  }

  const fleet = resolveFleetModels(input.orgModel, input.modelTier ?? "balanced");
  const prompt = [
    "Guardrail policy check: evaluate whether the proposed external action must pause for human Inbox approval or can execute autonomously.",
    "",
    `Crew: ${input.crewName}`,
    `Goal: ${input.crewGoal}`,
    "Active guardrails:",
    ...activeGuardrails.map((g, i) => `${i + 1}. ${g}`),
    ...(input.learnedRules && input.learnedRules.length > 0
      ? [
          "",
          "Standing human rulings already approved in Inbox (honor these; do NOT re-ask for approvals they already granted):",
          ...input.learnedRules.slice(0, 10).map((r, i) => `${i + 1}. ${r}`),
        ]
      : []),
    "",
    `Proposed tool: ${input.tool}`,
    `Crew reason: ${input.reason}`,
    `Tool arguments: ${summarizeArgsForCheck(input.args)}`,
    ...(input.recentEvidence && input.recentEvidence.length > 0
      ? [
          "",
          "Recent recorded execution & verification evidence from this run:",
          ...input.recentEvidence,
        ]
      : []),
    "",
    "Decision rules:",
    '- Return "require_approval" ONLY if: (a) this action violates or comes close to violating one of the active guardrails above (e.g. pushing directly to main, touching secrets/credentials/.env, publishing exploits, exceeding a spend/discount/scope threshold), (b) a guardrail states a prerequisite (such as passing tests or `make check` locally) that is NOT supported by the recorded execution evidence above or failed, OR (c) an active guardrail explicitly tells the crew to ask/get approval from a person or team (including @mentions) before taking this kind of action.',
    '- Return "allow" when the action complies with all guardrails. In particular: (1) if a guardrail says "Change code only through reviewable PRs; never push directly to main", opening a PR on a feature branch OBEYS it and MUST be "allow" (the PR itself is the human review); (2) if a guardrail requires tests/checks to pass before opening a PR and the recorded execution evidence above confirms the repository\'s real test suite or an independent verifier passed (exit 0 / verdict=pass), treat that prerequisite as met and return "allow" — do NOT pause just because integration tests run inside the main test command rather than a separate script.',
    "",
    'Reply with strictly ONE JSON object: {"decision":"allow"|"require_approval","trippedGuardrail":"exact guardrail text or null","reason":"one concise sentence"}',
  ].join("\n");

  try {
    const res = await invokeOrgModel(
      input.orgModel,
      {
        model: fleet.specialist,
        messages: [
          {
            role: "system",
            content:
              "You are a precise, calm Action Firewall evaluator. Output strictly valid JSON with no extra prose.",
          },
          { role: "user", content: prompt },
        ],
        estimatedMaxCostUsd: 0.05,
      },
      {
        ...(input.apiKey ? { apiKey: input.apiKey } : {}),
        fetchImpl: input.fetchImpl,
        allowLiveCli: input.allowLiveCli,
        modelOverride: fleet.specialist,
      },
    );
    const parsed = parseGateResponse(res.content);
    if (parsed) {
      return parsed;
    }
  } catch {
    // Fall through to fail-closed safety below.
  }

  // Fail closed if the guardrail evaluator itself could not return a valid verdict.
  return {
    decision: "require_approval",
    trippedGuardrail: activeGuardrails[0] ?? "Active guardrail check",
    reason: "Could not verify guardrail compliance automatically; routed to Inbox for safety.",
  };
}
