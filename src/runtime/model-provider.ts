import type { ResourceAmount } from "../core/amounts.js";
import type { EvidenceId, GoalId, PrincipalId, UtcTimestamp } from "../core/ids.js";
import type {
  AdvisorySeverity,
  DerivedGoalHealth,
  GoalLifecycleState,
  UnresolvedObligations,
  WorkAvailability,
} from "../core/types.js";
import { validateNoSpoofedAuthorityFields } from "../core/validators.js";
import type { InferenceEndpointConfig } from "./config.js";
import { type SecretProvider, redactSecrets } from "./secrets.js";
import type { CapabilityMetadata, CapabilityRef } from "./types.js";

export type ModelUsageRecord = {
  readonly inputTokens: number | "unknown";
  readonly outputTokens: number | "unknown";
  readonly costMicroUsd: number | "unknown";
};

export type ActivationTurnSummary = {
  readonly turn: number;
  readonly actionKind: ModelActionDecision["kind"] | "malformed_output";
  readonly capability?: CapabilityRef;
  readonly operationId?: string;
  readonly invocationId?: string;
  readonly outcome: string;
  readonly summary: string;
  readonly output?: unknown;
  readonly errorCode?: string;
  readonly evidenceId?: EvidenceId;
};

export type ModelPromptContext = {
  readonly activationId: string;
  readonly turn: number;
  readonly maxTurns: number;
  readonly policyVersion: string;
  readonly goalId: GoalId;
  readonly principalId: PrincipalId;
  readonly objective: string;
  readonly workspaceScope: string;
  readonly acceptanceRef: string;
  readonly lifecycleState: GoalLifecycleState;
  readonly health: DerivedGoalHealth;
  readonly workAvailability: WorkAvailability;
  readonly unresolvedObligations: UnresolvedObligations;
  readonly remainingBudgets: readonly ResourceAmount[];
  readonly availableCapabilities: readonly CapabilityMetadata[];
  readonly knownEvidenceIds: readonly EvidenceId[];
  readonly priorTurns: readonly ActivationTurnSummary[];
  readonly knowledgeSnippets: readonly {
    readonly claimId: string;
    readonly version: number;
    readonly statement: string;
  }[];
  readonly now: UtcTimestamp;
};

export type ModelActionDecision =
  | {
      readonly kind: "invoke_capability";
      readonly capability: CapabilityRef;
      readonly input: unknown;
      readonly operationSuffix?: string;
      readonly rationale?: string;
    }
  | {
      readonly kind: "publish_deliverable";
      readonly artifact: unknown;
      readonly evidenceIds: readonly string[];
      readonly summary: string;
    }
  | {
      readonly kind: "report_advisory";
      readonly severity: AdvisorySeverity;
      readonly summary: string;
      readonly evidenceIds: readonly string[];
    }
  | {
      readonly kind: "suspend";
      readonly wakeKind: "timer" | "observation" | "external_event";
      readonly wakeAt?: string;
      readonly eventTopic?: string;
      readonly reason: string;
    }
  | {
      readonly kind: "stop";
      readonly summary: string;
      readonly output?: unknown;
    };

export type RawModelTurnResult = {
  readonly rawText: string;
  readonly usage: ModelUsageRecord;
};

export type RuntimeModelProvider = {
  readonly providerId: string;
  readonly model: string;
  readonly nextTurn: (context: ModelPromptContext) => Promise<RawModelTurnResult>;
};

export type ModelDecisionValidation =
  | { readonly ok: true; readonly decision: ModelActionDecision }
  | { readonly ok: false; readonly code: string; readonly message: string };

const FORBIDDEN_MODEL_ACTION_KEYS = new Set([
  "caller",
  "principalId",
  "principalKind",
  "grantId",
  "goalId",
  "effectClass",
  "resourceScope",
  "estimatedCost",
  "actualCost",
  "verdict",
  "closeGoal",
  "overrideBudget",
  "credentials",
]);

