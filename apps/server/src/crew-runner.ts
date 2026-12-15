import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  AgentHarnessSpec,
  Crew,
  FleetTriggerKind,
  HarnessArtifact,
  InboxItem,
  SessionRecord,
  ToolTransport,
  TraceEvent,
} from "@horizon/core";
import { crewMode, parseAgentHarnessSpec } from "@horizon/core";
import {
  type CapabilityClaims,
  type ConnectedMcpServer,
  DEFAULT_CONNECTOR_REGISTRY,
  type RpcToolDefinition,
  createMcpProxyTools,
} from "@horizon/proxy";
import type { RuntimeStore } from "@horizon/runtime";
import type { OrgWiki } from "@horizon/wiki";
import { crewSlug } from "./daemon-helpers.js";
import { evaluateWriteGuardrails } from "./guardrail-gate.js";
import { composeInboxBrief } from "./inbox-writer.js";
import {
  type OrgModelConfig,
  boundJsonValue,
  invokeOrgModel,
  resolveFleetModels,
} from "./llm-adapter.js";
import {
  DEFAULT_CHECKPOINT_STEPS,
  type RunnerStep,
  buildModelMessages,
  describeWriteTarget,
  extractNextStepFromPlan,
  listWorkspaceFiles,
  parseRunnerStep,
  readCrewMemory,
  readCrewPlan,
  readEntityMemory,
  trimClean,
  writeCrewMemory,
} from "./runner-helpers.js";
import { executeBuiltInTool } from "./runner-tools.js";
import type { SandboxManager } from "./sandbox-manager.js";
import type { EncryptedHostVault } from "./vault.js";
import type { WikiLibrarian } from "./wiki-librarian.js";

