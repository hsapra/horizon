import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import type {
  Crew,
  FleetTriggerKind,
  HarnessArtifact,
  InboxItem,
  SessionRecord,
  ToolTransport,
  TraceEvent,
} from "@horizon/core";
import { canonicalHarnessPath, crewMode } from "@horizon/core";
import {
  type CapabilityClaims,
  type ConnectedMcpServer,
  type RpcToolDefinition,
  createGitHubConnectorTools,
  createMcpProxyTools,
  createSlackConnectorTools,
} from "@horizon/proxy";
import type { RuntimeStore } from "@horizon/runtime";
import type { SandboxBrowserRequest, SandboxFsRequest } from "@horizon/sandbox";
import type { OrgWiki } from "@horizon/wiki";
import { crewSlug, persistAndVerifyCrewScript, persistCrewArtifactFile } from "./daemon-helpers.js";
import { evaluateWriteGuardrails } from "./guardrail-gate.js";
import { composeInboxBrief } from "./inbox-writer.js";
import {
  type OrgModelConfig,
  boundJsonValue,
  invokeOrgModel,
  resolveFleetModels,
} from "./llm-adapter.js";
import type { SandboxManager } from "./sandbox-manager.js";
import type { EncryptedHostVault } from "./vault.js";

const DEFAULT_CHECKPOINT_STEPS = 50;
const COMPACT_RECENT_MESSAGES = 14;
const MAX_MEMORY_CHARS = 12_000;
const IGNORED_WORKSPACE_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  ".venv",
  "__pycache__",
  ".next",
  "build",
]);

export interface InboundCrewTrigger {
  readonly triggerKind: FleetTriggerKind;
  readonly actor: string;
  readonly topic: string;
  readonly payload: Record<string, unknown>;
  readonly feedbackText?: string;
}

export interface PendingToolWrite {
  readonly itemId: string;
  readonly idempotencyKey: string;
  readonly runId: string;
  readonly crewId: string;
  readonly tool: string;
  readonly args: Record<string, unknown>;
  readonly createdAtMs: number;
}

export interface ExecutedWriteOutcome {
  readonly tool: string;
  readonly result: unknown;
  readonly alreadyExecuted: boolean;
}

export interface CrewRunInput {
  readonly runId: string;
  readonly crew: Crew;
  readonly assignee: { readonly name: string; readonly role: string };
  readonly orgMembers?: readonly { readonly name: string; readonly role: string }[];
  readonly dataDir: string;
  readonly nowMs: () => number;
  readonly store: RuntimeStore;
  readonly wiki: OrgWiki;
  readonly secretVault: EncryptedHostVault;
  readonly sandboxManager?: SandboxManager;
  readonly mcpServers: readonly ConnectedMcpServer[];
  readonly orgModel: OrgModelConfig;
  readonly fetchImpl: typeof fetch;
  readonly allowLiveCli: boolean;
  readonly pendingWrites: Map<string, PendingToolWrite>;
  readonly trigger?: InboundCrewTrigger;
  /** When set, runs the exact same harness against a counterfactual replay transport (zero real I/O). */
  readonly replayTransport?: ToolTransport;
  /** Optional replay tool metadata so the model knows which tools exist in replay. */
  readonly replayTools?: readonly {
    readonly name: string;
    readonly effect: "read" | "write";
    readonly description?: string;
    readonly inputSchema?: string;
  }[];
  /** Additional harness skill/script context injected into the system prompt (used by both live and v1/v2 replay). */
  readonly harnessFiles?: readonly { readonly path: string; readonly content: string }[];
  /** Human-approved rules & Inbox answers learned by this crew. */
  readonly learnedRules?: readonly string[];
  readonly maxSteps?: number;
}

export interface CrewRunOutput {
  readonly session: SessionRecord;
  readonly action: string;
  readonly summary: string;
  readonly overallProgress?: string;
  readonly status: "progressed" | "needs_human_input";
  readonly costUsd: number;
  readonly nextCheckSeconds: number;
  readonly authoredArtifacts: readonly HarnessArtifact[];
  readonly createdInboxItems: readonly InboxItem[];
  readonly plane: "script" | "agent";
  readonly nextStep?: string;
  readonly spawnedSpecialists?: readonly {
    readonly role: string;
    readonly model: string;
    readonly costUsd: number;
  }[];
}

interface ResolvedToolEntry {
  readonly def: RpcToolDefinition;
  readonly requireInboxApproval: boolean;
}

type KpiReadingEntry = {
  readonly value: number;
  readonly display?: string;
  readonly evidence: string;
};

type RunnerStep =
  | {
      readonly type: "tool_call";
      readonly tool: string;
      readonly args: Record<string, unknown>;
      readonly reason: string;
    }
  | {
      readonly type: "final";
      readonly status: "progressed" | "needs_human_input";
      readonly action: string;
      readonly summary: string;
      readonly overallProgress?: string;
      readonly nextMilestone?: string;
      readonly planUpdate?: string;
      readonly memoryUpdate?: string;
      readonly nextCheckSeconds: number;
      readonly inboxQuestion?: string;
      readonly kpiReadings?: Readonly<Record<string, KpiReadingEntry>>;
      readonly parseFailed?: boolean;
    };

export function buildLiveConnectorTools(params: {
  readonly secretVault: EncryptedHostVault;
  readonly mcpServers: readonly ConnectedMcpServer[];
  readonly fetchImpl: typeof fetch;
  readonly allowAskInbox?: boolean;
}): Map<string, ResolvedToolEntry> {
  const map = new Map<string, ResolvedToolEntry>();
  if (params.secretVault.getNamed("github")) {
    for (const def of createGitHubConnectorTools({ fetchImpl: params.fetchImpl })) {
      map.set(def.name, { def, requireInboxApproval: false });
    }
  }
  if (params.secretVault.getNamed("slack")) {
    for (const def of createSlackConnectorTools({ fetchImpl: params.fetchImpl })) {
      map.set(def.name, { def, requireInboxApproval: false });
    }
  }
  for (const server of params.mcpServers) {
    if (server.status !== "connected") {
      continue;
    }
    const effectiveServer: ConnectedMcpServer = params.allowAskInbox
      ? {
          ...server,
          tools: server.tools.map((t) =>
            t.permission === "ask_inbox" ? { ...t, permission: "allow" } : t,
          ),
        }
      : server;
    const askSet = new Set(
      server.tools.filter((t) => t.permission === "ask_inbox").map((t) => t.name),
    );
    for (const def of createMcpProxyTools(effectiveServer, params.fetchImpl)) {
      const rawName = def.name.split(".").slice(2).join(".");
      map.set(def.name, {
        def,
        requireInboxApproval: !params.allowAskInbox && askSet.has(rawName),
      });
    }
  }
  return map;
}

function resolveSecret(vault: EncryptedHostVault, connector: string): string | undefined {
  return vault.getNamed(connector) ?? vault.getById(connector);
}

function makeClaims(
  runId: string,
  crew: Crew | undefined,
  crewId: string,
  allowedTools: readonly string[],
  nowSec: number,
): CapabilityClaims {
  return {
    runId,
    crewId: crew?.id ?? crewId,
    responsibilityId: crew?.responsibilities[0]?.id ?? `${crewId}/resp-1`,
    goalId: crew?.goal?.kpiLabel ?? crewId,
    authMode: "service-only",
    allowedTools,
    budgetCapUsd: crew?.dailyBudgetUsd ?? 25,
    iat: nowSec,
    exp: nowSec + 300,
  };
}

async function invokeLiveTool(params: {
  readonly def: RpcToolDefinition;
  readonly runId: string;
  readonly crew: Crew | undefined;
  readonly crewId: string;
  readonly args: Record<string, unknown>;
  readonly secretVault: EncryptedHostVault;
  readonly nowSec: number;
}): Promise<
  { readonly ok: true; readonly result: unknown } | { readonly ok: false; readonly error: string }
