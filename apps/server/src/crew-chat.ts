import { join } from "node:path";
import {
  type Crew,
  type HorizonWorkbenchState,
  type SessionRecord,
  type SessionThread,
  type TraceEvent,
  crewMode,
  crewStatus,
} from "@horizon/core";
import type { OrgWiki } from "@horizon/wiki";
import { crewSlug } from "./daemon-helpers.js";
import type { LiveRunSnapshot } from "./daemon.js";
import { type OrgModelConfig, invokeOrgModel, resolveFleetModels } from "./llm-adapter.js";
import {
  extractFirstJsonObject,
  listEntityMemorySummaries,
  readCrewMemory,
  readCrewPlan,
  trimClean,
} from "./runner-helpers.js";
import type { EncryptedHostVault } from "./vault.js";

export interface CrewChatInput {
  readonly crew: Crew;
  readonly state: HorizonWorkbenchState;
  readonly thread: SessionThread;
  readonly userMessage: string;
  readonly steerRequested?: boolean;
  readonly dataDir: string;
  readonly nowMs: () => number;
  readonly wiki: OrgWiki;
  readonly secretVault: EncryptedHostVault;
  readonly orgModel: OrgModelConfig;
  readonly sessions: readonly SessionRecord[];
  readonly liveSnapshot: LiveRunSnapshot | null;
  readonly fetchImpl: typeof fetch;
  readonly allowLiveCli: boolean;
}

export interface CrewChatOutput {
  readonly reply: string;
  readonly appliedNudge?: string;
  readonly model: string;
  readonly source: "llm" | "fallback";
  readonly liveRunActive: boolean;
}

interface ParsedChatJson {
  readonly reply: string;
  readonly suggestedNudge?: string;
}

function summarizeTraceEvent(evt: TraceEvent): string | null {
  if (evt.kind === "tool_call") {
    const argsPreview = trimClean(JSON.stringify(evt.args), 140);
    const resultPreview = trimClean(JSON.stringify(evt.result), 180);
    return `tool ${evt.tool}(${argsPreview}) -> ${resultPreview}`;
  }
  if (evt.kind === "worker_status") {
    const detail = evt.summary
      ? trimClean(evt.summary, 140)
      : evt.taskPreview
        ? trimClean(evt.taskPreview, 120)
        : "";
    const verdict = evt.verdict ? ` [${evt.verdict}]` : "";
    return `worker ${evt.role} (${evt.mode}, d${evt.depth}) ${evt.status}${verdict}${detail ? `: ${detail}` : ""}`;
  }
  if (evt.kind === "inbound_trigger") {
    const text =
      typeof evt.payload.text === "string"
        ? evt.payload.text
        : typeof evt.payload.feedbackText === "string"
          ? evt.payload.feedbackText
          : "";
    return `trigger ${evt.topic} from ${evt.actor}${text ? `: ${trimClean(text, 120)}` : ""}`;
  }
  if (evt.kind === "decision") {
    return `decision (${evt.outcome ?? evt.plane}): ${trimClean(evt.summary, 160)}`;
  }
  return null;
}