function stripMarkdownFence(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return match?.[1] ? match[1].trim() : trimmed;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Strictly validates untrusted model output before any action reaches the gateway or kernel.
 * Rejects malformed JSON, unknown action types, and any attempt to smuggle authority fields.
 */
export function parseAndValidateModelAction(rawText: string): ModelDecisionValidation {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripMarkdownFence(rawText));
  } catch {
    return {
      ok: false,
      code: "MALFORMED_MODEL_OUTPUT",
      message: "Model output was not valid JSON.",
    };
  }

  if (!isPlainObject(parsed)) {
    return {
      ok: false,
      code: "MALFORMED_MODEL_OUTPUT",
      message: "Model output must be a JSON object.",
    };
  }

  for (const key of Object.keys(parsed)) {
    if (FORBIDDEN_MODEL_ACTION_KEYS.has(key)) {
      return {
        ok: false,
        code: "SPOOFED_AUTHORITY_FIELD",
        message: `Model output attempted to supply protected field "${key}".`,
      };
    }
  }
  const spoofCheck = validateNoSpoofedAuthorityFields(parsed);
  if (!spoofCheck.ok) {
    return { ok: false, code: spoofCheck.error.code, message: spoofCheck.error.message };
  }

  const kind = parsed.kind;
  if (kind === "invoke_capability") {
    if (!isPlainObject(parsed.capability)) {
      return {
        ok: false,
        code: "MALFORMED_MODEL_OUTPUT",
        message: "invoke_capability requires capability { id, version }.",
      };
    }
    const id = parsed.capability.id;
    const version = parsed.capability.version;
    if (typeof id !== "string" || !id.trim() || typeof version !== "string" || !version.trim()) {
      return {
        ok: false,
        code: "MALFORMED_MODEL_OUTPUT",
        message: "capability.id and capability.version must be non-empty strings.",
      };
    }
    const opSuffix = parsed.operationSuffix;
    if (opSuffix !== undefined && (typeof opSuffix !== "string" || !opSuffix.trim())) {
      return {
        ok: false,
        code: "MALFORMED_MODEL_OUTPUT",
        message: "operationSuffix, when provided, must be a non-empty string.",
      };
    }
    return {
      ok: true,
      decision: {
        kind: "invoke_capability",
        capability: { id: id.trim(), version: version.trim() },
        input: parsed.input,
        ...(typeof opSuffix === "string" ? { operationSuffix: opSuffix.trim() } : {}),
        ...(typeof parsed.rationale === "string" ? { rationale: parsed.rationale } : {}),
      },
    };
  }

  if (kind === "publish_deliverable") {
    if (
      !Array.isArray(parsed.evidenceIds) ||
      !parsed.evidenceIds.every((id) => typeof id === "string" && id.trim().length > 0) ||
      typeof parsed.summary !== "string" ||
      !parsed.summary.trim()
    ) {
      return {
        ok: false,
        code: "MALFORMED_MODEL_OUTPUT",
        message:
          "publish_deliverable requires artifact, non-empty summary, and string evidenceIds.",
      };
    }
    return {
      ok: true,
      decision: {
        kind: "publish_deliverable",
        artifact: parsed.artifact,
        evidenceIds: parsed.evidenceIds.map((id) => id.trim()),
        summary: parsed.summary.trim(),
      },
    };
  }

  if (kind === "report_advisory") {
    if (
      (parsed.severity !== "info" && parsed.severity !== "at_risk") ||
      typeof parsed.summary !== "string" ||
      !parsed.summary.trim() ||
      !Array.isArray(parsed.evidenceIds) ||
      !parsed.evidenceIds.every((id) => typeof id === "string")
    ) {
      return {
        ok: false,
        code: "MALFORMED_MODEL_OUTPUT",
        message: "report_advisory requires severity (info|at_risk), summary, and evidenceIds.",
      };
    }
    return {
      ok: true,
      decision: {
        kind: "report_advisory",
        severity: parsed.severity,
        summary: parsed.summary.trim(),
        evidenceIds: parsed.evidenceIds,
      },
    };
  }

  if (kind === "suspend") {
    if (
      (parsed.wakeKind !== "timer" &&
        parsed.wakeKind !== "observation" &&
        parsed.wakeKind !== "external_event") ||
      typeof parsed.reason !== "string" ||
      !parsed.reason.trim()
    ) {
      return {
        ok: false,
        code: "MALFORMED_MODEL_OUTPUT",
        message: "suspend requires wakeKind (timer|observation|external_event) and reason.",
      };
    }
    return {
      ok: true,
      decision: {
        kind: "suspend",
        wakeKind: parsed.wakeKind,
        ...(typeof parsed.wakeAt === "string" ? { wakeAt: parsed.wakeAt } : {}),
        ...(typeof parsed.eventTopic === "string" ? { eventTopic: parsed.eventTopic } : {}),
        reason: parsed.reason.trim(),
      },
    };
  }

  if (kind === "stop") {
    if (typeof parsed.summary !== "string" || !parsed.summary.trim()) {
      return {
        ok: false,
        code: "MALFORMED_MODEL_OUTPUT",
        message: "stop requires a non-empty summary.",
      };
    }
    return {
      ok: true,
      decision: {
        kind: "stop",
        summary: parsed.summary.trim(),
        ...(parsed.output !== undefined ? { output: parsed.output } : {}),
      },
    };
  }

  return {
    ok: false,
    code: "MALFORMED_MODEL_OUTPUT",
    message: `Unsupported model action kind "${String(kind)}".`,
  };
}