> {
  const secret =
    resolveSecret(params.secretVault, params.def.connector) ??
    (params.def.name.startsWith("mcp.") ? "mcp_public" : undefined);
  if (!secret) {
    return { ok: false, error: `missing_credential:${params.def.connector}` };
  }
  const claims = makeClaims(
    params.runId,
    params.crew,
    params.crewId,
    [params.def.name],
    params.nowSec,
  );
  try {
    const result = await params.def.handler({ claims, injectedSecret: secret, args: params.args });
    return { ok: true, result };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function listWorkspaceFiles(baseDir: string, rootDir = baseDir, depth = 0): string[] {
  if (!existsSync(baseDir)) {
    return [];
  }
  const out: string[] = [];
  for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || IGNORED_WORKSPACE_DIRS.has(entry.name)) {
      continue;
    }
    const full = join(baseDir, entry.name);
    const rel = relative(rootDir, full).replace(/\\/g, "/");
    if (entry.isDirectory()) {
      // Summarize cloned repos as top-level directories instead of walking thousands of repo files.
      if (rel.startsWith("repos/") && depth >= 1) {
        out.push(`${rel}/`);
      } else if (depth < 3) {
        out.push(...listWorkspaceFiles(full, rootDir, depth + 1));
      } else {
        out.push(`${rel}/`);
      }
    } else {
      out.push(rel);
    }
    if (out.length >= 60) {
      break;
    }
  }
  return out.slice(0, 60);
}

function readCrewPlan(crewDir: string): string {
  const file = join(crewDir, "PLAN.md");
  return existsSync(file) ? readFileSync(file, "utf8").slice(0, 4_000) : "";
}

function readCrewMemory(crewDir: string): string {
  const file = join(crewDir, "MEMORY.md");
  return existsSync(file) ? readFileSync(file, "utf8").slice(0, 4_000) : "";
}

function writeCrewMemory(
  crewDir: string,
  content: string,
  mode: "replace" | "append" = "replace",
): number {
  mkdirSync(crewDir, { recursive: true });
  const file = join(crewDir, "MEMORY.md");
  const trimmed = content.trim();
  let nextText = trimmed;
  if (mode === "append" && existsSync(file)) {
    const existing = readFileSync(file, "utf8").trim();
    nextText = existing ? `${existing}\n\n${trimmed}` : trimmed;
  }
  if (nextText.length > MAX_MEMORY_CHARS) {
    const header =
      "<!-- Earlier scratchpad notes trimmed; distill durable guides into Org LLM Wiki via wiki.write -->\n\n";
    nextText = `${header}${nextText.slice(-(MAX_MEMORY_CHARS - header.length))}`;
  }
  writeFileSync(file, nextText, "utf8");
  return nextText.length;
}

/**
 * Keeps long continuous runs fast and within context bounds by compacting middle turns
 * once history exceeds the active window while preserving system prompt, goal/memory
 * context, and the latest full tool exchanges.
 */
function buildModelMessages(
  messages: readonly { readonly role: string; readonly content: string }[],
): { role: string; content: string }[] {
  if (messages.length <= COMPACT_RECENT_MESSAGES + 2) {
    return messages.map((m) => ({ role: m.role, content: m.content }));
  }
  const head = messages.slice(0, 2);
  const middle = messages.slice(2, messages.length - COMPACT_RECENT_MESSAGES);
  const tail = messages.slice(-COMPACT_RECENT_MESSAGES);
  const digestLines: string[] = [];
  for (const msg of middle) {
    const line = msg.content.replace(/\s+/g, " ").trim().slice(0, 200);
    digestLines.push(`- ${msg.role}: ${line}`);
  }
  const digestText = digestLines.join("\n").slice(0, 3_600);
  return [
    ...head.map((m) => ({ role: m.role, content: m.content })),
    {
      role: "user",
      content: [
        `[Compacted summary of ${middle.length} earlier messages in this run — full workspace files, PLAN.md, MEMORY.md, and Org LLM Wiki remain persistent on disk:]`,
        digestText,
      ].join("\n"),
    },
    ...tail.map((m) => ({ role: m.role, content: m.content })),
  ];
}

function trimClean(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) {
    return clean;
  }
  const cut = clean.slice(0, maxChars);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > maxChars * 0.5 ? cut.slice(0, lastSpace) : cut).replace(/[.,;:\-–]+$/, "")}…`;
}

function extractNextStepFromPlan(planText: string): string | undefined {
  if (!planText.trim()) {
    return undefined;
  }
  const lines = planText.split("\n").map((l) => l.trim());
  const unchecked = lines.find((l) => /^[-*]\s*\[\s\]\s+/.test(l));
  if (unchecked) {
    return trimClean(unchecked.replace(/^[-*]\s*\[\s\]\s+/, ""), 110);
  }
  return undefined;
}

function describeWriteTarget(tool: string, args: Record<string, unknown>): string {
  const repo = typeof args.repo === "string" ? args.repo : "";
  const issue =
    typeof args.issueNumber === "number" || typeof args.issueNumber === "string"
      ? `#${args.issueNumber}`
      : "";
  const channel = typeof args.channel === "string" ? `#${args.channel}` : "";
  if (repo) {
    return issue ? `${repo} ${issue}` : repo;
  }
  return channel || tool;
}

function extractFirstJsonObject(raw: string): string | null {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced?.[1] ?? raw;
  const start = candidate.indexOf("{");
  if (start === -1) {
    return null;
  }
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < candidate.length; i += 1) {
    const ch = candidate[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return candidate.slice(start, i + 1);
      }
    }
  }
  return null;
}

function parseRunnerStep(raw: string): RunnerStep {
  const jsonText = extractFirstJsonObject(raw);
  if (jsonText) {
    try {
      const parsed = JSON.parse(jsonText) as Record<string, unknown>;
      if (parsed.type === "tool_call" && typeof parsed.tool === "string" && parsed.tool.trim()) {
        const args =
          parsed.args && typeof parsed.args === "object" && !Array.isArray(parsed.args)
            ? (parsed.args as Record<string, unknown>)
            : {};
        return {
          type: "tool_call",
          tool: parsed.tool.trim(),
          args,
          reason:
            typeof parsed.reason === "string" && parsed.reason.trim()
              ? parsed.reason.trim()
              : `Invoke ${parsed.tool.trim()}`,
        };
      }
      const status = parsed.status === "needs_human_input" ? "needs_human_input" : "progressed";
      const rawNext =
        typeof parsed.nextCheckSeconds === "number" && Number.isFinite(parsed.nextCheckSeconds)
          ? parsed.nextCheckSeconds
          : status === "needs_human_input"
            ? 300
            : 90;
      const inboxQuestion =
        typeof parsed.inboxQuestion === "string" && parsed.inboxQuestion.trim()
          ? parsed.inboxQuestion.trim()
          : undefined;
      const kpiReadings: Record<string, KpiReadingEntry> = {};
      if (Array.isArray(parsed.kpiReadings)) {
        for (const item of parsed.kpiReadings) {
          if (!item || typeof item !== "object" || Array.isArray(item)) {
            continue;
          }
          const rec = item as Record<string, unknown>;
          const label = typeof rec.label === "string" ? rec.label.trim() : "";
          const value =
            typeof rec.value === "number" && Number.isFinite(rec.value) ? rec.value : Number.NaN;
          const evidence = typeof rec.evidence === "string" ? rec.evidence.trim() : "";
          const display =
            typeof rec.display === "string" && rec.display.trim() ? rec.display.trim() : undefined;
          if (label && Number.isFinite(value) && evidence) {
            kpiReadings[label] = {
              value,
              evidence: evidence.slice(0, 260),
              ...(display ? { display: display.slice(0, 40) } : {}),
            };
          }
        }
      }
      const overallProgress =
        typeof parsed.overallProgress === "string" && parsed.overallProgress.trim()
          ? trimClean(parsed.overallProgress, 240)
          : undefined;
      const nextMilestone =
        typeof parsed.nextMilestone === "string" && parsed.nextMilestone.trim()
          ? trimClean(parsed.nextMilestone, 110)
          : undefined;
      const planUpdate =
        typeof parsed.planUpdate === "string" && parsed.planUpdate.trim()
          ? parsed.planUpdate.trim()
          : undefined;
      const memoryUpdate =
        typeof parsed.memoryUpdate === "string" && parsed.memoryUpdate.trim()
          ? parsed.memoryUpdate.trim()
          : undefined;
      return {
        type: "final",
        status,
        action:
          typeof parsed.action === "string" && parsed.action.trim()
            ? parsed.action.trim()
            : "advance_goal",
        summary:
          typeof parsed.summary === "string" && parsed.summary.trim()
            ? parsed.summary.trim()
            : "Completed crew cycle.",
        ...(overallProgress ? { overallProgress } : {}),
        ...(nextMilestone ? { nextMilestone } : {}),
        ...(planUpdate ? { planUpdate } : {}),
        ...(memoryUpdate ? { memoryUpdate } : {}),
        nextCheckSeconds: Math.max(5, Math.min(600, Math.round(rawNext))),
        ...(inboxQuestion ? { inboxQuestion } : {}),
        ...(Object.keys(kpiReadings).length > 0 ? { kpiReadings } : {}),
      };
    } catch {
      // fall through
    }
  }
  return {
    type: "final",
    status: "progressed",
    action: "advance_goal",
    summary: raw.trim().slice(0, 160) || "Completed crew cycle.",
    nextCheckSeconds: 120,
    parseFailed: true,
  };
}

