import { type OrgModelConfig, invokeOrgModel, resolveFleetModels } from "./llm-adapter.js";
import type { RouteContext } from "./routes/context.js";
import { extractFirstJsonObject } from "./runner-helpers.js";
import { type AuthenticatedSession, filterStateForCaller } from "./sessions.js";
import { executeValidatedAction } from "./workspace-chat-actions.js";
import { buildSystemPrompt, buildWorkspaceChatSnapshot } from "./workspace-chat-snapshot.js";
import {
  type WorkspaceChatActionReceipt,
  type WorkspaceChatMode,
  type WorkspaceChatReference,
  type WorkspaceChatRequest,
  type WorkspaceChatResult,
  sanitizeWorkspaceChatAttachments,
  sanitizeWorkspaceChatHistory,
} from "./workspace-chat-types.js";

export * from "./workspace-chat-types.js";
export { buildWorkspaceChatSnapshot } from "./workspace-chat-snapshot.js";

interface ParsedWorkspaceChatModelOutput {
  readonly reply: string;
  readonly rawActions: readonly unknown[];
  readonly references: readonly WorkspaceChatReference[];
}

function isValidReferenceRoute(route: string): boolean {
  return /^#(?:home|chat(?:\/.+)?|inbox|knowledge|activity|new-crew|settings(?:\/(?:sandboxes|models|access))?|crew\/.+)$/.test(
    route,
  );
}

function parseWorkspaceChatModelOutput(raw: string): ParsedWorkspaceChatModelOutput {
  const trimmed = raw.trim();
  const jsonText = extractFirstJsonObject(trimmed);
  if (jsonText) {
    try {
      const parsed = JSON.parse(jsonText) as Record<string, unknown>;
      if (typeof parsed.reply === "string" && parsed.reply.trim()) {
        const rawActions = Array.isArray(parsed.actions) ? parsed.actions : [];
        const references: WorkspaceChatReference[] = [];
        if (Array.isArray(parsed.references)) {
          for (const entry of parsed.references) {
            if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
              continue;
            }
            const r = entry as Record<string, unknown>;
            const label = typeof r.label === "string" ? r.label.trim().slice(0, 80) : "";
            const route = typeof r.route === "string" ? r.route.trim() : "";
            if (label && isValidReferenceRoute(route)) {
              references.push({ label, route });
            }
          }
        }
        return {
          reply: parsed.reply.trim(),
          rawActions,
          references: references.slice(0, 8),
        };
      }
    } catch {
      // Fall through cleanly to plain text reply with zero actions.
    }
  }
  return { reply: trimmed, rawActions: [], references: [] };
}

/**
 * Executes a Workspace Command Chat turn against real-time workspace state.
 * Routes all natural-language understanding through the org's configured LLM
 * and strictly validates every proposed mutation against live domain state.
 */
