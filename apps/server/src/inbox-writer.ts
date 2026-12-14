import type { InboxCategory } from "@horizon/core";
import { type OrgModelConfig, invokeOrgModel, resolveWriterModel } from "./llm-adapter.js";

export interface InboxBriefInput {
  readonly category: InboxCategory;
  readonly crewName: string;
  readonly crewGoal: string;
  readonly rawTitle: string;
  readonly rawContext: string;
  readonly pausedBy?: string;
  readonly toolCall?: {
    readonly tool: string;
    readonly args: Record<string, unknown>;
  };
  readonly patch?: {
    readonly targetPath: string;
    readonly rationale: string;
    readonly gateReason: string;
    readonly diffPreview: string;
  };
  readonly orgModel: OrgModelConfig;
  readonly apiKey?: string;
  readonly fetchImpl: typeof fetch;
  readonly allowLiveCli: boolean;
}

export interface ComposedInboxBrief {
  readonly title: string;
  readonly summary: string;
  readonly proposedAction: string;
  readonly previewDiff?: {
    readonly title: string;
    readonly content: string;
  };
}

function asText(val: unknown): string {
  return typeof val === "string" ? val.trim() : "";
}

function buildWritePreviewDiff(
  tool: string,
  args: Record<string, unknown>,
): { readonly title: string; readonly content: string } | undefined {
  const path = asText(args.path);
  const content = asText(args.content);
  if (!path || !content) {
    return undefined;
  }
  const repo = asText(args.repo);
  const head = asText(args.head);
  const base = asText(args.base) || "main";
  const branch = head ? ` (${head} -> ${base})` : "";
  const title = repo ? `${repo} · ${path}${branch}` : `${tool} · ${path}${branch}`;
  const lines = content
    .split("\n")
    .slice(0, 60)
    .map((line) => `+ ${line}`);
  if (content.split("\n").length > 60) {
    lines.push("  … (truncated)");
  }
  return { title, content: lines.join("\n") };
}