function assembleCrewChatContext(input: CrewChatInput): {
  readonly contextBlock: string;
  readonly planText: string;
  readonly openInboxCount: number;
} {
  const { crew, state, liveSnapshot } = input;
  const crewDir = join(input.dataDir, "crews", crewSlug(crew.id));
  const status = crewStatus(crew);
  const mode = crewMode(crew);
  const planText = readCrewPlan(crewDir);
  const memoryText = readCrewMemory(crewDir);
  const entities = listEntityMemorySummaries(crewDir, 6, 420);
  const openInbox = state.inbox.filter((i) => i.crewId === crew.id && i.status === "open");
  const recentDecisions = state.decisionLedger.filter((d) => d.crewName === crew.name).slice(0, 8);
  const completedSessions = input.sessions
    .filter((s) => !liveSnapshot || s.sessionId !== liveSnapshot.runId)
    .slice(-5);
  const wikiHits = input.wiki
    .search(
      `${input.userMessage} ${crew.goal?.headline ?? crew.summary}`,
      { teamIds: [...crew.access.sharedTeams] },
      4,
    )
    .map((h) => `- [[${h.path}]] ${h.title}: ${trimClean(h.snippet, 180)}`);

  const sections: string[] = [];

  // 1. Live in-flight run snapshot
  if (liveSnapshot) {
    const elapsedSec = Math.max(0, Math.round((input.nowMs() - liveSnapshot.startedAtMs) / 1000));
    const stepText =
      liveSnapshot.currentStep > 0
        ? `Step ${liveSnapshot.currentStep}/${liveSnapshot.maxSteps}`
        : `Starting (max ${liveSnapshot.maxSteps} steps)`;
    const workerLines = liveSnapshot.workers.map((w) => {
      const detail = w.summary
        ? trimClean(w.summary, 140)
        : w.taskPreview
          ? trimClean(w.taskPreview, 120)
          : "";
      const verdict = w.verdict ? ` [${w.verdict}]` : "";
      return `  - ${w.role} (${w.mode}, d${w.depth}, ${w.model}): ${w.status}${verdict}${detail ? ` — ${detail}` : ""}`;
    });
    const eventLines = liveSnapshot.recentEvents
      .map(summarizeTraceEvent)
      .filter((l): l is string => Boolean(l))
      .slice(-14)
      .map((l) => `  - ${l}`);
    sections.push(
      [
        "## LIVE IN-FLIGHT RUN (ACTIVE RIGHT NOW)",
        `- Run ID: ${liveSnapshot.runId} (running for ${elapsedSec}s)`,
        `- Current step: ${stepText}`,
        `- Working on now: ${liveSnapshot.lastProgressLabel}`,
        ...(workerLines.length > 0
          ? ["- Active & completed workers in this run:", ...workerLines]
          : ["- Workers in this run: None spawned yet"]),
        ...(eventLines.length > 0 ? ["- Recent live trace events:", ...eventLines] : []),
      ].join("\n"),
    );
  } else {
    sections.push("## LIVE RUN STATUS\nNo run currently in flight (idle between cycles).");
  }

  // 2. Crew goal, KPIs, status, spend, nudges, guardrails
  const kpiLines = crew.responsibilities
    .flatMap((r) => r.metrics)
    .map((m) => `  - ${m.label}: ${m.current} (target ${m.target}, ${m.status})`);
  sections.push(
    [
      "## CREW OVERVIEW",
      `- Crew: ${crew.name} (${crew.harnessVersion}, tier=${crew.modelTier ?? "balanced"})`,
      `- Status: ${status} | Autonomy mode: ${mode}`,
      `- Goal: ${crew.goal?.headline ?? crew.summary}`,
      ...(crew.goal?.progressSummary ? [`- Overall progress: ${crew.goal.progressSummary}`] : []),
      ...(crew.goal?.nextStep ? [`- Next milestone: ${crew.goal.nextStep}`] : []),
      `- Daily spend: $${(crew.spentTodayUsd ?? 0).toFixed(2)} / $${(crew.dailyBudgetUsd ?? 25).toFixed(0)} cap`,
      `- Active steering nudges: ${(crew.nudges ?? []).join(" | ") || "None"}`,
      `- Guardrails: ${(crew.guardrails ?? []).join(" | ") || "Standard policy"}`,
      ...(kpiLines.length > 0 ? ["- KPIs:", ...kpiLines] : []),
    ].join("\n"),
  );

  // 3. Open Inbox items
  if (openInbox.length > 0) {
    sections.push(
      [
        `## WAITING ON HUMAN IN INBOX (${openInbox.length} open)`,
        ...openInbox
          .slice(0, 8)
          .map(
            (i) =>
              `- [${i.category}] ${i.title} (${i.contextEntity})${i.pausedBy ? ` — paused by: ${i.pausedBy}` : ""}: ${trimClean(i.summary, 160)}`,
          ),
      ].join("\n"),
    );
  } else {
    sections.push("## WAITING ON HUMAN IN INBOX\nNone — zero open blockers waiting on approval.");
  }

  // 4. Persistent PLAN.md, MEMORY.md, and entities/*.md
  if (planText.trim()) {
    sections.push(`## PLAN.md\n${planText.slice(0, 2_500)}`);
  }
  if (memoryText.trim()) {
    sections.push(`## MEMORY.md\n${memoryText.slice(0, 2_200)}`);
  }
  if (entities.length > 0) {
    sections.push(
      [
        "## TRACKED ENTITIES (entities/*.md)",
        ...entities.map((e) => `### ${e.key}\n${e.excerpt}`),
      ].join("\n"),
    );
  }

  // 5. Recent completed sessions & decision ledger
  if (completedSessions.length > 0) {
    sections.push(
      [
        "## RECENT COMPLETED SESSIONS",
        ...completedSessions.map((s) => {
          const toolCount = s.events.filter((e) => e.kind === "tool_call").length;
          const stamp = new Date(s.startedAtMs).toISOString().slice(11, 19);
          return `- ${s.sessionId} (${stamp}, ${s.outcome?.passed ? "passed" : "attention"}, ${toolCount} tool calls): ${trimClean(s.outcome?.summary ?? "Completed", 180)}`;
        }),
      ].join("\n"),
    );
  }
  if (recentDecisions.length > 0) {
    sections.push(
      [
        "## RECENT DECISION LEDGER",
        ...recentDecisions.map(
          (d) => `- [${d.timestamp}] ${d.decision} (${d.outcome}): ${trimClean(d.rationale, 150)}`,
        ),
      ].join("\n"),
    );
  }

  // 6. Org Wiki hits
  if (wikiHits.length > 0) {
    sections.push(["## RELEVANT COMPANY KNOWLEDGE (ORG WIKI)", ...wikiHits].join("\n"));
  }

  return {
    contextBlock: sections.join("\n\n"),
    planText,
    openInboxCount: openInbox.length,
  };
}