export async function runWorkspaceChat(
  ctx: RouteContext,
  input: WorkspaceChatRequest & {
    readonly caller: AuthenticatedSession;
    readonly fetchImpl?: typeof fetch;
  },
): Promise<WorkspaceChatResult> {
  const mode: WorkspaceChatMode =
    input.mode === "guide" || input.mode === "configure" ? input.mode : "inspect";
  const crewId = input.crewId?.trim() || null;

  if (crewId) {
    const visibleCrews = filterStateForCaller(ctx.getState(), input.caller).crews;
    if (!visibleCrews.some((c) => c.id === crewId)) {
      const fallbackSnap = buildWorkspaceChatSnapshot(ctx, {
        crewId: null,
        caller: input.caller,
      });
      return {
        ok: false,
        status: 404,
        error: "crew_not_found",
        message: `Crew "${crewId}" was not found in this workspace.`,
        mode,
        crewId,
        executedActions: [],
        references: [{ label: "View crews", route: "#home" }],
        snapshotSummary: fallbackSnap.summary,
      };
    }
  }

  const snapshot = buildWorkspaceChatSnapshot(ctx, { crewId, caller: input.caller });
  const orgModel = ctx.getOrgModel();
  const apiKey =
    orgModel.mode === "api_key" ? ctx.secretVault.getNamed(`llm:${orgModel.provider}`) : undefined;
  const canInvokeLiveModel =
    (orgModel.mode === "cli" && ctx.allowLiveCli) ||
    (orgModel.mode === "api_key" && Boolean(apiKey)) ||
    orgModel.provider === "ollama" ||
    orgModel.mode === "local";

  if (!canInvokeLiveModel) {
    return {
      ok: false,
      status: 503,
      error: "llm_unavailable",
      message:
        "No live model is configured for Command Chat. Connect an API key, CLI login, or local model in Workspace settings → Models.",
      mode,
      crewId,
      executedActions: [],
      references: [{ label: "Configure models", route: "#settings/models" }],
      snapshotSummary: snapshot.summary,
    };
  }

  const attachments = sanitizeWorkspaceChatAttachments(input.attachments);
  const history = sanitizeWorkspaceChatHistory(input.history);
  const systemPrompt = buildSystemPrompt(mode, snapshot);

  const userContentParts = [input.message.trim()];
  if (attachments.length > 0) {
    userContentParts.push(
      "",
      "## ATTACHED FILES",
      ...attachments.map(
        (f) =>
          `### ${f.name}${f.truncated ? " (truncated to 24KB)" : ""}\n\`\`\`\n${f.content}\n\`\`\``,
      ),
    );
  }
  const userMessage = userContentParts.join("\n");

  const messages: { role: string; content: string }[] = [
    { role: "system", content: systemPrompt },
    ...history.map((h) => ({ role: h.role, content: h.content })),
    { role: "user", content: userMessage },
  ];

  const fleetModels = resolveFleetModels(orgModel, "balanced");
  const chosenModel = orgModel.model?.trim() || fleetModels.lead;
  const chatModelConfig: OrgModelConfig = {
    ...orgModel,
    reasoningEffort: orgModel.reasoningEffort ?? "low",
    speedMode: orgModel.speedMode ?? "fast",
  };

  const baseFetch = input.fetchImpl ?? ctx.fetchImpl;
  let upstreamFailure: string | null = null;
  const trackedFetch: typeof fetch = async (reqUrl, init) => {
    try {
      const res = await baseFetch(reqUrl, init);
      if (!res.ok) {
        upstreamFailure = `Model provider returned HTTP ${res.status}.`;
      }
      return res;
    } catch (err) {
      upstreamFailure =
        err instanceof Error && err.message.trim()
          ? `Model request failed: ${err.message.trim()}`
          : "Network error reaching the model provider.";
      throw err;
    }
  };

  let rawModelReply: string;
  try {
    const res = await invokeOrgModel(
      chatModelConfig,
      {
        model: chosenModel,
        estimatedMaxCostUsd: 0.05,
        messages,
      },
      {
        fetchImpl: trackedFetch,
        allowLiveCli: ctx.allowLiveCli,
        ...(apiKey ? { apiKey } : {}),
        modelOverride: chosenModel,
      },
    );
    if (upstreamFailure) {
      return {
        ok: false,
        status: 502,
        error: "llm_error",
        message: upstreamFailure,
        mode,
        crewId,
        executedActions: [],
        references: [{ label: "Check model settings", route: "#settings/models" }],
        snapshotSummary: snapshot.summary,
      };
    }
    rawModelReply = res.content;
  } catch (err) {
    return {
      ok: false,
      status: 502,
      error: "llm_error",
      message:
        upstreamFailure ??
        (err instanceof Error && err.message.trim()
          ? `Model request failed: ${err.message.trim()}`
          : "The configured model could not be reached right now."),
      mode,
      crewId,
      executedActions: [],
      references: [{ label: "Check model settings", route: "#settings/models" }],
      snapshotSummary: snapshot.summary,
    };
  }

  const parsed = parseWorkspaceChatModelOutput(rawModelReply);
  const executedActions: WorkspaceChatActionReceipt[] = [];
  const suggestedCrews = new Set<string>();
  const trimmedMessage = input.message.trim();
  for (const rawAction of parsed.rawActions.slice(0, 8)) {
    executedActions.push(
      await executeValidatedAction(ctx, input.caller, mode, rawAction, {
        userMessage: trimmedMessage,
        suggestedCrews,
      }),
    );
  }

  const anyMutated = executedActions.some((a) => a.ok);
  const refSeen = new Set<string>();
  const references: WorkspaceChatReference[] = [];
  const pushRef = (ref: WorkspaceChatReference) => {
    if (!refSeen.has(ref.route)) {
      refSeen.add(ref.route);
      references.push(ref);
    }
  };
  for (const ref of parsed.references) {
    pushRef(ref);
  }
  for (const receipt of executedActions) {
    if (receipt.ok && receipt.route) {
      pushRef({ label: receipt.label, route: receipt.route });
    }
  }

  const finalSnapshot = anyMutated
    ? buildWorkspaceChatSnapshot(ctx, { crewId, caller: input.caller })
    : snapshot;

  return {
    ok: true,
    reply: parsed.reply || "Done.",
    mode,
    crewId,
    model: chosenModel,
    executedActions,
    references: references.slice(0, 8),
    snapshotSummary: finalSnapshot.summary,
    ...(anyMutated ? { updatedState: filterStateForCaller(ctx.getState(), input.caller) } : {}),
  };
}