/**
 * Executes a queued guarded write tool ONCE (idempotently backed by `RuntimeStore` outbox)
 * after human Inbox approval.
 */
export async function executeApprovedWrite(params: {
  readonly itemId: string;
  readonly crew: Crew | undefined;
  readonly pendingWrites: Map<string, PendingToolWrite>;
  readonly store: RuntimeStore;
  readonly secretVault: EncryptedHostVault;
  readonly mcpServers: readonly ConnectedMcpServer[];
  readonly fetchImpl: typeof fetch;
  readonly nowMs: () => number;
}): Promise<ExecutedWriteOutcome | null> {
  const pending = params.pendingWrites.get(params.itemId);
  if (!pending) {
    return null;
  }
  const existing = params.store.getOutbox(pending.idempotencyKey);
  if (existing?.status === "sent") {
    params.pendingWrites.delete(params.itemId);
    return { tool: pending.tool, result: existing.result, alreadyExecuted: true };
  }
  const tools = buildLiveConnectorTools({
    secretVault: params.secretVault,
    mcpServers: params.mcpServers,
    fetchImpl: params.fetchImpl,
    allowAskInbox: true,
  });
  const entry = tools.get(pending.tool);
  if (!entry) {
    throw new Error(`Approved write tool "${pending.tool}" is not connected`);
  }
  const invoked = await invokeLiveTool({
    def: entry.def,
    runId: pending.runId,
    crew: params.crew,
    crewId: pending.crewId,
    args: pending.args,
    secretVault: params.secretVault,
    nowSec: Math.floor(params.nowMs() / 1000),
  });
  if (!invoked.ok) {
    throw new Error(invoked.error);
  }
  params.store.saveOutbox({
    idempotencyKey: pending.idempotencyKey,
    runId: pending.runId,
    stepKey: pending.itemId,
    actionType: pending.tool,
    idempotent: true,
    status: "sent",
    result: invoked.result,
    updatedAt: params.nowMs(),
  });
  params.pendingWrites.delete(params.itemId);
  return { tool: pending.tool, result: invoked.result, alreadyExecuted: false };
}

/**
 * Canonical crew harness execution engine used identically for BOTH live production cycles
 * and ADR 0004 counterfactual replay (`replayTransport` set).
 */