export function createScriptedRuntimeModelProvider(
  decide: (context: ModelPromptContext) => ModelActionDecision | string,
  meta?: { readonly providerId?: string; readonly model?: string },
): RuntimeModelProvider {
  return {
    providerId: meta?.providerId ?? "scripted",
    model: meta?.model ?? "scripted-deterministic-v1",
    nextTurn: async (context) => {
      const out = decide(context);
      const rawText = typeof out === "string" ? out : JSON.stringify(out);
      return {
        rawText,
        usage: {
          inputTokens: Math.max(10, Math.ceil(JSON.stringify(context.priorTurns).length / 4)),
          outputTokens: Math.max(5, Math.ceil(rawText.length / 4)),
          costMicroUsd: 0,
        },
      };
    },
  };
}

/**
 * Builds a clean provider-neutral system + user prompt pair from Horizon's operational
 * activation context. Contains ZERO harness assumptions, ZERO filesystem paths outside
 * capability metadata, and ZERO credentials.
 */
export function buildProviderNeutralPrompt(context: ModelPromptContext): {
  readonly system: string;
  readonly user: string;
} {
  const system = [
    "You are an adaptive reasoning component inside Horizon V2, a general-purpose goal-native runtime.",
    "Choose your next legal operation freely based on goal state, evidence, and available capabilities.",
    "Respond ONLY with a single JSON object matching one of: invoke_capability, publish_deliverable, report_advisory, suspend, or stop.",
    "Never include authority fields (caller, grantId, effectClass, resourceScope, verdict, closeGoal, credentials).",
  ].join("\n");

  const user = JSON.stringify({
    goalId: context.goalId,
    objective: context.objective,
    lifecycleState: context.lifecycleState,
    health: {
      status: context.health.status,
      source: context.health.source,
      reason: context.health.reason,
    },
    workAvailability: context.workAvailability,
    turn: context.turn,
    maxTurns: context.maxTurns,
    remainingBudgets: context.remainingBudgets,
    availableCapabilities: context.availableCapabilities,
    knownEvidenceIds: context.knownEvidenceIds,
    knowledgeSnippets: context.knowledgeSnippets,
    priorTurns: context.priorTurns,
  });

  return { system, user };
}

/**
 * Provider-neutral OpenAI-compatible Chat Completions HTTP adapter
 * (supports OpenAI, Azure OpenAI, vLLM, Ollama, LiteLLM, on-prem / BYOC gateways).
 */