export interface InboundCrewTrigger {
  readonly triggerKind: FleetTriggerKind;
  readonly actor: string;
  readonly topic: string;
  readonly payload: Record<string, unknown>;
  readonly feedbackText?: string;
  readonly entityKey?: string;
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
  readonly wikiLibrarian?: WikiLibrarian;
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
  /** Additional harness agent/skill/script/routine/eval context injected into the run (live & replay). */
  readonly harnessFiles?: readonly { readonly path: string; readonly content: string }[];
  /** Human-approved rules & Inbox answers learned by this crew. */
  readonly learnedRules?: readonly string[];
  /** Currently open Inbox items for this crew so it skips queued writes and continues other work. */
  readonly pendingInboxItems?: readonly {
    readonly category: string;
    readonly title: string;
    readonly contextEntity: string;
  }[];
  /** Optional live step progress callback so the UI displays current step/tool in real time. */
  readonly onProgress?: (label: string) => void;
  /** Optional live trace event stream so Execution Traces updates mid-run instead of waiting for cycle end. */
  readonly onTraceEvent?: (evt: TraceEvent) => void;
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

export function buildLiveConnectorTools(params: {
  readonly secretVault: EncryptedHostVault;
  readonly mcpServers: readonly ConnectedMcpServer[];
  readonly fetchImpl: typeof fetch;
  readonly allowAskInbox?: boolean;
}): Map<string, ResolvedToolEntry> {
  const map = new Map<string, ResolvedToolEntry>();
  for (const plugin of DEFAULT_CONNECTOR_REGISTRY.list()) {
    if (!params.secretVault.getNamed(plugin.id)) {
      continue;
    }
    for (const def of plugin.createTools({ fetchImpl: params.fetchImpl })) {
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
    params.secretVault.getNamed(params.def.connector) ??
    params.secretVault.getById(params.def.connector) ??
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

const MAX_HYDRATED_PR_FILES = 25;
const MAX_HYDRATED_FILE_BYTES = 256_000;

/**
 * When a crew commits verified edits to a local branch in `repos/<repo>` and calls
 * `github.createPullRequest` without inlining `files`, read the committed A/M files
 * host-side from git so the proxy can push the branch via GitHub API without ever
 * putting credentials inside the sandbox.
 */
export function hydratePrFilesFromSandbox(
  dataDir: string,
  crewId: string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const hasInlineFiles =
    (Array.isArray(args.files) && args.files.length > 0) ||
    (typeof args.path === "string" && typeof args.content === "string");
  if (hasInlineFiles) {
    return args;
  }
  const repo = typeof args.repo === "string" ? args.repo.trim() : "";
  const branch = typeof args.branch === "string" ? args.branch.trim() : "";
  const base = typeof args.base === "string" && args.base.trim() ? args.base.trim() : "main";
  const repoName = repo.split("/")[1]?.trim();
  if (!repoName || !branch || branch === "main" || branch === "master") {
    return args;
  }
  const repoDir = join(dataDir, "crews", crewSlug(crewId), "repos", repoName);
  if (!existsSync(join(repoDir, ".git"))) {
    return args;
  }
  const runGit = (gitArgs: readonly string[], maxBuffer = 2_000_000): string | null => {
    try {
      return execFileSync("git", [...gitArgs], {
        cwd: repoDir,
        encoding: "utf8",
        timeout: 10_000,
        maxBuffer,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      return null;
    }
  };
  const diffList =
    runGit(["diff", "--name-only", "--diff-filter=AM", `${base}..${branch}`]) ??
    runGit(["diff", "--name-only", "--diff-filter=AM", `origin/${base}..${branch}`]);
  if (!diffList) {
    return args;
  }
  const paths = diffList
    .split(/\r?\n/)
    .map((p) => p.trim())
    .filter((p) => p && !p.includes(".."))
    .slice(0, MAX_HYDRATED_PR_FILES);
  if (paths.length === 0) {
    return args;
  }
  const files: { readonly path: string; readonly content: string }[] = [];
  for (const filePath of paths) {
    const content = runGit(["show", `${branch}:${filePath}`], MAX_HYDRATED_FILE_BYTES + 1024);
    if (content === null || Buffer.byteLength(content, "utf8") > MAX_HYDRATED_FILE_BYTES) {
      continue;
    }
    if (content.includes("\u0000")) {
      continue;
    }
    files.push({ path: filePath, content });
  }
  return files.length > 0 ? { ...args, files } : args;
}

/**
 * Summarizes recent recorded verification evidence (shell test/build exits and independent
 * verify-worker verdicts) so the Action Firewall evaluates precondition guardrails against
 * actual observed tool results rather than self-reports alone.
 */
export function collectRecentVerificationEvidence(
  events: readonly TraceEvent[],
): readonly string[] {
  const verifyLines: string[] = [];
  const execLines: string[] = [];
  for (const evt of events) {
    if (evt.kind !== "tool_call") {
      continue;
    }
    if (evt.tool === "fleet.delegate" && evt.result && typeof evt.result === "object") {
      const res = evt.result as { results?: unknown };
      if (!Array.isArray(res.results)) {
        continue;
      }
      for (const item of res.results) {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          continue;
        }
        const w = item as Record<string, unknown>;
        if (w.mode === "verify" || w.verdict === "pass" || w.verdict === "fail") {
          const role = typeof w.role === "string" ? w.role : "verifier";
          const verdict = typeof w.verdict === "string" ? w.verdict : "completed";
          const entity = typeof w.entityKey === "string" ? ` [${w.entityKey}]` : "";
          const out =
            typeof w.output === "string" ? w.output.replace(/\s+/g, " ").slice(0, 320) : "";
          verifyLines.push(
            `- independent verify worker (${role}${entity}) -> verdict=${verdict}: ${out}`,
          );
        }
      }
    } else if (
      evt.tool === "sandbox.exec" &&
      !evt.args._workerId &&
      evt.result &&
      typeof evt.result === "object"
    ) {
      const cmd = typeof evt.args.command === "string" ? evt.args.command.slice(0, 120) : "";
      const res = evt.result as { exitCode?: unknown; timedOut?: unknown; stdout?: unknown };
      const exitCode = typeof res.exitCode === "number" ? res.exitCode : "?";
      const snippet =
        typeof res.stdout === "string"
          ? res.stdout.trim().split(/\r?\n/).slice(-2).join(" | ").slice(0, 180)
          : "";
      execLines.push(
        `- sandbox.exec \`${cmd}\` -> exit=${exitCode}${res.timedOut ? " (timedOut)" : ""}${snippet ? ` | ${snippet}` : ""}`,
      );
    }
  }
  return [...verifyLines.slice(-12), ...execLines.slice(-6)];
}

/**
 * Executes a queued guarded write tool ONCE (idempotently backed by `RuntimeStore` outbox)
 * after human Inbox approval.
 */
export async function executeApprovedWrite(params: {
  readonly itemId: string;
  readonly crew: Crew | undefined;
  readonly dataDir?: string;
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
  const resolvedArgs =
    pending.tool === "github.createPullRequest" && params.dataDir
      ? hydratePrFilesFromSandbox(params.dataDir, pending.crewId, pending.args)
      : pending.args;
  const invoked = await invokeLiveTool({
    def: entry.def,
    runId: pending.runId,
    crew: params.crew,
    crewId: pending.crewId,
    args: resolvedArgs,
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

function buildSystemPrompt(params: {
  readonly crew: Crew;
  readonly leadModel: string;
  readonly fleetModels: {
    readonly lead: string;
    readonly specialist: string;
    readonly fast: string;
  };
  readonly leadAgentSpec?: AgentHarnessSpec;
  readonly specialistSpecs: readonly AgentHarnessSpec[];
  readonly hasSandbox: boolean;
  readonly externalToolLines: readonly string[];
  readonly harnessContext: string;
  readonly maxSteps: number;
}): string {
  const sandboxToolLines = params.hasSandbox
    ? [
        "- sandbox.status (read) — Inspect sandbox isolation, installed runtimes, cloned repos, and screenshots | args: {}",
        "- sandbox.repoSync (read) — Shallow-clone or update a GitHub repo into repos/<repo> using host-side auth | args: { owner: string, repo: string, branch?: string, dir?: string }",
        '- sandbox.fs (read/write workspace) — list, read (startLine/endLine), write, patch, search, or delete files inside /workspace | args: { op: "list"|"read"|"write"|"patch"|"search"|"delete", path?: string, startLine?: number, endLine?: number, content?: string, find?: string, replace?: string, replaceAll?: boolean, query?: string }',
        "- sandbox.exec (read) — Run terminal commands inside /workspace (tests, builds, linters, git diff) with scrubbed env | args: { command: string, cwd?: string, timeoutSec?: number }",
        '- sandbox.browser (read) — Headless Chromium verification: optionally boot an app server, load a URL, click/fill/wait/eval, collect errors, capture PNG | args: { url: string, startCommand?: string, cwd?: string, port?: number, waitMs?: number, screenshotName?: string, steps?: [{ action: "click"|"fill"|"wait"|"eval", selector?: string, value?: string, script?: string, ms?: number }] }',
        "- sandbox.runCode (read) — Execute a crew-authored .py/.mjs/.js/.sh module inside /workspace | args: { path: string, args?: string[], input?: object, timeoutSec?: number }",
        '- sandbox.worktree (write workspace) — Create/list/remove isolated git worktrees under worktrees/<name> (optionally symlinking local caches via linkDirs) so parallel workstreams edit, build, and test on separate branches simultaneously | args: { op: "create"|"remove"|"list", repoDir: string, name?: string, branch?: string, base?: string, linkDirs?: string[] }',
      ]
    : [];

  const builtInToolLines = [
    ...sandboxToolLines,
    "- web.search (read) — Search the public internet for docs, API references, and error fixes | args: { query: string, maxResults?: number }",
    "- web.fetch (read) — Fetch clean text from any public http(s) doc or reference URL | args: { url: string, maxChars?: number }",
    '- fleet.delegate (read) — PRIMARY EXECUTION ENGINE: spawn 1-6 parallel tool-using workers in isolated contexts (any ad-hoc role or persistent agents/*.md spec, up to depth 3). Pass `entityKey` (e.g. "branch/fix-auth", "pr/12", "account/acme") so Horizon automatically loads & persists `entities/<key>.md` across cycles. Modes: "manager" (workstream lead that spawns child managers/specialists and can author agents/*.md roles), "read_only" (parallel investigation/compression), "coder" (scoped implementation + tests), "verify" (independent fresh-context diff + test gate returning pass/fail) | args: { specialists: [{ role: string, mode?: "manager"|"read_only"|"coder"|"verify", tier?: "lead"|"specialist"|"fast", entityKey?: string, task: string, maxSteps?: number }] }',
    "- wiki.list (read) — List readable Org LLM Wiki playbooks and memory files | args: {}",
    "- wiki.search (read) — Hybrid BM25 + semantic search across the Company LLM Wiki | args: { query: string }",
    "- wiki.read (read) — Read a Markdown page plus its [[wikilinks]] and backlinks | args: { path: string }",
    '- wiki.write (write) — Create/update a dense Markdown page directly in the Company LLM Wiki (include ## Summary, ## Key Facts, ## Invariants & Gotchas, ## Sources, and [[wikilinks]]) | args: { path: string, title: string, body: string, scope?: "org"|"team", reason?: string }',
    '- wiki.ingest (write) — Archive a raw discovery and have the Wiki Librarian hybrid-match and merge it into the right namespace/pages | args: { title: string, content: string, source?: string, namespaceHint?: "company"|"repos"|"systems"|"customers"|"decisions"|"playbooks" }',
    "- crew.updatePlan (write workspace) — Update persistent PLAN.md | args: { plan: string }",
    '- crew.updateMemory (write workspace) — Save/append persistent MEMORY.md scratchpad | args: { content: string, mode?: "replace" | "append" }',
    "- workspace.listFiles (read) — List files in your persistent crew workspace | args: {}",
    "- workspace.readFile (read) — Read a file from your crew workspace | args: { path: string }",
    "- workspace.writeFile (write workspace) — Write reusable code/specs under software/, scripts/, agents/, routines/, evals/, or skills/ | args: { path: string, content: string, summary?: string }",
  ];

  return [
    "You are an autonomous Horizon crew lead orchestrating a dynamic fleet of specialists + structured deterministic software inside the Horizon Control Plane.",
    ...(params.leadAgentSpec?.prompt
      ? [
          "",
          "Evolved Lead Agent Operating Instructions (agents/lead.md):",
          params.leadAgentSpec.prompt.slice(0, 2_400),
        ]
      : []),
    "IMPORTANT TOOL PROTOCOL: Tools listed below are executed by the Horizon host proxy (NOT native CLI function tools). Output strictly ONE raw JSON object per message — NEVER emit XML <invoke> tags or tool-call markup. Horizon executes the JSON tool_call and returns the JSON result on the next turn.",
    `Model routing (${params.crew.modelTier ?? "balanced"} tier): lead=${params.leadModel}, specialist=${params.fleetModels.specialist}, fast=${params.fleetModels.fast}.`,
    "DELEGATE-FIRST ORCHESTRATION (Director -> Managers -> Specialists -> Independent Verifier, up to depth 3):",
    "- YOU ARE THE ORCHESTRATOR, NOT A SOLO GRIND WORKER: spend 1-2 turns orienting (PLAN.md, MEMORY.md, git status, or incoming trigger), then delegate execution via `fleet.delegate` instead of running long chains of raw `sandbox.exec` / `sandbox.fs` loops in your own context.",
    "- SPAWN `manager` workers for compound workstreams (they decompose further, spawn depth-2/3 `read_only`, `coder`, and `verify` specialists, and can persist recurring role blueprints under `agents/<role>.md`).",
    "- SPAWN 2-6 parallel `read_only` / `coder` / `verify` workers whenever multiple subsystems, branches, PRs, issues, or accounts can progress concurrently.",
    "- MULTI-WORKSTREAM PARALLELISM & RECONCILIATION: When a goal or steering spans multiple independent pillars/workstreams, launch parallel `manager` workstreams simultaneously from Turn 1 instead of finishing one pillar before starting the next. Give parallel repo workstreams isolated branches via `sandbox.worktree` so they edit, build, and test concurrently without colliding. When workstreams return, reconcile overlapping findings into PLAN.md/MEMORY.md/Wiki; if two code branches overlap or `main` advances after a PR merges, rebase the worktree onto latest `main`, re-verify, and push idempotently to the same branch.",
    "- ALWAYS attach `entityKey` (e.g. `branch/<name>`, `pr/<num>`, `issue/<num>`, `account/<id>`) when delegating work on a specific entity so workers inherit persistent `entities/<key>.md` state across runs without context rot.",
    "- AUTHOR persistent specialist specs (`workspace.writeFile` under `agents/<role>.md`) whenever a recurring role emerges so future runs inherit it automatically.",
    "- ALWAYS spawn a fresh-context `verify` worker before any PR or external write; proceed only on verdict `pass`.",
    "- END-TO-END OWNERSHIP OF IN-FLIGHT DELIVERABLES: Never fire-and-forget external deliverables (PRs, tickets, incidents, customer threads). Delegate a workstream `manager` or specialist tagged with that deliverable's `entityKey` to monitor status/checks/feedback via read-only connectors, spawn sub-specialists/verifiers if anything fails or changes, and return verified updates for you to push idempotently until resolved.",
    "- STAY single-threaded ONLY for trivial 1-2 step checks, plan/memory/wiki synthesis, and final external connector writes.",
    ...(params.specialistSpecs.length > 0
      ? [
          "Active evolved specialist agents in your fleet (invoke via fleet.delegate with their exact role name):",
          ...params.specialistSpecs.map((s) => `- ${s.name} [${s.tier}]: ${s.role} (${s.path})`),
        ]
      : []),
    "You run continuously across segments bounded by daily spend budget, NOT short turn limits. Your persistent workspace (/workspace) has three memory layers: (1) PLAN.md (living roadmap), (2) MEMORY.md & notes/ (working scratchpad for findings, file maps, commands, test results — update incrementally so you NEVER repeat investigation), and (3) Org LLM Wiki (wiki.write/read/list for durable playbooks). Use sandbox.* AND web.search/web.fetch to inspect repos, look up docs/errors online, run tests, verify UI flows, and build reusable software under software/.",
    'AUTONOMY: Solve technical, library, and architecture questions yourself using web.search, web.fetch, sandbox.browser, and sandbox.exec. Reserve status="needs_human_input" strictly as a last resort when a human product/business decision or missing external credential blocks ALL remaining work. If one external write queues for Inbox approval, skip it and keep shipping other unblocked work.',
    "GIT & PR WORKFLOW: The sandbox intentionally has zero git/API credentials — NEVER run `git push` inside `sandbox.exec` (it will fail or hang). Commit verified changes to a local feature branch in `repos/<repo>`, then call `github.createPullRequest` (passing `files: [{ path, content }]` or referencing your committed branch) so the host proxy creates the remote branch and opens the PR.",
    "",
    "Available tools:",
    ...builtInToolLines,
    ...params.externalToolLines,
    "",
    `Reply with strictly ONE valid JSON object (up to ${params.maxSteps} tool steps before automatic checkpoint & 5s resume):`,
    '1) {"type":"tool_call","tool":"<name>","args":{...},"reason":"short reason"}',
    '2) {"type":"final","status":"progressed"|"needs_human_input","action":"short title","summary":"1 sentence describing what happened in this run","overallProgress":"1-2 crisp plain-English sentences summarizing OVERALL progress toward the goal so far","nextMilestone":"1 short plain-English phrase (< 90 chars) for the next meaningful outcome","planUpdate":"optional updated PLAN.md","memoryUpdate":"optional updated MEMORY.md scratchpad","nextCheckSeconds":60,"inboxQuestion":"ONLY as a last resort when ALL remaining work is blocked on a human product/business decision","kpiReadings":[{"label":"exact KPI label","value":0,"display":"optional short formatted value","evidence":"1 sentence citing what you observed via tools"}]}',
    "Only include a kpiReadings entry when you directly observed or measured that KPI using your tools in this run; never guess or invent counts.",
    ...(params.harnessContext ? ["", "Active harness files:", params.harnessContext] : []),
  ].join("\n");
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
        allowAskInbox: true,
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
  const allAgentSpecs = (input.harnessFiles ?? [])
    .filter((f) => f.path.startsWith("agents/") && f.path.endsWith(".md"))
    .map((f) => parseAgentHarnessSpec(f.path, f.content));
  const leadAgentSpec = allAgentSpecs.find((a) => a.isLead && a.status === "active");
  const specialistSpecs = allAgentSpecs.filter((a) => !a.isLead && a.status === "active");
  const leadModel = leadAgentSpec ? fleetModels[leadAgentSpec.tier] : fleetModels.lead;

  const workspaceFiles = isReplay ? [] : listWorkspaceFiles(crewDir);
  const currentPlan = isReplay ? "" : readCrewPlan(crewDir);
  const currentMemory = isReplay ? "" : readCrewMemory(crewDir);
  const wikiCaller = { teamIds: [...input.crew.access.sharedTeams] };
  const wikiIndex = input.wiki
    .listPages(wikiCaller)
    .slice(0, 16)
    .map((p) => `- ${p.path}: ${p.title}${p.summary ? ` — ${p.summary}` : ""}`);
  const relevantWikiExcerpts = isReplay
    ? []
    : input.wiki
        .search(
          `${goalHeadline} ${currentPlan.slice(0, 260)} ${input.trigger?.feedbackText ?? ""}`,
          wikiCaller,
          4,
        )
        .map((hit) => {
          const page = input.wiki.readPage(hit.path, wikiCaller);
          if (!page) {
            return null;
          }
          const bl =
            page.backlinks.length > 0
              ? ` | backlinks: ${page.backlinks.slice(0, 4).join(", ")}`
              : "";
          return `### [[${page.path}]] ${page.title}${bl}\n${page.body.slice(0, 650)}`;
        })
        .filter((x): x is string => Boolean(x));
  const harnessContext = (input.harnessFiles ?? [])
    .filter((f) => !f.path.startsWith("agents/"))
    .slice(0, 8)
    .map((f) => `### ${f.path}\n${f.content.slice(0, 1_200)}`)
    .join("\n\n");

  const systemPrompt = buildSystemPrompt({
    crew: input.crew,
    leadModel,
    fleetModels,
    ...(leadAgentSpec ? { leadAgentSpec } : {}),
    specialistSpecs,
    hasSandbox: !isReplay && Boolean(input.sandboxManager),
    externalToolLines,
    harnessContext,
    maxSteps,
  });

  let seq = 0;
  const nextSeq = (): number => {
    seq += 1;
    return seq;
  };

  const events: TraceEvent[] = [];
  const pushEvent = (evt: TraceEvent): void => {
    events.push(evt);
    input.onTraceEvent?.(evt);
  };
  pushEvent({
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
  });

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
        ...(input.pendingInboxItems && input.pendingInboxItems.length > 0
          ? [
              `Open Inbox items already queued for human review (do NOT re-attempt these exact actions; continue all other unblocked work):\n${input.pendingInboxItems
                .slice(0, 8)
                .map((i) => `- [${i.category}] ${i.title} (${i.contextEntity})`)
                .join("\n")}`,
            ]
          : []),
        `Workspace files: ${workspaceFiles.join(", ") || "None yet"}`,
        ...(wikiIndex.length > 0
          ? [
              `Company LLM Wiki catalog (hybrid-search via wiki.search / file discoveries via wiki.ingest):\n${wikiIndex.join("\n")}`,
            ]
          : ["Company LLM Wiki: None yet — file dense findings with wiki.ingest or wiki.write"]),
        ...(relevantWikiExcerpts.length > 0
          ? [
              "Relevant Company LLM Wiki excerpts (auto-retrieved for your goal):",
              ...relevantWikiExcerpts,
            ]
          : []),
        ...(currentPlan ? [`Current PLAN.md:\n${currentPlan}`] : []),
        ...(currentMemory
          ? [`Current MEMORY.md (persistent workspace scratchpad):\n${currentMemory}`]
          : []),
        ...(input.trigger?.entityKey && !isReplay
          ? [
              `Active trigger entityKey: ${input.trigger.entityKey} (pass this entityKey when delegating work on this entity).`,
              ...(readEntityMemory(crewDir, input.trigger.entityKey)
                ? [
                    `Persistent entity state (${input.trigger.entityKey}):\n${readEntityMemory(crewDir, input.trigger.entityKey)}`,
                  ]
                : []),
            ]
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
  let consecutiveParseFailures = 0;
  let sequentialDirectReads = 0;
  let hitDailyBudgetMidRun = false;
  let memorySavedThisRun = false;
  const toolAuditLog: string[] = [];
  const dailyCap = input.crew.dailyBudgetUsd ?? 25;
  const readOnlyEntries = new Map(
    [...liveTools.entries()].filter(([, entry]) => entry.def.effect === "read"),
  );
  const readOnlyConnectors =
    !isReplay && readOnlyEntries.size > 0
      ? {
          toolLines: [...readOnlyEntries.values()].map(
            ({ def }) =>
              `- ${def.name} (read)${def.description ? ` — ${def.description}` : ""}${def.inputSchema ? ` | args: ${def.inputSchema}` : ""}`,
          ),
          has: (toolName: string) => readOnlyEntries.has(toolName),
          invoke: async (toolName: string, toolArgs: Record<string, unknown>): Promise<unknown> => {
            const entry = readOnlyEntries.get(toolName);
            if (!entry) {
              return { error: "tool_unavailable", tool: toolName };
            }
            const invoked = await invokeLiveTool({
              def: entry.def,
              runId: input.runId,
              crew: input.crew,
              crewId: input.crew.id,
              args: toolArgs,
              secretVault: input.secretVault,
              nowSec: Math.floor(input.nowMs() / 1000),
            });
            return invoked.ok
              ? boundJsonValue(invoked.result, 30, 3_500)
              : { error: invoked.error };
          },
        }
      : undefined;
  const spentBeforeRun = input.crew.spentTodayUsd ?? 0;

  for (let stepIdx = 0; stepIdx < maxSteps; stepIdx += 1) {
    if (!isReplay && dailyCap > 0 && spentBeforeRun + totalCostUsd >= dailyCap) {
      hitDailyBudgetMidRun = true;
      break;
    }
    const llmStartedAt = input.nowMs();
    input.onProgress?.(`Step ${stepIdx + 1}/${maxSteps} · Thinking (${leadModel})`);
    const modelMessages = buildModelMessages(messages);
    const lastPrompt = modelMessages.at(-1)?.content ?? "";
    const llmRes = await invokeOrgModel(
      input.orgModel,
      { model: leadModel, estimatedMaxCostUsd: 0.08, messages: modelMessages },
      {
        fetchImpl: input.fetchImpl,
        allowLiveCli: input.allowLiveCli,
        ...(apiKey ? { apiKey } : {}),
        modelOverride: leadModel,
      },
    );
    const llmFinishedAt = input.nowMs();
    totalCostUsd += llmRes.actualCostUsd;
    pushEvent({
      seq: nextSeq(),
      atMs: llmStartedAt,
      kind: "llm_turn",
      model: leadModel,
      durationMs: Math.max(0, llmFinishedAt - llmStartedAt),
      inputTokens: llmRes.inputTokens,
      outputTokens: llmRes.outputTokens,
      costUsd: llmRes.actualCostUsd,
      promptPreview: lastPrompt.slice(0, 1_200),
      responsePreview: llmRes.content.slice(0, 1_800),
    });

    const step = parseRunnerStep(llmRes.content);
    if (step.type === "final") {
      if (step.parseFailed && consecutiveParseFailures < 2 && stepIdx + 1 < maxSteps) {
        consecutiveParseFailures += 1;
        messages.push({ role: "assistant", content: llmRes.content.slice(0, 600) });
        messages.push({
          role: "user",
          content:
            'FORMAT ERROR: Do NOT emit XML <invoke> tags or prose. Reply with strictly ONE raw JSON object: {"type":"tool_call","tool":"<name>","args":{...},"reason":"short why"} OR {"type":"final","status":"progressed","action":"...","summary":"...","nextCheckSeconds":60}.',
        });
        continue;
      }
      finalStep = step;
      break;
    }
    consecutiveParseFailures = 0;

    messages.push({ role: "assistant", content: llmRes.content });
    input.onProgress?.(
      `Step ${stepIdx + 1}/${maxSteps} · ${step.tool} — ${trimClean(step.reason, 64)}`,
    );
    const stepAtMs = input.nowMs();
    let observation: unknown;
    let effect: "read" | "write" = "read";

    const builtIn = await executeBuiltInTool(
      {
        runId: input.runId,
        crew: input.crew,
        slug,
        crewDir,
        dataDir: input.dataDir,
        goalHeadline,
        isReplay,
        currentPlan,
        currentMemory,
        harnessFiles: input.harnessFiles ?? [],
        specialistSpecs,
        fleetModels,
        wiki: input.wiki,
        wikiCaller,
        ...(input.wikiLibrarian ? { wikiLibrarian: input.wikiLibrarian } : {}),
        ...(input.sandboxManager ? { sandboxManager: input.sandboxManager } : {}),
        ...(input.replayTransport ? { replayTransport: input.replayTransport } : {}),
        ...(readOnlyConnectors ? { readOnlyConnectors } : {}),
        orgModel: input.orgModel,
        ...(apiKey ? { apiKey } : {}),
        fetchImpl: input.fetchImpl,
        allowLiveCli: input.allowLiveCli,
        nowMs: input.nowMs,
        nextSeq,
        delegationDepth: 0,
        isBudgetExhausted: () =>
          !isReplay && dailyCap > 0 && spentBeforeRun + totalCostUsd >= dailyCap,
        ...(input.onProgress ? { onProgress: input.onProgress } : {}),
        addCostUsd: (usd) => {
          totalCostUsd += usd;
        },
        recordEvent: pushEvent,
        recordArtifact: (art) => authoredArtifacts.push(art),
        recordSpecialist: (entry) => spawnedSpecialists.push(entry),
      },
      step,
    );

    if (builtIn.handled) {
      effect = builtIn.effect;
      observation = builtIn.observation;
      if (builtIn.memorySaved) {
        memorySavedThisRun = true;
      }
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
        const writeArgs =
          entry.def.name === "github.createPullRequest"
            ? hydratePrFilesFromSandbox(input.dataDir, input.crew.id, step.args)
            : step.args;
        if (isDryRun) {
          observation = { status: "dry_run_drafted", tool: entry.def.name, args: writeArgs };
        } else {
          let pausedBy: string | null = null;
          if (input.crew.autonomy === "propose") {
            pausedBy = "Propose mode requires approval before external writes";
          } else if (mode === "guarded") {
            const gate = await evaluateWriteGuardrails({
              crewName: input.crew.name,
              crewGoal: goalHeadline,
              guardrails: input.crew.guardrails ?? [],
              ...(input.learnedRules && input.learnedRules.length > 0
                ? { learnedRules: input.learnedRules }
                : {}),
              tool: entry.def.name,
              args: writeArgs,
              reason: step.reason,
              recentEvidence: collectRecentVerificationEvidence(events),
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
              args: writeArgs,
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
            const target = describeWriteTarget(entry.def.name, writeArgs);
            const brief = await composeInboxBrief({
              category: "approval",
              crewName: input.crew.name,
              crewGoal: goalHeadline,
              rawTitle: `Approve ${entry.def.name} on ${target}`,
              rawContext: step.reason,
              pausedBy,
              toolCall: { tool: entry.def.name, args: writeArgs },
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
          } else if (dailyCap > 0 && spentBeforeRun + totalCostUsd >= dailyCap) {
            observation = { error: "daily_budget_exceeded", tool: entry.def.name };
          } else {
            const invoked = await invokeLiveTool({
              def: entry.def,
              runId: input.runId,
              crew: input.crew,
              crewId: input.crew.id,
              args: writeArgs,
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

    const toolFinishedAt = input.nowMs();
    toolAuditLog.push(`${step.tool}: ${trimClean(step.reason, 90)}`);
    pushEvent({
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
    if (step.tool === "fleet.delegate" || effect === "write") {
      sequentialDirectReads = 0;
    } else {
      sequentialDirectReads += 1;
    }
    const remainingSteps = maxSteps - (stepIdx + 1);
    const budgetTag =
      !isReplay && dailyCap > 0
        ? ` · $${(spentBeforeRun + totalCostUsd).toFixed(2)}/$${dailyCap.toFixed(0)} daily budget`
        : "";
    const delegationHint =
      !isReplay &&
      remainingSteps > 3 &&
      sequentialDirectReads > 0 &&
      sequentialDirectReads % 3 === 0
        ? " [Orchestrator nudge: 3+ direct tool calls in your own context — delegate remaining investigation, coding, or verification to parallel manager/specialist workers via fleet.delegate (with entityKey) to keep Lead context focused.]"
        : "";
    const stepHint =
      remainingSteps === 0
        ? " [Checkpoint segment reached — wrap up next; work resumes automatically in 5s if daily budget remains.]"
        : remainingSteps <= 2
          ? ` [Step ${stepIdx + 1}/${maxSteps}${budgetTag} — checkpoint approaching; save key notes via crew.updateMemory / crew.updatePlan / wiki.write or return final JSON.]`
          : ` [Step ${stepIdx + 1}/${maxSteps}${budgetTag}]${delegationHint}`;
    messages.push({
      role: "user",
      content: `Tool result (${step.tool}): ${JSON.stringify(observation)}${stepHint}\nRespond with strictly ONE tool_call JSON or final JSON.`,
    });
  }

  const hitCheckpointLimit = !finalStep && !hitDailyBudgetMidRun;

  if (!finalStep && !hitDailyBudgetMidRun) {
    messages.push({
      role: "user",
      content: isReplay
        ? 'Replay step budget reached. Do NOT call another tool. Reply with strictly ONE valid "final" JSON object summarizing your decision and outcome.'
        : 'Checkpoint segment complete — you will automatically resume in 5 seconds if work remains. Do NOT call another tool. Reply with strictly ONE valid "final" JSON object summarizing what you accomplished in this segment, overallProgress, nextMilestone, any kpiReadings you directly measured, planUpdate (updated PLAN.md), and memoryUpdate (updated MEMORY.md scratchpad so you pick up immediately without re-investigating).',
    });
    const wrapStart = input.nowMs();
    const wrapRes = await invokeOrgModel(
      input.orgModel,
      { model: leadModel, messages: buildModelMessages(messages), estimatedMaxCostUsd: 0.04 },
      {
        ...(apiKey ? { apiKey } : {}),
        fetchImpl: input.fetchImpl,
        allowLiveCli: input.allowLiveCli,
        modelOverride: leadModel,
      },
    );
    const wrapEnd = input.nowMs();
    totalCostUsd += wrapRes.actualCostUsd;
    pushEvent({
      seq: nextSeq(),
      atMs: wrapStart,
      kind: "llm_turn",
      model: `${leadModel} · wrap-up`,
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
  const validFinal = finalStep && !finalStep.parseFailed ? finalStep : null;
  const action =
    validFinal?.action ??
    (hitDailyBudgetMidRun ? "checkpoint_daily_budget" : "complete_tool_steps");
  const summary =
    validFinal?.summary ??
    (finalStep?.parseFailed
      ? "Cycle paused after malformed model output; retrying on next tick."
      : hitDailyBudgetMidRun
        ? `Paused mid-run at $${dailyCap.toFixed(0)}/day spend cap (checkpoint saved to MEMORY.md).`
        : createdInboxItems.length > 0
          ? `Queued ${createdInboxItems.length} external write(s) for Inbox approval.`
          : "Completed continuous crew cycle.");
  const status = validFinal?.status ?? "progressed";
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

  pushEvent({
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
        primaryScore: passed ? 0.9 : 0.45,
        counterMetric: 0,
        summary,
        ...(groundedReadings ? { kpiReadings: groundedReadings } : {}),
      },
    },
    action,
    summary,
    ...(validFinal?.overallProgress ? { overallProgress: validFinal.overallProgress } : {}),
    status,
    costUsd: Number(totalCostUsd.toFixed(6)),
    nextCheckSeconds,
    authoredArtifacts,
    createdInboxItems,
    plane,
    ...(nextStep ? { nextStep } : {}),
    ...(spawnedSpecialists.length > 0 ? { spawnedSpecialists } : {}),
  };
}