function parseChatModelOutput(raw: string): ParsedChatJson {
  const trimmed = raw.trim();
  const jsonText = extractFirstJsonObject(trimmed);
  if (jsonText) {
    try {
      const obj = JSON.parse(jsonText) as Record<string, unknown>;
      if (typeof obj.reply === "string" && obj.reply.trim()) {
        const suggestedNudge =
          typeof obj.suggestedNudge === "string" && obj.suggestedNudge.trim()
            ? trimClean(obj.suggestedNudge, 160)
            : undefined;
        return {
          reply: obj.reply.trim(),
          ...(suggestedNudge ? { suggestedNudge } : {}),
        };
      }
    } catch {
      // Fall through to plain text.
    }
  }
  return { reply: trimmed };
}

function buildDeterministicCrewReply(input: CrewChatInput, planText: string): string {
  const { crew, state, liveSnapshot } = input;
  const status = crewStatus(crew);
  const openInbox = state.inbox.filter((i) => i.crewId === crew.id && i.status === "open");
  const completedSessions = input.sessions.filter(
    (s) => !liveSnapshot || s.sessionId !== liveSnapshot.runId,
  );
  const lines: string[] = [];

  if (liveSnapshot) {
    const elapsedSec = Math.max(0, Math.round((input.nowMs() - liveSnapshot.startedAtMs) / 1000));
    const stepPart =
      liveSnapshot.currentStep > 0
        ? `step ${liveSnapshot.currentStep}/${liveSnapshot.maxSteps}`
        : "starting up";
    lines.push(
      `Live right now (${stepPart}, ${elapsedSec}s into run ${liveSnapshot.runId}): ${liveSnapshot.lastProgressLabel}.`,
    );
    const activeWorkers = liveSnapshot.workers.filter((w) => w.status === "running");
    const doneWorkers = liveSnapshot.workers.filter((w) => w.status !== "running");
    if (activeWorkers.length > 0) {
      lines.push(
        `Active workers: ${activeWorkers.map((w) => `${w.role} (${w.mode})`).join(", ")}.`,
      );
    } else if (doneWorkers.length > 0) {
      lines.push(
        `Completed workers this run: ${doneWorkers.map((w) => `${w.role}${w.verdict ? ` [${w.verdict}]` : ""}`).join(", ")}.`,
      );
    }
    const recentTools = liveSnapshot.recentEvents
      .filter((e): e is Extract<TraceEvent, { kind: "tool_call" }> => e.kind === "tool_call")
      .slice(-3)
      .map((e) => e.tool);
    if (recentTools.length > 0) {
      lines.push(`Recent tool calls: ${recentTools.join(" -> ")}.`);
    }
  } else {
    const progress =
      crew.goal?.progressSummary ??
      crew.responsibilities[0]?.latest?.headline ??
      "Ready for the next cycle.";
    lines.push(
      `${crew.name} is currently ${status === "paused" ? "paused" : status === "dry_run" ? "in dry run" : "idle between cycles"}. ${progress}`,
    );
    if (crew.goal?.nextStep) {
      lines.push(`Next milestone: ${crew.goal.nextStep}.`);
    }
  }

  if (openInbox.length > 0) {
    lines.push(
      `Waiting on you in Inbox (${openInbox.length}): ${openInbox
        .slice(0, 3)
        .map((i) => `"${i.title}"${i.pausedBy ? ` (${i.pausedBy})` : ""}`)
        .join("; ")}.`,
    );
  }

  const uncheckedPlan = planText
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("- [ ] ") || l.startsWith("* [ ] "))
    .slice(0, 3)
    .map((l) => l.slice(6).trim());
  if (uncheckedPlan.length > 0) {
    lines.push(`Open PLAN.md items: ${uncheckedPlan.join(" | ")}.`);
  }

  if ((crew.nudges ?? []).length > 0) {
    lines.push(`Active steering: ${(crew.nudges ?? []).join(" | ")}.`);
  }

  if (completedSessions.length > 0) {
    const latest = completedSessions.at(-1);
    if (latest?.outcome?.summary) {
      lines.push(`Last completed run: ${trimClean(latest.outcome.summary, 160)}`);
    }
  }

  if (input.steerRequested) {
    lines.push(
      liveSnapshot
        ? "Applied your steering note live — the running crew will pick it up on its very next turn."
        : "Saved your steering note and queued the crew to act on it.",
    );
  }

  return lines.join("\n\n");
}