export async function executeCrewRun(input: CrewRunInput): Promise<CrewRunOutput> {
  const startedAt = input.nowMs();
  const isReplay = input.replayTransport !== undefined;
  const mode = crewMode(input.crew);
  const isDryRun = mode === "dry_run";
  const maxSteps = input.maxSteps ?? (isReplay ? 4 : DEFAULT_CHECKPOINT_STEPS);
  const slug = crewSlug(input.crew.id);
  const crewDir = join(input.dataDir, "crews", slug);
  const goalHeadline = input.crew.goal?.headline ?? input.crew.summary;

  const liveTools = isReplay
    ? new Map<string, ResolvedToolEntry>()
    : buildLiveConnectorTools({
        secretVault: input.secretVault,
        mcpServers: input.mcpServers,
        fetchImpl: input.fetchImpl,
      });

  const externalToolLines = isReplay
    ? (input.replayTools ?? []).map(
        (t) =>
          `- ${t.name} (${t.effect})${t.description ? ` — ${t.description}` : ""}${t.inputSchema ? ` | args: ${t.inputSchema}` : ""}`,
      )
    : [...liveTools.values()].map(
        ({ def }) =>
          `- ${def.name} (${def.effect})${def.description ? ` — ${def.description}` : ""}${def.inputSchema ? ` | args: ${def.inputSchema}` : ""}`,
      );

  const fleetModels = resolveFleetModels(input.orgModel, input.crew.modelTier ?? "balanced");

  const sandboxToolLines =
    !isReplay && input.sandboxManager
      ? [
          "- sandbox.status (read) — Inspect sandbox isolation, installed runtimes (node, python3, git, playwright, xvfb), cloned repos, and screenshots | args: {}",
          "- sandbox.repoSync (read) — Shallow-clone or update a GitHub repo into repos/<repo> using host-side auth (zero tokens enter the sandbox) | args: { owner: string, repo: string, branch?: string, dir?: string }",
          '- sandbox.fs (read/write workspace) — Full sandbox filesystem: list, read (with startLine/endLine), write, patch (exact find/replace), search, or delete files inside /workspace | args: { op: "list"|"read"|"write"|"patch"|"search"|"delete", path?: string, startLine?: number, endLine?: number, content?: string, find?: string, replace?: string, replaceAll?: boolean, query?: string }',
          "- sandbox.exec (read) — Run any terminal command inside /workspace (npm test, npx vitest run, pytest, builds, linters, git diff) with scrubbed env | args: { command: string, cwd?: string, timeoutSec?: number }",
          '- sandbox.browser (read) — Headless Chromium + virtual desktop verification: optionally boot an app server (startCommand + port), load a URL, run click/fill/wait/eval steps, collect console/page/HTTP errors, and capture a PNG screenshot | args: { url: string, startCommand?: string, cwd?: string, port?: number, waitMs?: number, screenshotName?: string, steps?: [{ action: "click"|"fill"|"wait"|"eval", selector?: string, value?: string, script?: string, ms?: number }] }',
          "- sandbox.runCode (read) — Execute a crew-authored deterministic .py/.mjs/.js/.sh module inside the sandbox with optional JSON input | args: { path: string, args?: string[], input?: object, timeoutSec?: number }",
        ]
      : [];

  const builtInToolLines = [
    ...sandboxToolLines,
    '- fleet.delegate (read) — Dynamically spawn 1-4 parallel specialist sub-agents (e.g. Architect, Frontend Engineer, Backend Engineer, QA Reviewer) to analyze, design, draft code, or review sub-tasks simultaneously | args: { specialists: [{ role: string, tier?: "lead"|"specialist"|"fast", task: string }] }',
    "- wiki.list (read) — List all readable Org LLM Wiki playbooks and memory files | args: {}",
    "- wiki.search (read) — Search Org LLM Wiki playbooks and knowledge | args: { query: string }",
    "- wiki.read (read) — Read a Markdown page from Org LLM Wiki | args: { path: string }",
    '- wiki.write (write) — Create or update a persistent Markdown LLM Wiki page for procedures, repo maps, architecture notes, or lessons learned | args: { path: string, title: string, body: string, scope?: "org"|"team", reason?: string }',
    "- crew.updatePlan (write workspace) — Update persistent PLAN.md with current status and next milestones | args: { plan: string }",
    '- crew.updateMemory (write workspace) — Save or append to persistent MEMORY.md in your workspace directory (findings, file maps, verified commands, test outputs, hypotheses) so you never repeat investigation across runs | args: { content: string, mode?: "replace" | "append" }',
    "- workspace.listFiles (read) — List files in your persistent crew workspace | args: {}",
    "- workspace.readFile (read) — Read a file from your crew workspace | args: { path: string }",
    "- workspace.writeFile (write workspace) — Write reusable deterministic modules, software, or skills under software/, scripts/, or skills/ | args: { path: string, content: string, summary?: string }",
  ];

  const workspaceFiles = isReplay ? [] : listWorkspaceFiles(crewDir);
  const currentPlan = isReplay ? "" : readCrewPlan(crewDir);
  const currentMemory = isReplay ? "" : readCrewMemory(crewDir);
  const wikiCaller = { teamIds: [...input.crew.access.sharedTeams] };
  const wikiIndex = input.wiki
    .listPages(wikiCaller)
    .slice(0, 12)
    .map((p) => `- ${p.path}: ${p.title}`);
  const harnessContext = (input.harnessFiles ?? [])
    .slice(0, 6)
    .map((f) => `### ${f.path}\n${f.content.slice(0, 1_200)}`)
    .join("\n\n");

  const systemPrompt = [
    "You are an autonomous Horizon crew lead orchestrating a dynamic fleet of specialists + structured deterministic software inside the Horizon Control Plane.",
    "IMPORTANT TOOL PROTOCOL: Tools listed below are executed by the Horizon host proxy (NOT native CLI function tools). Invoke ONE listed tool per message by replying with strictly ONE JSON object in the tool_call format below (never emit two JSON objects in one message); Horizon executes it and returns the real JSON result in the next message.",
    `Model routing for this crew (${input.crew.modelTier ?? "balanced"} tier): lead=${fleetModels.lead}, specialist=${fleetModels.specialist}, fast=${fleetModels.fast}. Use fleet.delegate whenever a complex or end-to-end task benefits from parallel specialist sub-agents working concurrently.`,
    "You are persistent and continuous across runs — bounded by your daily spend budget, NOT short turn limits. Your workspace directory (/workspace) persists across every cycle with three memory layers: (1) PLAN.md (living roadmap & next milestone via crew.updatePlan), (2) MEMORY.md & notes/ (your working scratchpad for discoveries, repo maps, commands, test results, and open hypotheses via crew.updateMemory or sandbox.fs — update incrementally as you investigate so you NEVER repeat work), and (3) Org LLM Wiki (wiki.write / wiki.read / wiki.list for durable Markdown playbooks, architecture notes, and lessons learned). Use your persistent sandbox workstation (sandbox.repoSync, sandbox.fs, sandbox.exec, sandbox.browser, sandbox.runCode) to inspect full repos, run real tests, verify live UI flows, and build reusable deterministic software under software/ whenever work repeats.",
    "",
    "Available tools:",
    ...builtInToolLines,
    ...externalToolLines,
    "",
    `Reply with strictly ONE valid JSON object (up to ${maxSteps} tool steps before automatic checkpoint & seamless resume):`,
    '1) {"type":"tool_call","tool":"<name>","args":{...},"reason":"short reason"}',
    '2) {"type":"final","status":"progressed"|"needs_human_input","action":"short title","summary":"1 sentence describing what happened in this specific run","overallProgress":"1-2 crisp plain-English sentences summarizing OVERALL progress toward the goal so far (what has been achieved overall and where things stand — no internal milestone IDs like M1/M2 or raw tool debug details)","nextMilestone":"1 short plain-English phrase (< 90 chars) for the next meaningful outcome","planUpdate":"optional concise updated PLAN.md markdown so the next run picks up seamlessly","memoryUpdate":"optional concise updated MEMORY.md scratchpad notes (discoveries, file paths, commands, test findings) to persist in your workspace","nextCheckSeconds":60,"inboxQuestion":"only when genuinely blocked on a human product/business/policy decision that cannot be solved in your sandbox","kpiReadings":[{"label":"exact KPI label","value":0,"display":"optional short formatted value","evidence":"1 sentence citing what you observed via tools"}]}',
    "Only include a kpiReadings entry when you directly observed or measured that KPI using your tools in this run; never guess or invent counts.",
    ...(harnessContext ? ["", "Active harness files:", harnessContext] : []),
  ].join("\n");

  let seq = 0;
  const nextSeq = (): number => {
    seq += 1;
    return seq;
  };

  const events: TraceEvent[] = [
    {
      seq: nextSeq(),
      atMs: startedAt,
      kind: "inbound_trigger",
      triggerKind: input.trigger?.triggerKind ?? "schedule",
      actor: input.trigger?.actor ?? "goal-reconciler",
      topic: input.trigger?.topic ?? "crew.goal.tick",
      payload: {
        goal: goalHeadline,
        mode,
        ...(input.trigger?.payload ?? {}),
        ...(input.trigger?.feedbackText ? { feedbackText: input.trigger.feedbackText } : {}),
      },
      scope: "service",
      provenance: "recorded",
    },
  ];

  const messages: { role: string; content: string }[] = [
    { role: "system", content: systemPrompt },
    {
      role: "user",
      content: [
        `Crew: ${input.crew.name} (${input.crew.harnessVersion})`,
        `Goal: ${goalHeadline}`,
        ...(input.crew.responsibilities.flatMap((r) => r.metrics).length > 0
          ? [
              `Tracked KPIs: ${input.crew.responsibilities
                .flatMap((r) => r.metrics)
                .map((m) => `${m.label} (target ${m.target})`)
                .join(" | ")}`,
            ]
          : []),
        `Autonomy mode: ${mode}`,
        `Guardrails: ${(input.crew.guardrails ?? []).join(" | ") || "Standard policy"}`,
        `Active nudges: ${(input.crew.nudges ?? []).join(" | ") || "None"}`,
        ...(input.learnedRules && input.learnedRules.length > 0
          ? [`Learned rules & human Inbox answers (MUST follow): ${input.learnedRules.join(" | ")}`]
          : []),
        `Workspace files: ${workspaceFiles.join(", ") || "None yet"}`,
        ...(wikiIndex.length > 0
          ? [
              `Org LLM Wiki pages (read via wiki.read / update via wiki.write):\n${wikiIndex.join("\n")}`,
            ]
          : ["Org LLM Wiki pages: None yet — create playbooks & learnings with wiki.write"]),
        ...(currentPlan ? [`Current PLAN.md:\n${currentPlan}`] : []),
        ...(currentMemory
          ? [`Current MEMORY.md (persistent workspace scratchpad):\n${currentMemory}`]
          : []),
        ...(input.trigger?.feedbackText
          ? [
              `External feedback (${input.trigger.topic} from ${input.trigger.actor}): ${input.trigger.feedbackText}`,
            ]
          : []),
        "Decide your next tool_call or finish with a final JSON response.",
      ].join("\n"),
    },
  ];

  const apiKey =
    input.orgModel.mode === "api_key"
      ? input.secretVault.getNamed(`llm:${input.orgModel.provider}`)
      : undefined;
  const authoredArtifacts: HarnessArtifact[] = [];
  const createdInboxItems: InboxItem[] = [];
  const spawnedSpecialists: {
    readonly role: string;
    readonly model: string;
    readonly costUsd: number;
  }[] = [];
  let totalCostUsd = 0;
  let finalStep: Extract<RunnerStep, { type: "final" }> | null = null;
  let hitDailyBudgetMidRun = false;
  let memorySavedThisRun = false;
  const toolAuditLog: string[] = [];
  const dailyCap = input.crew.dailyBudgetUsd ?? 25;
  const spentBeforeRun = input.crew.spentTodayUsd ?? 0;

  for (let stepIdx = 0; stepIdx < maxSteps; stepIdx += 1) {
    if (!isReplay && dailyCap > 0 && spentBeforeRun + totalCostUsd >= dailyCap) {
      hitDailyBudgetMidRun = true;
      break;
    }
    const llmStartedAt = input.nowMs();
    const modelName = fleetModels.lead;
    const modelMessages = buildModelMessages(messages);
    const lastPrompt = modelMessages.at(-1)?.content ?? "";
    const llmRes = await invokeOrgModel(
      input.orgModel,
      { model: modelName, estimatedMaxCostUsd: 0.08, messages: modelMessages },
      {
        fetchImpl: input.fetchImpl,
        allowLiveCli: input.allowLiveCli,
        ...(apiKey ? { apiKey } : {}),
        modelOverride: modelName,
      },
    );
    const llmFinishedAt = input.nowMs();
    totalCostUsd += llmRes.actualCostUsd;
    events.push({
      seq: nextSeq(),
      atMs: llmStartedAt,
      kind: "llm_turn",
      model: modelName,
      durationMs: Math.max(0, llmFinishedAt - llmStartedAt),
      inputTokens: llmRes.inputTokens,
      outputTokens: llmRes.outputTokens,
      costUsd: llmRes.actualCostUsd,
      promptPreview: lastPrompt.slice(0, 1_200),
      responsePreview: llmRes.content.slice(0, 1_800),
    });
    const step = parseRunnerStep(llmRes.content);
    if (step.type === "final") {
      finalStep = step;
      break;
    }

    messages.push({ role: "assistant", content: llmRes.content });
    const stepAtMs = input.nowMs();
    let observation: unknown;
    let effect: "read" | "write" = "read";

    if (step.tool === "sandbox.status" && !isReplay && input.sandboxManager) {
      observation = boundJsonValue(await input.sandboxManager.status(input.crew), 4_000);
    } else if (step.tool === "sandbox.repoSync" && !isReplay && input.sandboxManager) {
      const owner = typeof step.args.owner === "string" ? step.args.owner : "";
      const repo = typeof step.args.repo === "string" ? step.args.repo : "";
      const branch = typeof step.args.branch === "string" ? step.args.branch : undefined;
      const dir = typeof step.args.dir === "string" ? step.args.dir : undefined;
      observation = boundJsonValue(
        await input.sandboxManager.repoSync(input.crew, {
          owner,
          repo,
          ...(branch ? { branch } : {}),
          ...(dir ? { dir } : {}),
        }),
        4_000,
      );
    } else if (step.tool === "sandbox.fs" && !isReplay && input.sandboxManager) {
      const op = step.args.op;
      const reqPath = typeof step.args.path === "string" ? step.args.path : undefined;
      if (op === "write" || op === "patch" || op === "delete") {
        effect = "write";
      }
      try {
        let fsReq: SandboxFsRequest;
        if (op === "list") {
          fsReq = {
            op: "list",
            ...(reqPath ? { path: reqPath } : {}),
            ...(typeof step.args.maxDepth === "number" ? { maxDepth: step.args.maxDepth } : {}),
          };
        } else if (op === "read") {
          fsReq = {
            op: "read",
            path: reqPath ?? "",
            ...(typeof step.args.startLine === "number" ? { startLine: step.args.startLine } : {}),
            ...(typeof step.args.endLine === "number" ? { endLine: step.args.endLine } : {}),
          };
        } else if (op === "write") {
          fsReq = {
            op: "write",
            path: reqPath ?? "",
            content: typeof step.args.content === "string" ? step.args.content : "",
          };
        } else if (op === "patch") {
          fsReq = {
            op: "patch",
            path: reqPath ?? "",
            find: typeof step.args.find === "string" ? step.args.find : "",
            replace: typeof step.args.replace === "string" ? step.args.replace : "",
            ...(typeof step.args.replaceAll === "boolean"
              ? { replaceAll: step.args.replaceAll }
              : {}),
          };
        } else if (op === "search") {
          fsReq = {
            op: "search",
            query: typeof step.args.query === "string" ? step.args.query : "",
            ...(reqPath ? { path: reqPath } : {}),
            ...(typeof step.args.caseSensitive === "boolean"
              ? { caseSensitive: step.args.caseSensitive }
              : {}),
          };
        } else if (op === "delete") {
          fsReq = { op: "delete", path: reqPath ?? "" };
        } else {
          observation = {
            error: "Unsupported sandbox.fs op (use list, read, write, patch, search, or delete)",
          };
          fsReq = { op: "list" };
        }
        if (observation === undefined) {
          observation = boundJsonValue(await input.sandboxManager.fs(input.crew, fsReq), 10_000);
          if (
            (op === "write" || op === "patch") &&
            reqPath &&
            /(?:^|\/)(?:MEMORY\.md|notes\/)/i.test(reqPath)
          ) {
            memorySavedThisRun = true;
          }
        }
      } catch (err) {
        observation = { error: err instanceof Error ? err.message : String(err) };
      }
    } else if (step.tool === "sandbox.exec" && !isReplay && input.sandboxManager) {
      const command = typeof step.args.command === "string" ? step.args.command.trim() : "";
      const cwd = typeof step.args.cwd === "string" ? step.args.cwd : undefined;
      const timeoutSec =
        typeof step.args.timeoutSec === "number" ? step.args.timeoutSec : undefined;
      if (!command) {
        observation = { error: "sandbox.exec requires a non-empty command" };
      } else {
        try {
          observation = boundJsonValue(
            await input.sandboxManager.exec(input.crew, {
              command,
              ...(cwd ? { cwd } : {}),
              ...(timeoutSec !== undefined ? { timeoutSec } : {}),
            }),
            9_000,
          );
        } catch (err) {
          observation = { error: err instanceof Error ? err.message : String(err) };
        }
      }
    } else if (step.tool === "sandbox.browser" && !isReplay && input.sandboxManager) {
      const url = typeof step.args.url === "string" ? step.args.url.trim() : "";
      if (!url) {
        observation = { error: "sandbox.browser requires a url" };
      } else {
        const rawSteps = Array.isArray(step.args.steps)
          ? (step.args.steps as SandboxBrowserRequest["steps"])
          : undefined;
        const browserReq: SandboxBrowserRequest = {
          url,
          ...(typeof step.args.startCommand === "string"
            ? { startCommand: step.args.startCommand }
            : {}),
          ...(typeof step.args.cwd === "string" ? { cwd: step.args.cwd } : {}),
          ...(typeof step.args.port === "number" ? { port: step.args.port } : {}),
          ...(typeof step.args.waitMs === "number" ? { waitMs: step.args.waitMs } : {}),
          ...(typeof step.args.screenshotName === "string"
            ? { screenshotName: step.args.screenshotName }
            : {}),
          ...(rawSteps ? { steps: rawSteps } : {}),
        };
        try {
          observation = boundJsonValue(
            await input.sandboxManager.browser(input.crew, browserReq),
            8_000,
          );
        } catch (err) {
          observation = { error: err instanceof Error ? err.message : String(err) };
        }
      }
    } else if (step.tool === "sandbox.runCode" && !isReplay && input.sandboxManager) {
      const codePath = typeof step.args.path === "string" ? step.args.path.trim() : "";
      const codeArgs = Array.isArray(step.args.args)
        ? step.args.args.filter((a): a is string => typeof a === "string")
        : undefined;
      const codeInput =
        step.args.input && typeof step.args.input === "object" && !Array.isArray(step.args.input)
          ? (step.args.input as Record<string, unknown>)
          : undefined;
      const timeoutSec =
        typeof step.args.timeoutSec === "number" ? step.args.timeoutSec : undefined;
      if (!codePath) {
        observation = { error: "sandbox.runCode requires a path" };
      } else {
        try {
          observation = boundJsonValue(
            await input.sandboxManager.runCode(input.crew, {
              path: codePath,
              ...(codeArgs ? { args: codeArgs } : {}),
              ...(codeInput ? { input: codeInput } : {}),
              ...(timeoutSec !== undefined ? { timeoutSec } : {}),
            }),
            8_000,
          );
        } catch (err) {
          observation = { error: err instanceof Error ? err.message : String(err) };
        }
      }
    } else if (step.tool === "fleet.delegate") {
      const rawList = Array.isArray(step.args.specialists) ? step.args.specialists : [];
      const specs = rawList
        .flatMap((entry) => {
          if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
            return [];
          }
          const rec = entry as Record<string, unknown>;
          const role = typeof rec.role === "string" && rec.role.trim() ? rec.role.trim() : "";
          const task = typeof rec.task === "string" && rec.task.trim() ? rec.task.trim() : "";
          const tier: "lead" | "specialist" | "fast" =
            rec.tier === "lead" || rec.tier === "fast" ? rec.tier : "specialist";
          return role && task
            ? [{ role: role.slice(0, 48), tier, task: task.slice(0, 1_800) }]
            : [];
        })
        .slice(0, 4);

      if (specs.length === 0) {
        observation = { error: "specialists_required" };
      } else {
        const results = await Promise.all(
          specs.map(async (spec) => {
            const specModel = fleetModels[spec.tier];
            const specStart = input.nowMs();
            const specPrompt = [
              `Crew: ${input.crew.name}`,
              `Overall goal: ${goalHeadline}`,
              `Guardrails: ${(input.crew.guardrails ?? []).join(" | ") || "Standard policy"}`,
              ...(currentPlan ? [`Current PLAN.md:\n${currentPlan.slice(0, 900)}`] : []),
              `Your specialist role: ${spec.role}`,
              `Assigned task:\n${spec.task}`,
            ].join("\n\n");
            const res = await invokeOrgModel(
              input.orgModel,
              {
                model: specModel,
                estimatedMaxCostUsd: 0.06,
                messages: [
                  {
                    role: "system",
                    content:
                      "You are a specialist sub-agent inside a Horizon crew fleet. Return concrete, high-signal engineering/domain deliverables (exact code, diffs, findings, or action items) in plain text or JSON — no filler.",
                  },
                  { role: "user", content: specPrompt },
                ],
              },
              {
                fetchImpl: input.fetchImpl,
                allowLiveCli: input.allowLiveCli,
                ...(apiKey ? { apiKey } : {}),
                modelOverride: specModel,
              },
            );
            const specEnd = input.nowMs();
            totalCostUsd += res.actualCostUsd;
            spawnedSpecialists.push({
              role: spec.role,
              model: specModel,
              costUsd: res.actualCostUsd,
            });
            events.push({
              seq: nextSeq(),
              atMs: specStart,
              kind: "llm_turn",
              model: `${specModel} · ${spec.role}`,
              durationMs: Math.max(0, specEnd - specStart),
              inputTokens: res.inputTokens,
              outputTokens: res.outputTokens,
              costUsd: res.actualCostUsd,
              promptPreview: spec.task.slice(0, 1_000),
              responsePreview: res.content.slice(0, 1_800),
            });
            return {
              role: spec.role,
              model: specModel,
              output: res.content.slice(0, 1_600),
            };
          }),
        );
        observation = boundJsonValue({ delegatedCount: results.length, results });
      }
    } else if (step.tool === "wiki.list") {
      const pages = input.wiki
        .listPages(wikiCaller)
        .slice(0, 30)
        .map((p) => ({
          path: p.path,
          title: p.title,
          visibility: p.visibility,
          snippet: p.snippet,
        }));
      observation = boundJsonValue({ count: pages.length, pages });
    } else if (step.tool === "wiki.search") {
      const query = typeof step.args.query === "string" ? step.args.query : "";
      const hits = input.wiki
        .search(query, wikiCaller)
        .slice(0, 8)
        .map((h) => ({ path: h.path, title: h.title, snippet: h.snippet }));
      observation = boundJsonValue({ query, hits });
    } else if (step.tool === "wiki.read") {
      const reqPath = typeof step.args.path === "string" ? step.args.path.trim() : "";
      try {
        const page = reqPath ? input.wiki.readPage(reqPath, wikiCaller) : null;
        observation = page
          ? boundJsonValue(
              {
                path: page.path,
                title: page.title,
                visibility: page.visibility,
                updatedAt: page.updatedAt,
                body: page.body,
              },
              30,
              6_000,
            )
          : { error: "not_found_or_forbidden", path: reqPath };
      } catch (err) {
        observation = { error: err instanceof Error ? err.message : String(err) };
      }
    } else if (step.tool === "wiki.write") {
      effect = "write";
      const reqPath = typeof step.args.path === "string" ? step.args.path.trim() : "";
      const title = typeof step.args.title === "string" ? step.args.title.trim() : "";
      const body = typeof step.args.body === "string" ? step.args.body.trim() : "";
      const reason = typeof step.args.reason === "string" ? step.args.reason.trim() : step.reason;
      const scope = step.args.scope === "team" ? "team" : "org";
      const primaryTeam = input.crew.access.sharedTeams[0];
      const visibility =
        scope === "team" && primaryTeam ? (`team:${primaryTeam}` as const) : "org-shared";
      if (!reqPath || !title || !body) {
        observation = { error: "wiki.write requires path, title, and body" };
      } else if (isReplay) {
        observation = { saved: true, path: reqPath, replaySimulated: true };
      } else {
        try {
          const saved = input.wiki.writePage(reqPath, {
            title,
            visibility,
            ownerCrew: input.crew.name,
            body,
            reason,
          });
          observation = { saved: true, path: saved.path, title: saved.title, visibility };
        } catch (err) {
          observation = { error: err instanceof Error ? err.message : String(err) };
        }
      }
    } else if (step.tool === "crew.updatePlan") {
      effect = "write";
      const planText = typeof step.args.plan === "string" ? step.args.plan.trim() : "";
      if (!isReplay && planText) {
        mkdirSync(crewDir, { recursive: true });
        writeFileSync(join(crewDir, "PLAN.md"), planText, "utf8");
      }
      observation = { saved: Boolean(planText), path: "PLAN.md" };
    } else if (step.tool === "crew.updateMemory") {
      effect = "write";
      const content = typeof step.args.content === "string" ? step.args.content.trim() : "";
      const modeArg = step.args.mode === "append" ? "append" : "replace";
      if (!content) {
        observation = { saved: false, error: "crew.updateMemory requires non-empty content" };
      } else {
        const chars = isReplay ? content.length : writeCrewMemory(crewDir, content, modeArg);
        memorySavedThisRun = true;
        observation = { saved: true, path: "MEMORY.md", mode: modeArg, chars };
      }
    } else if (step.tool === "workspace.listFiles") {
      observation = {
        files: isReplay
          ? (input.harnessFiles ?? []).map((f) => f.path)
          : listWorkspaceFiles(crewDir),
      };
    } else if (step.tool === "workspace.readFile") {
      const reqPath = typeof step.args.path === "string" ? step.args.path : "";
      const safeRel = reqPath.replace(/\\/g, "/").replace(/^\/+/, "");
      if (isReplay) {
        const hit = (input.harnessFiles ?? []).find((f) => f.path === safeRel);
        observation = hit
          ? { path: hit.path, content: hit.content.slice(0, 2_000) }
          : { error: "not_found" };
      } else if (safeRel && !safeRel.includes("..")) {
        const full = join(crewDir, safeRel);
        observation = existsSync(full)
          ? { path: safeRel, content: readFileSync(full, "utf8").slice(0, 2_000) }
          : { error: "not_found" };
      } else {
        observation = { error: "invalid_path" };
      }
    } else if (step.tool === "workspace.writeFile" || step.tool === "crew.writeScript") {
      effect = "write";
      const rawPath =
        typeof step.args.path === "string"
          ? step.args.path
          : typeof step.args.filename === "string"
            ? step.args.filename
            : "scripts/tool.py";
      const content =
        typeof step.args.content === "string"
          ? step.args.content
          : typeof step.args.code === "string"
            ? step.args.code
            : "";
      const summary = typeof step.args.summary === "string" ? step.args.summary : step.reason;
      const isSkill = rawPath.startsWith("skills/") || rawPath.endsWith(".md");
      const canonical = canonicalHarnessPath(isSkill ? "skill" : "script", rawPath);
      let ranInSandbox = false;
      let stdout = "";
      if (!isReplay) {
        if (canonical.startsWith("scripts/") && canonical.endsWith(".py")) {
          const res = await persistAndVerifyCrewScript(
            input.dataDir,
            slug,
            canonical,
            content,
            input.allowLiveCli,
          );
          ranInSandbox = res.ranInSandbox;
          stdout = res.stdout;
        } else {
          persistCrewArtifactFile(input.dataDir, slug, canonical, content);
        }
      }
      authoredArtifacts.push({
        id: `${input.crew.id}/art_${canonical.replace(/[^a-z0-9]+/gi, "_")}`,
        crewId: input.crew.id,
        kind: isSkill ? "skill" : "script",
        path: canonical,
        authoredBy: "crew",
        updatedAt: "just now",
        runsLast7d: ranInSandbox ? 1 : 0,
        tokenCostUsd: 0,
        summary,
        content,
        sessionId: input.runId,
      });
      observation = { path: canonical, ranInSandbox, stdout };
    } else if (input.replayTransport) {
      const meta = (input.replayTools ?? []).find((t) => t.name === step.tool);
      effect = meta?.effect ?? "read";
      const res = await input.replayTransport.invoke({
        tool: step.tool,
        effect,
        scope: "service",
        args: step.args,
      });
      observation = boundJsonValue(res.value);
    } else {
      const entry = liveTools.get(step.tool);
      if (!entry) {
        observation = { error: "tool_unavailable", tool: step.tool };
      } else if (entry.def.effect === "read") {
        const invoked = await invokeLiveTool({
          def: entry.def,
          runId: input.runId,
          crew: input.crew,
          crewId: input.crew.id,
          args: step.args,
          secretVault: input.secretVault,
          nowSec: Math.floor(stepAtMs / 1000),
        });
        const maxChars = entry.def.name === "github.getFile" ? 6_000 : 1_800;
        observation = invoked.ok
          ? boundJsonValue(invoked.result, 30, maxChars)
          : { error: invoked.error };
      } else {
        effect = "write";
        const eventSeq = seq + 1;
        if (isDryRun) {
          observation = { status: "dry_run_drafted", tool: entry.def.name, args: step.args };
        } else {
          let pausedBy: string | null = null;
          if (entry.requireInboxApproval) {
            pausedBy = "MCP tool permission requires Inbox approval";
          } else if (input.crew.autonomy === "propose") {
            pausedBy = "Propose mode requires approval before external writes";
          } else if (mode === "guarded") {
            const gate = await evaluateWriteGuardrails({
              crewName: input.crew.name,
              crewGoal: goalHeadline,
              guardrails: input.crew.guardrails ?? [],
              tool: entry.def.name,
              args: step.args,
              reason: step.reason,
              orgModel: input.orgModel,
              ...(input.crew.modelTier ? { modelTier: input.crew.modelTier } : {}),
              ...(apiKey ? { apiKey } : {}),
              fetchImpl: input.fetchImpl,
              allowLiveCli: input.allowLiveCli,
            });
            if (gate.decision === "require_approval") {
              pausedBy = gate.trippedGuardrail ?? gate.reason;
            }
          }

          if (pausedBy) {
            const itemId = `inb_write_${slug}_${stepAtMs}_${stepIdx}`;
            const idempotencyKey = `outbox_${itemId}`;
            input.pendingWrites.set(itemId, {
              itemId,
              idempotencyKey,
              runId: input.runId,
              crewId: input.crew.id,
              tool: entry.def.name,
              args: step.args,
              createdAtMs: stepAtMs,
            });
            input.store.saveOutbox({
              idempotencyKey,
              runId: input.runId,
              stepKey: itemId,
              actionType: entry.def.name,
              idempotent: true,
              status: "pending",
              updatedAt: stepAtMs,
            });
            const lowerRule = pausedBy.toLowerCase();
            const taggedOwner = (input.orgMembers ?? []).find((m) => {
              const full = m.name.trim().toLowerCase();
              const first = full.split(/\s+/)[0] ?? "";
              return (
                (full && lowerRule.includes(`@${full}`)) ||
                (first.length >= 2 && lowerRule.includes(`@${first}`))
              );
            });
            const targetAssignee = taggedOwner ?? input.assignee;
            const target = describeWriteTarget(entry.def.name, step.args);
            const brief = await composeInboxBrief({
              category: "approval",
              crewName: input.crew.name,
              crewGoal: goalHeadline,
              rawTitle: `Approve ${entry.def.name} on ${target}`,
              rawContext: step.reason,
              pausedBy,
              toolCall: { tool: entry.def.name, args: step.args },
              orgModel: input.orgModel,
              ...(apiKey ? { apiKey } : {}),
              fetchImpl: input.fetchImpl,
              allowLiveCli: input.allowLiveCli,
            });
            createdInboxItems.push({
              id: itemId,
              crewId: input.crew.id,
              crewName: input.crew.name,
              category: "approval",
              assignedTo: targetAssignee.name,
              assignedRole: targetAssignee.role,
              title: brief.title,
              summary: brief.summary,
              contextEntity: target,
              proposedAction: brief.proposedAction,
              confidence: 0.85,
              createdAt: "just now",
              status: "open",
              pausedBy,
              sourceSessionId: input.runId,
              sourceEventSeq: eventSeq,
              ...(brief.previewDiff ? { previewDiff: brief.previewDiff } : {}),
            });
            observation = {
              status: "queued_for_inbox",
              inboxItemId: itemId,
              tool: entry.def.name,
              pausedBy,
            };
          } else {
            if (dailyCap > 0 && spentBeforeRun + totalCostUsd >= dailyCap) {
              observation = { error: "daily_budget_exceeded", tool: entry.def.name };
            } else {
              const invoked = await invokeLiveTool({
                def: entry.def,
                runId: input.runId,
                crew: input.crew,
                crewId: input.crew.id,
                args: step.args,
                secretVault: input.secretVault,
                nowSec: Math.floor(stepAtMs / 1000),
              });
              if (invoked.ok) {
                observation = boundJsonValue(invoked.result);
                input.store.saveOutbox({
                  idempotencyKey: `outbox_${input.runId}_${stepIdx}`,
                  runId: input.runId,
                  stepKey: `step_${stepIdx}`,
                  actionType: entry.def.name,
                  idempotent: true,
                  status: "sent",
                  result: observation,
                  updatedAt: stepAtMs,
                });
              } else {
                observation = { error: invoked.error };
              }
            }
          }
        }
      }
    }

    const toolFinishedAt = input.nowMs();
    toolAuditLog.push(`${step.tool}: ${trimClean(step.reason, 90)}`);
    events.push({
      seq: nextSeq(),
      atMs: stepAtMs,
      kind: "tool_call",
      tool: step.tool,
      effect,
      scope: "service",
      args: step.args,
      result: observation,
      durationMs: Math.max(0, toolFinishedAt - stepAtMs),
      provenance: [{ path: "/", kind: "recorded" }],
    });
    const remainingSteps = maxSteps - (stepIdx + 1);
    const budgetTag =
      !isReplay && dailyCap > 0
        ? ` · $${(spentBeforeRun + totalCostUsd).toFixed(2)}/$${dailyCap.toFixed(0)} daily budget`
        : "";
    const stepHint =
      remainingSteps === 0
        ? " [Checkpoint segment reached — wrap up next; work resumes automatically in 5s if daily budget remains.]"
        : remainingSteps <= 2
          ? ` [Step ${stepIdx + 1}/${maxSteps}${budgetTag} — checkpoint approaching; save key notes via crew.updateMemory / crew.updatePlan / wiki.write or return final JSON.]`
          : ` [Step ${stepIdx + 1}/${maxSteps}${budgetTag}]`;
    messages.push({
      role: "user",
      content: `Tool result (${step.tool}): ${JSON.stringify(observation)}${stepHint}\nRespond with strictly ONE tool_call JSON or final JSON.`,
    });
  }

  const hitCheckpointLimit = !finalStep && !hitDailyBudgetMidRun;

  // If the crew reached the segment checkpoint without emitting final JSON (and still has daily budget),
  // run one wrap-up turn so overallProgress, nextMilestone, kpiReadings, PLAN.md, and MEMORY.md persist cleanly.
  if (!finalStep && !isReplay && !hitDailyBudgetMidRun) {
    messages.push({
      role: "user",
      content:
        'Checkpoint segment complete — you will automatically resume in 5 seconds if work remains. Do NOT call another tool. Reply with strictly ONE valid "final" JSON object summarizing what you accomplished in this segment, overallProgress, nextMilestone, any kpiReadings you directly measured, planUpdate (updated PLAN.md), and memoryUpdate (updated MEMORY.md scratchpad so you pick up immediately without re-investigating).',
    });
    const wrapStart = input.nowMs();
    const wrapRes = await invokeOrgModel(
      input.orgModel,
      {
        model: fleetModels.lead,
        messages: buildModelMessages(messages),
        estimatedMaxCostUsd: 0.04,
      },
      {
        ...(apiKey ? { apiKey } : {}),
        fetchImpl: input.fetchImpl,
        allowLiveCli: input.allowLiveCli,
        modelOverride: fleetModels.lead,
      },
    );
    const wrapEnd = input.nowMs();
    totalCostUsd += wrapRes.actualCostUsd;
    events.push({
      seq: nextSeq(),
      atMs: wrapStart,
      kind: "llm_turn",
      model: `${fleetModels.lead} · wrap-up`,
      durationMs: Math.max(0, wrapEnd - wrapStart),
      inputTokens: wrapRes.inputTokens,
      outputTokens: wrapRes.outputTokens,
      costUsd: wrapRes.actualCostUsd,
      promptPreview: "Checkpoint summary, PLAN.md & MEMORY.md persistence",
      responsePreview: wrapRes.content.slice(0, 1_800),
    });
    const parsedWrap = parseRunnerStep(wrapRes.content);
    if (parsedWrap.type === "final") {
      finalStep = parsedWrap;
    }
  }

  if (!isReplay && finalStep?.planUpdate) {
    mkdirSync(crewDir, { recursive: true });
    writeFileSync(join(crewDir, "PLAN.md"), finalStep.planUpdate, "utf8");
  }
  if (!isReplay && finalStep?.memoryUpdate) {
    writeCrewMemory(crewDir, finalStep.memoryUpdate, "replace");
    memorySavedThisRun = true;
  } else if (!isReplay && hitDailyBudgetMidRun && !memorySavedThisRun && toolAuditLog.length > 0) {
    const stamp = new Date(input.nowMs()).toISOString();
    writeCrewMemory(
      crewDir,
      [
        `## Auto-checkpoint (${stamp} — paused at $${dailyCap.toFixed(0)}/day budget cap)`,
        ...toolAuditLog.slice(-10).map((line) => `- ${line}`),
      ].join("\n"),
      "append",
    );
  }

  const finishedAt = input.nowMs();
  const action =
    finalStep?.action ?? (hitDailyBudgetMidRun ? "checkpoint_daily_budget" : "complete_tool_steps");
  const summary =
    finalStep?.summary ??
    (hitDailyBudgetMidRun
      ? `Paused mid-run at $${dailyCap.toFixed(0)}/day spend cap (checkpoint saved to MEMORY.md).`
      : createdInboxItems.length > 0
        ? `Queued ${createdInboxItems.length} external write(s) for Inbox approval.`
        : "Completed continuous crew cycle.");
  const status = finalStep?.status ?? "progressed";
  const nextCheckSeconds = hitDailyBudgetMidRun
    ? 300
    : hitCheckpointLimit && status === "progressed" && createdInboxItems.length === 0
      ? 5
      : (finalStep?.nextCheckSeconds ?? (status === "needs_human_input" ? 300 : 90));
  const llmTurns = events.filter((e) => e.kind === "llm_turn").length;
  const plane: "script" | "agent" = llmTurns === 0 ? "script" : "agent";

  if (!isReplay && status === "needs_human_input") {
    const brief = await composeInboxBrief({
      category: "known_unknown",
      crewName: input.crew.name,
      crewGoal: goalHeadline,
      rawTitle: action,
      rawContext: finalStep?.inboxQuestion || summary,
      orgModel: input.orgModel,
      ...(apiKey ? { apiKey } : {}),
      fetchImpl: input.fetchImpl,
      allowLiveCli: input.allowLiveCli,
    });
    createdInboxItems.push({
      id: `inb_${slug}_${finishedAt}`,
      crewId: input.crew.id,
      crewName: input.crew.name,
      category: "known_unknown",
      assignedTo: input.assignee.name,
      assignedRole: input.assignee.role,
      title: brief.title,
      summary: brief.summary,
      contextEntity: input.crew.goal?.kpiLabel ?? input.crew.name,
      proposedAction: brief.proposedAction,
      confidence: 0.55,
      createdAt: "just now",
      status: "open",
      sourceSessionId: input.runId,
    });
  }

  const nextStep =
    finalStep?.nextMilestone ??
    (isReplay ? undefined : extractNextStepFromPlan(readCrewPlan(crewDir)));

  const hadToolError = events.some(
    (e) =>
      e.kind === "tool_call" &&
      typeof e.result === "object" &&
      e.result !== null &&
      "error" in (e.result as Record<string, unknown>),
  );

  events.push({
    seq: nextSeq(),
    atMs: finishedAt,
    kind: "decision",
    plane,
    summary,
    outcome: isDryRun
      ? "Drafted in dry run"
      : createdInboxItems.length > 0
        ? "Waiting on human in Inbox"
        : hadToolError
          ? "Completed with tool error"
          : "Completed run",
  });

  const hadToolCall = events.some((e) => e.kind === "tool_call");
  const groundedReadings =
    hadToolCall && finalStep?.kpiReadings && Object.keys(finalStep.kpiReadings).length > 0
      ? finalStep.kpiReadings
      : undefined;

  const passed =
    Boolean(finalStep) && !finalStep?.parseFailed && status === "progressed" && !hadToolError;
  return {
    session: {
      sessionId: input.runId,
      crewId: input.crew.id,
      configVersion: input.crew.harnessVersion,
      startedAtMs: startedAt,
      mode: isReplay ? "replay" : "live",
      scope: "service",
      events,
      outcome: {
        passed,
        primaryScore: passed ? 1 : 0.4,
        counterMetric: 0,
        summary,
        ...(groundedReadings ? { kpiReadings: groundedReadings } : {}),
      },
    },
    action,
    summary,
    ...(finalStep?.overallProgress ? { overallProgress: finalStep.overallProgress } : {}),
    status,
    costUsd: totalCostUsd,
    nextCheckSeconds,
    authoredArtifacts,
    createdInboxItems,
    plane,
    ...(nextStep ? { nextStep } : {}),
    ...(spawnedSpecialists.length > 0 ? { spawnedSpecialists } : {}),
  };
}