export function createOpenAiCompatibleModelProvider(params: {
  readonly model: string;
  readonly endpointUrl: string;
  readonly secretRef?: string;
  readonly secretProvider: SecretProvider;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}): RuntimeModelProvider {
  const fetchFn = params.fetchImpl ?? fetch;
  const timeoutMs = params.timeoutMs ?? 60_000;

  return {
    providerId: "openai_compatible",
    model: params.model,
    nextTurn: async (context) => {
      const apiKey = params.secretRef
        ? params.secretProvider.getScopedSecret("inference", params.secretRef)
        : undefined;
      if (params.secretRef && !apiKey) {
        throw new Error(
          `Missing scoped inference secret "${params.secretRef}" for openai_compatible endpoint.`,
        );
      }

      const { system, user } = buildProviderNeutralPrompt(context);
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (apiKey) headers.authorization = `Bearer ${apiKey}`;

      let resp: Response;
      try {
        resp = await fetchFn(params.endpointUrl, {
          method: "POST",
          headers,
          body: JSON.stringify({
            model: params.model,
            messages: [
              { role: "system", content: system },
              { role: "user", content: user },
            ],
            temperature: 0,
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        const msg = redactSecrets(err instanceof Error ? err.message : String(err), [apiKey]);
        throw new Error(`Inference endpoint request failed: ${msg}`);
      }

      if (!resp.ok) {
        const body = redactSecrets((await resp.text().catch(() => "")).slice(0, 300), [apiKey]);
        throw new Error(`Inference endpoint HTTP ${resp.status}: ${body || resp.statusText}`);
      }

      const data = (await resp.json()) as {
        readonly choices?: readonly { readonly message?: { readonly content?: unknown } }[];
        readonly usage?: { readonly prompt_tokens?: unknown; readonly completion_tokens?: unknown };
      };
      const rawText = data.choices?.[0]?.message?.content;
      if (typeof rawText !== "string" || !rawText.trim()) {
        throw new Error("Inference endpoint returned empty completion content.");
      }

      return {
        rawText: rawText.trim(),
        usage: {
          inputTokens:
            typeof data.usage?.prompt_tokens === "number" ? data.usage.prompt_tokens : "unknown",
          outputTokens:
            typeof data.usage?.completion_tokens === "number"
              ? data.usage.completion_tokens
              : "unknown",
          costMicroUsd: "unknown",
        },
      };
    },
  };
}

/**
 * Provider-neutral Anthropic Messages HTTP adapter (no Claude CLI harness dependency).
 */
export function createAnthropicMessagesModelProvider(params: {
  readonly model: string;
  readonly endpointUrl?: string;
  readonly secretRef: string;
  readonly secretProvider: SecretProvider;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}): RuntimeModelProvider {
  const fetchFn = params.fetchImpl ?? fetch;
  const endpointUrl = params.endpointUrl ?? "https://api.anthropic.com/v1/messages";
  const timeoutMs = params.timeoutMs ?? 60_000;

  return {
    providerId: "anthropic_messages",
    model: params.model,
    nextTurn: async (context) => {
      const apiKey = params.secretProvider.getScopedSecret("inference", params.secretRef);
      if (!apiKey) {
        throw new Error(
          `Missing scoped inference secret "${params.secretRef}" for anthropic_messages endpoint.`,
        );
      }
      const { system, user } = buildProviderNeutralPrompt(context);

      let resp: Response;
      try {
        resp = await fetchFn(endpointUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": apiKey,
            "anthropic-version": "2023-06-01",
          },
          body: JSON.stringify({
            model: params.model,
            max_tokens: 2048,
            system,
            messages: [{ role: "user", content: user }],
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        const msg = redactSecrets(err instanceof Error ? err.message : String(err), [apiKey]);
        throw new Error(`Anthropic Messages request failed: ${msg}`);
      }

      if (!resp.ok) {
        const body = redactSecrets((await resp.text().catch(() => "")).slice(0, 300), [apiKey]);
        throw new Error(`Anthropic Messages HTTP ${resp.status}: ${body || resp.statusText}`);
      }

      const data = (await resp.json()) as {
        readonly content?: readonly { readonly type?: unknown; readonly text?: unknown }[];
        readonly usage?: { readonly input_tokens?: unknown; readonly output_tokens?: unknown };
      };
      const rawText = (data.content ?? [])
        .filter((b) => b.type === "text" && typeof b.text === "string")
        .map((b) => String(b.text))
        .join("\n")
        .trim();
      if (!rawText) {
        throw new Error("Anthropic Messages returned empty text content.");
      }

      return {
        rawText,
        usage: {
          inputTokens:
            typeof data.usage?.input_tokens === "number" ? data.usage.input_tokens : "unknown",
          outputTokens:
            typeof data.usage?.output_tokens === "number" ? data.usage.output_tokens : "unknown",
          costMicroUsd: "unknown",
        },
      };
    },
  };
}

/**
 * Resolves a replaceable RuntimeModelProvider from external InferenceEndpointConfig.
 */
export function createRuntimeModelProviderFromConfig(params: {
  readonly config: InferenceEndpointConfig;
  readonly secretProvider: SecretProvider;
  readonly fetchImpl?: typeof fetch;
  readonly scriptedDecide?: (context: ModelPromptContext) => ModelActionDecision | string;
  readonly customProvider?: RuntimeModelProvider;
}): RuntimeModelProvider {
  const { config, secretProvider } = params;
  if (config.providerKind === "scripted") {
    if (!params.scriptedDecide) {
      return createScriptedRuntimeModelProvider(
        () => ({ kind: "stop", summary: "No scripted policy attached." }),
        { providerId: "scripted", model: config.model },
      );
    }
    return createScriptedRuntimeModelProvider(params.scriptedDecide, {
      providerId: "scripted",
      model: config.model,
    });
  }
  if (config.providerKind === "openai_compatible") {
    if (!config.endpointUrl) {
      throw new Error("openai_compatible provider requires inference.endpointUrl.");
    }
    return createOpenAiCompatibleModelProvider({
      model: config.model,
      endpointUrl: config.endpointUrl,
      ...(config.secretRef ? { secretRef: config.secretRef } : {}),
      secretProvider,
      ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
      ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
    });
  }
  if (config.providerKind === "anthropic_messages") {
    if (!config.secretRef) {
      throw new Error("anthropic_messages provider requires inference.secretRef.");
    }
    return createAnthropicMessagesModelProvider({
      model: config.model,
      ...(config.endpointUrl ? { endpointUrl: config.endpointUrl } : {}),
      secretRef: config.secretRef,
      secretProvider,
      ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
      ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
    });
  }
  if (!params.customProvider) {
    throw new Error('inference.providerKind "custom" requires a customProvider instance.');
  }
  return params.customProvider;
}