/**
 * Answers conversational status & steering questions about a crew completely OUTSIDE
 * the crew's execution mailbox so users get immediate grounded answers even while a
 * crew is mid-run.
 */
export async function answerCrewChat(input: CrewChatInput): Promise<CrewChatOutput> {
  const fastModel = resolveFleetModels(input.orgModel, input.crew.modelTier ?? "balanced").fast;
  const { contextBlock, planText } = assembleCrewChatContext(input);
  const liveRunActive = input.liveSnapshot !== null;
  const apiKey =
    input.orgModel.mode === "api_key"
      ? input.secretVault.getNamed(`llm:${input.orgModel.provider}`)
      : undefined;
  const canInvokeLiveModel =
    (input.orgModel.mode === "cli" && input.allowLiveCli) ||
    (input.orgModel.mode === "api_key" && Boolean(apiKey)) ||
    input.orgModel.provider === "ollama" ||
    input.orgModel.mode === "local";

  const fallbackSteering = input.steerRequested ? trimClean(input.userMessage, 140) : undefined;

  if (!canInvokeLiveModel) {
    return {
      reply: buildDeterministicCrewReply(input, planText),
      ...(fallbackSteering ? { appliedNudge: fallbackSteering } : {}),
      model: fastModel,
      source: "fallback",
      liveRunActive,
    };
  }

  const systemPrompt = [
    `You are the live status & collaboration voice for the Horizon crew "${input.crew.name}".`,
    "Answer the user's question concisely and directly in plain English, strictly grounded in the live context below (cite exact current steps, active workers, PRs, files, PLAN.md items, or open Inbox blockers — never invent progress or claim work that isn't in the record).",
    "Do NOT dump raw JSON or internal schema IDs unless helpful (like PR numbers or file paths).",
    ...(input.steerRequested === false
      ? [
          "This is a read-only question from a viewer. Do NOT include `suggestedNudge`.",
          'Reply with strictly ONE valid JSON object: {"reply":"your clear plain-English answer (paragraphs separated by \\n\\n)"}',
        ]
      : [
          "If the user is explicitly asking you to change direction, reprioritize, stop doing something, or focus on a specific task right now, include a concise 1-sentence `suggestedNudge` that will be injected into the running crew on its very next turn. For purely informational questions ('where are you at?', 'what's blocked?'), omit `suggestedNudge`.",
          'Reply with strictly ONE valid JSON object: {"reply":"your clear plain-English answer (paragraphs separated by \\n\\n)","suggestedNudge":"optional 1-sentence steering note or omit"}',
        ]),
    "",
    contextBlock,
  ].join("\n");

  const priorTurns: { role: string; content: string }[] = [];
  for (const msg of input.thread.messages.slice(-12)) {
    const role = msg.author === "user" ? "user" : "assistant";
    const last = priorTurns.at(-1);
    if (last && last.role === role) {
      last.content = `${last.content}\n\n${msg.text}`;
    } else {
      priorTurns.push({ role, content: msg.text });
    }
  }
  const userTurnText = input.steerRequested
    ? `${input.userMessage}\n\n[The user enabled "Steer running crew" on this message — include a concise suggestedNudge.]`
    : input.userMessage;
  const lastPrior = priorTurns.at(-1);
  if (lastPrior && lastPrior.role === "user") {
    lastPrior.content = `${lastPrior.content}\n\n${userTurnText}`;
  } else {
    priorTurns.push({ role: "user", content: userTurnText });
  }

  const chatModelConfig: OrgModelConfig = {
    ...input.orgModel,
    reasoningEffort: "low",
    speedMode: "fast",
  };

  try {
    const res = await invokeOrgModel(
      chatModelConfig,
      {
        model: fastModel,
        estimatedMaxCostUsd: 0.02,
        messages: [{ role: "system", content: systemPrompt }, ...priorTurns],
      },
      {
        fetchImpl: input.fetchImpl,
        allowLiveCli: input.allowLiveCli,
        ...(apiKey ? { apiKey } : {}),
        modelOverride: fastModel,
      },
    );
    const parsed = parseChatModelOutput(res.content);
    if (parsed.reply) {
      const appliedNudge =
        input.steerRequested === false
          ? undefined
          : (parsed.suggestedNudge ?? (input.steerRequested ? fallbackSteering : undefined));
      return {
        reply: parsed.reply,
        ...(appliedNudge ? { appliedNudge } : {}),
        model: fastModel,
        source: "llm",
        liveRunActive,
      };
    }
  } catch {
    // Fall through cleanly to deterministic grounded status summary.
  }

  return {
    reply: buildDeterministicCrewReply(input, planText),
    ...(fallbackSteering ? { appliedNudge: fallbackSteering } : {}),
    model: fastModel,
    source: "fallback",
    liveRunActive,
  };
}