function fallbackBrief(input: InboxBriefInput): ComposedInboxBrief {
  if (input.toolCall) {
    const { tool, args } = input.toolCall;
    const repo = asText(args.repo);
    const channel = asText(args.channel);
    const prTitle = asText(args.title);
    const path = asText(args.path);
    const body = asText(args.body) || asText(args.text);
    const previewDiff = buildWritePreviewDiff(tool, args);

    const target = repo || (channel ? `#${channel}` : tool);
    const title = prTitle
      ? `Approve pull request: ${prTitle}`
      : channel
        ? `Approve message to #${channel}`
        : `Approve ${tool.replaceAll(".", " ")} on ${target}`;
    const details = [
      `${input.crewName} is ready to run an external action on ${target}${path ? ` (${path})` : ""}.`,
      body ? `Proposed message:\n${body.slice(0, 600)}` : "",
      input.pausedBy ? `Holding for your approval: ${input.pausedBy}.` : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    const proposedAction = prTitle
      ? `Open pull request "${prTitle}" on ${target}${path ? ` updating ${path}` : ""}`
      : `Execute ${tool.replaceAll(".", " ")} on ${target}`;
    return {
      title: title.slice(0, 120),
      summary: details,
      proposedAction,
      ...(previewDiff ? { previewDiff } : {}),
    };
  }

  if (input.patch) {
    return {
      title: input.rawTitle,
      summary: [input.patch.rationale, input.patch.gateReason].filter(Boolean).join("\n\n"),
      proposedAction: `Apply update to ${input.patch.targetPath} for ${input.crewName}`,
    };
  }

  return {
    title: input.rawTitle,
    summary: input.rawContext,
    proposedAction: "Reply in plain English so the crew can continue.",
  };
}

function parseComposedJson(
  raw: string,
): { readonly title?: string; readonly summary?: string; readonly proposedAction?: string } | null {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced?.[1] ?? raw;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(candidate.slice(start, end + 1));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const rec = parsed as Record<string, unknown>;
    if (rec.type === "final" || rec.type === "tool_call") {
      return null;
    }
    const title = typeof rec.title === "string" && rec.title.trim() ? rec.title.trim() : undefined;
    const summary =
      typeof rec.summary === "string" && rec.summary.trim() ? rec.summary.trim() : undefined;
    const proposedAction =
      typeof rec.proposedAction === "string" && rec.proposedAction.trim()
        ? rec.proposedAction.trim()
        : undefined;
    if (!title || !summary) {
      return null;
    }
    return {
      title,
      summary,
      ...(proposedAction ? { proposedAction } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Composes every human-facing Inbox item using the org's highest-clarity writer model
 * (Opus on Anthropic CLI/API) so approvals, questions, and harness updates read like a
 * concise, crystal-clear message from a teammate rather than raw tool JSON.
 */
export async function composeInboxBrief(input: InboxBriefInput): Promise<ComposedInboxBrief> {
  const base = fallbackBrief(input);
  const canInvokeLive =
    input.orgModel.mode === "local" ||
    input.orgModel.provider === "ollama" ||
    (input.orgModel.mode === "api_key" && Boolean(input.apiKey)) ||
    (input.orgModel.mode === "cli" && input.allowLiveCli);

  if (!canInvokeLive) {
    return base;
  }

  const writerModel = resolveWriterModel(input.orgModel);
  const payloadSummary = input.toolCall
    ? `External action: ${input.toolCall.tool}\nArguments: ${JSON.stringify(input.toolCall.args).slice(0, 2_400)}`
    : input.patch
      ? `Proposed harness file: ${input.patch.targetPath}\nRationale: ${input.patch.rationale}\nWhy human review is required: ${input.patch.gateReason}\nDiff:\n${input.patch.diffPreview.slice(0, 2_000)}`
      : `Raw draft: ${input.rawContext.slice(0, 2_000)}`;

  const res = await invokeOrgModel(
    input.orgModel,
    {
      model: writerModel ?? input.orgModel.model ?? "opus",
      estimatedMaxCostUsd: 0.06,
      messages: [
        {
          role: "system",
          content: [
            "You write short, crystal-clear Inbox messages for a busy human approving or guiding an autonomous Horizon crew.",
            "Write in plain, direct English — never paste raw JSON blobs, internal tool names like `github.createPullRequest`, or internal schema jargon.",
            "Return strictly ONE valid JSON object with keys: title, summary, proposedAction.",
            '- "title": 5-10 word human headline describing the concrete action or question.',
            '- "summary": 2-3 short paragraphs separated by \\n\\n. Paragraph 1: what the crew found or prepared. Paragraph 2: exact details of what will happen if approved (target repo/branch/channel, files changed, or exact options for a question). Paragraph 3 (if relevant): why it paused or what decision is needed.',
            '- "proposedAction": 1 clear sentence describing what clicking Approve will do (or for a question, a short prompt telling the human what to answer).',
          ].join("\n"),
        },
        {
          role: "user",
          content: [
            `Inbox category: ${input.category}`,
            `Crew: ${input.crewName}`,
            `Crew goal: ${input.crewGoal}`,
            ...(input.pausedBy ? [`Guardrail / pause reason: ${input.pausedBy}`] : []),
            `Draft headline: ${input.rawTitle}`,
            payloadSummary,
          ].join("\n"),
        },
      ],
    },
    {
      fetchImpl: input.fetchImpl,
      allowLiveCli: input.allowLiveCli,
      ...(input.apiKey ? { apiKey: input.apiKey } : {}),
      ...(writerModel ? { modelOverride: writerModel } : {}),
    },
  );

  const parsed = parseComposedJson(res.content);
  if (!parsed || (!parsed.title && !parsed.summary)) {
    return base;
  }
  return {
    title: (parsed.title ?? base.title).slice(0, 140),
    summary: parsed.summary ?? base.summary,
    proposedAction: parsed.proposedAction ?? base.proposedAction,
    ...(base.previewDiff ? { previewDiff: base.previewDiff } : {}),
  };
}
