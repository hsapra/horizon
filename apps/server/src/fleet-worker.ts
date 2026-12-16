import { type AgentHarnessSpec, crewMode } from "@horizon/core";
import { recordWorkVerification } from "./crew-backlog.js";
import { buildAuthoritativeCrewBrief } from "./crew-policy.js";
import { boundJsonValue, invokeOrgModel } from "./llm-adapter.js";
import {
  appendEntityMemory,
  appendUserNotice,
  extractFirstJsonObject,
  readEntityMemory,
  trimClean,
} from "./runner-helpers.js";
import type { BuiltInToolContext, BuiltInToolOutcome } from "./runner-tools.js";

export type WorkerMode = "read_only" | "coder" | "verify" | "manager";

export const MAX_DELEGATION_DEPTH = 3;
export const MAX_PARALLEL_WORKERS = 6;
export const DEFAULT_WORKER_STEPS = 8;
export const MAX_WORKER_STEPS = 16;
export const MAX_WORKER_ADAPTIVE_STEPS = 28;
const MAX_WORKER_TURN_EXTENSIONS = 2;
const MAX_WORKER_STEPS_PER_EXTENSION = 6;

export interface DelegatedWorkerSpec {
  readonly role: string;
  readonly mode: WorkerMode;
  readonly tier: "lead" | "specialist" | "fast";
  readonly task: string;
  readonly maxSteps: number;
  readonly entityKey?: string;
  readonly agentSpec?: AgentHarnessSpec;
}

export interface DelegatedWorkerResult {
  readonly workerId?: string;
  readonly role: string;
  readonly mode: WorkerMode;
  readonly depth: number;
  readonly tier: "lead" | "specialist" | "fast";
  readonly model: string;
  readonly stepsUsed: number;
  readonly maxSteps?: number;
  readonly hitStepLimit?: boolean;
  readonly extensionsUsed?: number;
  readonly toolCalls: number;
  readonly costUsd: number;
  readonly entityKey?: string;
  readonly verdict?: "pass" | "fail";
  readonly output: string;
}

export interface BackgroundWorkerHandle {
  readonly workerId: string;
  readonly role: string;
  readonly mode: WorkerMode;
  readonly depth: number;
  readonly entityKey?: string;
}

export interface BackgroundWorkerPool {
  register(handle: BackgroundWorkerHandle, promise: Promise<DelegatedWorkerResult>): void;
  drainCompleted(): readonly DelegatedWorkerResult[];
  activeHandles(): readonly BackgroundWorkerHandle[];
  awaitWorkers(options?: {
    readonly mode?: "any" | "all";
    readonly workerIds?: readonly string[];
  }): Promise<{
    readonly completed: readonly DelegatedWorkerResult[];
    readonly active: readonly BackgroundWorkerHandle[];
  }>;
}

export function createBackgroundWorkerPool(): BackgroundWorkerPool {
  const active = new Map<
    string,
    { readonly handle: BackgroundWorkerHandle; readonly promise: Promise<DelegatedWorkerResult> }
  >();
  const completedQueue: DelegatedWorkerResult[] = [];

  const drainCompleted = (): readonly DelegatedWorkerResult[] => {
    if (completedQueue.length === 0) {
      return [];
    }
    return completedQueue.splice(0, completedQueue.length);
  };

  const activeHandles = (): readonly BackgroundWorkerHandle[] =>
    [...active.values()].map((entry) => entry.handle);

  return {
    register(handle, promise) {
      const tracked = promise
        .then((res) => {
          const tagged = { ...res, workerId: handle.workerId };
          active.delete(handle.workerId);
          completedQueue.push(tagged);
          return tagged;
        })
        .catch((err) => {
          const fallback: DelegatedWorkerResult = {
            workerId: handle.workerId,
            role: handle.role,
            mode: handle.mode,
            depth: handle.depth,
            tier: "specialist",
            model: "worker",
            stepsUsed: 0,
            toolCalls: 0,
            costUsd: 0,
            ...(handle.entityKey ? { entityKey: handle.entityKey } : {}),
            verdict: "fail",
            output: `Worker error: ${err instanceof Error ? err.message : String(err)}`,
          };
          active.delete(handle.workerId);
          completedQueue.push(fallback);
          return fallback;
        });
      active.set(handle.workerId, { handle, promise: tracked });
    },
    drainCompleted,
    activeHandles,
    async awaitWorkers(options) {
      const mode = options?.mode === "all" ? "all" : "any";
      const filterSet =
        options?.workerIds && options.workerIds.length > 0 ? new Set(options.workerIds) : null;
      const targets = () =>
        [...active.values()].filter((e) => !filterSet || filterSet.has(e.handle.workerId));

      if (mode === "any") {
        const already = drainCompleted();
        if (already.length > 0) {
          return { completed: already, active: activeHandles() };
        }
        const pending = targets();
        if (pending.length > 0) {
          await Promise.race(pending.map((p) => p.promise));
        }
        return { completed: drainCompleted(), active: activeHandles() };
      }

      const pending = targets();
      if (pending.length > 0) {
        await Promise.all(pending.map((p) => p.promise));
      }
      return { completed: drainCompleted(), active: activeHandles() };
    },
  };
}

type WorkerAction =
  | {
      readonly type: "tool_call";
      readonly tool: string;
      readonly args: Record<string, unknown>;
      readonly reason: string;
    }
  | {
      readonly type: "final";
      readonly verdict?: "pass" | "fail";
      readonly output: string;
      readonly parseFailed?: boolean;
    };

const READ_ONLY_SANDBOX_FS_OPS = new Set(["list", "read", "search"]);
const CODER_DEV_ENV_OPS = new Set(["inspect", "bootstrap", "start", "status", "logs"]);
const VERIFY_DEV_ENV_OPS = new Set(["inspect", "status", "logs", "preview"]);
const READ_ONLY_DEV_ENV_OPS = new Set(["inspect", "status", "logs"]);

export function parseWorkerMode(raw: unknown, depth: number): WorkerMode {
  const mode: WorkerMode =
    raw === "coder" || raw === "verify" || raw === "manager" || raw === "read_only"
      ? raw
      : "read_only";
  // Cap recursion cleanly at MAX_DELEGATION_DEPTH: depth-2 workers cannot spawn further managers
  if (mode === "manager" && depth >= MAX_DELEGATION_DEPTH) {
    return "read_only";
  }
  return mode;
}

export function isToolAllowedForWorker(
  tool: string,
  args: Record<string, unknown>,
  mode: WorkerMode,
  depth: number,
): boolean {
  if (
    tool === "sandbox.status" ||
    tool === "sandbox.exec" ||
    tool === "sandbox.runCode" ||
    tool === "work.list" ||
    tool === "work.upsert" ||
    tool === "work.recordAttempt" ||
    tool === "work.recordDelivery" ||
    tool === "work.recordOutcome" ||
    tool === "backlog.list" ||
    tool === "backlog.upsert" ||
    tool === "backlog.recordOutcome" ||
    tool === "wiki.list" ||
    tool === "wiki.search" ||
    tool === "wiki.read" ||
    tool === "web.search" ||
    tool === "web.fetch" ||
    tool === "workspace.listFiles" ||
    tool === "workspace.readFile"
  ) {
    return true;
  }
  if (tool === "sandbox.fs") {
    if (mode === "coder") {
      return true;
    }
    return typeof args.op === "string" && READ_ONLY_SANDBOX_FS_OPS.has(args.op);
  }
  if (tool === "sandbox.browser") {
    return mode === "verify" || mode === "coder";
  }
  if (tool === "sandbox.devEnv") {
    const op = typeof args.op === "string" ? args.op : "";
    if (mode === "coder") {
      return CODER_DEV_ENV_OPS.has(op);
    }
    if (mode === "verify" || mode === "manager") {
      return VERIFY_DEV_ENV_OPS.has(op);
    }
    return READ_ONLY_DEV_ENV_OPS.has(op);
  }
  if (tool === "sandbox.worktree") {
    if (mode === "read_only") {
      return args.op === "list";
    }
    return true;
  }
  if (tool === "workspace.writeFile") {
    if (mode === "coder") {
      return true;
    }
    const targetPath = typeof args.path === "string" ? args.path.trim().replace(/^\/+/, "") : "";
    return mode === "manager" && targetPath.startsWith("agents/");
  }
  if (tool === "fleet.extendTurns") {
    return true;
  }
  if (tool === "fleet.delegate" || tool === "fleet.await") {
    return mode === "manager" && depth < MAX_DELEGATION_DEPTH;
  }
  return false;
}

function workerToolCatalog(mode: WorkerMode, depth: number, hasSandbox: boolean): string[] {
  const lines: string[] = [];
  if (hasSandbox) {
    lines.push(
      "- sandbox.status — Inspect sandbox runtimes & cloned repos | args: {}",
      mode === "coder"
        ? '- sandbox.fs — list, read, write, patch, search, delete inside /workspace | args: { op: "list"|"read"|"write"|"patch"|"search"|"delete", path?: string, startLine?: number, endLine?: number, content?: string, find?: string, replace?: string, query?: string }'
        : '- sandbox.fs (read-only) — list, read, or search files inside /workspace | args: { op: "list"|"read"|"search", path?: string, startLine?: number, endLine?: number, query?: string }',
      "- sandbox.exec — Run commands/tests/git diff inside /workspace | args: { command: string, cwd?: string, timeoutSec?: number }",
      '- sandbox.runCode — Execute a .py/.mjs/.js/.sh module inside /workspace (Python scripts can `import horizon_rpc; horizon_rpc.call("tool.name", {...})` for read-only Code-Mode multi-source joins/aggregations and print compact JSON!) | args: { path: string, args?: string[], input?: object, timeoutSec?: number }',
      '- sandbox.worktree — Create/list/remove isolated git worktrees under worktrees/<name> so parallel workers never collide on branches | args: { op: "create"|"remove"|"list", repoDir: string, name?: string, branch?: string, base?: string, linkDirs?: string[] }',
    );
    if (mode === "coder") {
      lines.push(
        '- sandbox.devEnv — Inspect/bootstrap deps & synthetic data, start persistent local dev services, check status, and tail service/worker logs | args: { op: "inspect"|"bootstrap"|"start"|"status"|"logs", repoDir?: string, installBrowser?: boolean, runSeed?: boolean, services?: [{ id, name, command, cwd?, port?, healthUrl? }], serviceId?: string, tailLines?: number }',
      );
    } else if (mode === "verify" || mode === "manager") {
      lines.push(
        '- sandbox.devEnv — Inspect dev stack readiness, check active services, tail service/worker logs, or discover/healthcheck full-stack PR preview environments | args: { op: "inspect"|"status"|"logs"|"preview", repoDir?: string, serviceId?: string, tailLines?: number, repo?: string, prNumber?: number, branch?: string }',
      );
    } else {
      lines.push(
        '- sandbox.devEnv (read-only) — Inspect dev stack readiness, service status, or service logs | args: { op: "inspect"|"status"|"logs", repoDir?: string, serviceId?: string, tailLines?: number }',
      );
    }
    if (mode === "verify" || mode === "coder") {
      lines.push(
        '- sandbox.browser — Headless Chromium verification with persistent login sessions (`storageStateName`), API/XHR network inspection (`networkRequests`), console/page error capture, and rich steps (`click`|"fill"|"select"|"press"|"wait"|"waitForSelector"|"waitForUrl"|"assertText"|"eval") | args: { url: string, startCommand?: string, cwd?: string, port?: number, storageStateName?: string, captureNetwork?: boolean, headers?: object, screenshotName?: string, steps?: [...] }',
      );
    }
  }
  lines.push(
    "- fleet.extendTurns — Request up to +6 extra turns (max 2 extensions, ceiling 28 steps) if you are actively making concrete progress toward your goal and need more steps to finish/verify (gated by live daily budget & progress) | args: { extraSteps: number, reason: string }",
    '- work.list — Read durable work items (`BACKLOG.json`, alias `backlog.list`) | args: { status?: "discovered"|"investigating"|"ready"|"executing"|"verifying"|"delivered"|"measuring"|"completed"|"blocked"|"waiting"|"rejected"|"already_covered" }',
    "- work.upsert — Create/update a durable work item with objective, hypothesis, evidence, successCriteria, existingPriorArt, blockers, and nextAction (runtime enforces anti-reopen & live delivery/verification gates) | args: { id?, title, status, objective?, hypothesis?, observedBehavior?, existingPriorArt?, evidence?, unresolvedQuestions?, successCriteria?, blocker?, waitingOn?, nextAction?, decision?, decisionReason?, reopenRequires?, estimatedImpact?, priority?, entityKey?, newEvidence?, newHypothesis? }",
    '- work.recordAttempt — Record what approach was tried on a work item so future sessions never repeat dead ends | args: { id, summary, outcome: "succeeded"|"failed"|"inconclusive", actor? }',
    "- work.recordDelivery — Record a live delivery receipt on a work item (never succeeds in simulated/replayed runs) | args: { id, kind, target, summary, url?, markDelivered?: boolean }",
    "- work.recordOutcome — Record measured post-delivery impact or human feedback on a work item | args: { id, status?, prUrl?, measuredOutcome?, humanFeedback? }",
    "- wiki.search / wiki.read / wiki.list — Query Company LLM Wiki | args: { query?: string, path?: string }",
    "- web.search / web.fetch — Public web docs & references | args: { query?: string, url?: string }",
    "- workspace.listFiles / workspace.readFile — Read crew workspace files | args: { path?: string }",
  );
  if (mode === "coder") {
    lines.push(
      "- workspace.writeFile — Write reusable code under software/ or scripts/ | args: { path: string, content: string }",
    );
  }
  if (mode === "manager" && depth < MAX_DELEGATION_DEPTH) {
    lines.push(
      "- workspace.writeFile (agents/* only) — Persist a reusable specialist blueprint under agents/<role>.md | args: { path: string, content: string }",
      `- fleet.delegate — Spawn 1-4 parallel child workers (${depth + 1 < MAX_DELEGATION_DEPTH ? "manager, " : ""}read_only, coder, or verify; set async: true to run non-blocking) with optional entityKey continuity | args: { specialists: [{ role: string, mode?: "${depth + 1 < MAX_DELEGATION_DEPTH ? 'manager"|"read_only' : "read_only"}"|"coder"|"verify", tier?: "lead"|"specialist"|"fast", entityKey?: string, task: string, maxSteps?: number }], async?: boolean }`,
      '- fleet.await — Collect completed async background workers (mode: "any" returns as soon as the next finishes; "all" waits for all) | args: { mode?: "any"|"all", workerIds?: string[] }',
    );
  }
  return lines;
}

function parseWorkerAction(raw: string): WorkerAction {
  const jsonText = extractFirstJsonObject(raw);
  if (!jsonText) {
    const looksLikeXmlTool = raw.includes("<invoke") || raw.includes("</invoke>");
    return {
      type: "final",
      output: raw.trim(),
      ...(looksLikeXmlTool ? { parseFailed: true } : {}),
    };
  }
  try {
    const obj = JSON.parse(jsonText) as Record<string, unknown>;
    if (obj.type === "tool_call" && typeof obj.tool === "string" && obj.tool.trim()) {
      const args =
        obj.args && typeof obj.args === "object" && !Array.isArray(obj.args)
          ? (obj.args as Record<string, unknown>)
          : {};
      return {
        type: "tool_call",
        tool: obj.tool.trim(),
        args,
        reason: typeof obj.reason === "string" ? obj.reason.trim() : obj.tool.trim(),
      };
    }
    if (obj.type !== "final") {
      return { type: "final", output: raw.trim(), parseFailed: true };
    }
    const verdict = obj.verdict === "pass" || obj.verdict === "fail" ? obj.verdict : undefined;
    const summary =
      typeof obj.summary === "string" && obj.summary.trim()
        ? obj.summary.trim()
        : typeof obj.output === "string" && obj.output.trim()
          ? obj.output.trim()
          : jsonText;
    const findings = Array.isArray(obj.findings)
      ? obj.findings.map((f) => (typeof f === "string" ? `- ${f}` : `- ${JSON.stringify(f)}`))
      : [];
    const output = findings.length > 0 ? `${summary}\n${findings.join("\n")}` : summary;
    return {
      type: "final",
      ...(verdict ? { verdict } : {}),
      output,
    };
  } catch {
    return { type: "final", output: raw.trim(), parseFailed: true };
  }
}

export async function runDelegatedWorker(
  ctx: BuiltInToolContext,
  spec: DelegatedWorkerSpec,
  depth: number,
  dispatchBuiltIn: (
    childCtx: BuiltInToolContext,
    step: {
      readonly tool: string;
      readonly args: Record<string, unknown>;
      readonly reason: string;
    },
  ) => Promise<BuiltInToolOutcome>,
  preallocated?: { readonly workerId: string; readonly spawnSeq: number },
): Promise<DelegatedWorkerResult> {
  const model = ctx.fleetModels[spec.tier];
  const hasSandbox = !ctx.isReplay && Boolean(ctx.sandboxManager);
  const spawnSeq = preallocated?.spawnSeq ?? ctx.nextSeq();
  const workerId = preallocated?.workerId ?? `w_${depth}_${spawnSeq}`;
  const parentId = ctx.parentWorkerId ?? "lead";
  const maxSteps = ctx.isReplay
    ? Math.min(2, spec.maxSteps)
    : Math.max(1, Math.min(MAX_WORKER_STEPS, spec.maxSteps || DEFAULT_WORKER_STEPS));
  const modeInstructions: Record<WorkerMode, string> = {
    read_only:
      "You are a READ-ONLY investigator. Inspect real files, tests, wiki pages, or docs directly with your tools, then return a compressed, exact report (file:line citations, concrete findings, zero filler). Never mutate files.",
    coder:
      "You are a scoped IMPLEMENTATION worker. Use sandbox.devEnv (inspect/bootstrap/start/status/logs) when needed to install dependencies, seed synthetic data, and run persistent local services; reproduce the target issue or workflow via tests or sandbox.browser; apply clean minimal edits inside an isolated sandbox.worktree; immediately exercise your changes, background workers/logs, and relevant tests/linters; and return exact modified paths, diff summary, and verification output. Do not open PRs directly.",
    verify:
      'You are an INDEPENDENT VERIFIER in a fresh context window. You did NOT author the changes. Inspect git diff, run real tests/checks, exercise real operator workflows via sandbox.browser (using storageStateName for login persistence and inspecting consoleErrors, pageErrors, failedRequests, and networkRequests), inspect service/worker logs via sandbox.devEnv (inspect/status/logs) and full-stack PR preview environments via sandbox.devEnv (op: "preview") when applicable, verify guardrails and zero bloat, and return strictly verdict "pass" or "fail" with concrete evidence. Never edit code.',
    manager: `You are a WORKSTREAM MANAGER (depth ${depth}) owning a complete vertical slice from discovery to verified delivery. Do NOT only spawn read_only workers: keep discovery focused (1-2 targeted workers), then transition within this same workstream to "coder" (in an isolated sandbox.worktree using live sandbox.devEnv services) and fresh-context "verify" (tests + sandbox.browser / PR preview). Pass entityKey for continuity, optionally persist recurring specialist specs under agents/<role>.md, synthesize verified results, and return one high-signal report.`,
  };

  const evalHarnessPaths = ctx.harnessFiles
    .filter((f) => f.path.startsWith("evals/"))
    .map((f) => f.path);
  const playbookPaths = ctx.harnessFiles
    .filter((f) => f.path.startsWith("skills/") || f.path.startsWith("routines/"))
    .map((f) => f.path);

  const systemPrompt = [
    spec.agentSpec?.prompt
      ? `You are "${spec.agentSpec.name}" (${spec.agentSpec.role}), a specialized worker in a Horizon crew fleet.\n\n${spec.agentSpec.prompt.slice(0, 2_200)}`
      : `You are "${spec.role}", a specialized worker in a Horizon crew fleet.`,
    "IMPORTANT TOOL PROTOCOL: Tools listed below are executed by the Horizon host proxy (NOT native CLI function tools). Never claim you lack sandbox/tool access and NEVER emit XML <invoke> tags — reply with strictly ONE raw JSON object in the tool_call format below; Horizon runs it relative to your workspace root (cloned repos live under repos/<repo>, worktrees under worktrees/<name> — use relative paths, never literal /workspace/...) and returns the JSON observation on the next turn.",
    "OPERATING DISCIPLINE: (1) Follow Authoritative Operating Brief precedence — active human steering & learned Inbox rulings ALWAYS supersede conflicting older thresholds/notes in PLAN.md, MEMORY.md, KPI descriptions, or agents/*.md. (2) Inspect auto-discovered repo SKILL.md files and `backlog.list` before starting investigation; respect the anti-reopen gate on closed (`already_covered`/`rejected`/`shipped`) items. (3) Audit existing prior art (code, config, flags, jobs, playbooks) before proposing anything new and record `existingPriorArt` via `backlog.upsert`; if an existing mechanism is disabled or unreliable, diagnose why rather than duplicating it. (4) For multi-source data joins or large aggregations, write a compact Python script using `import horizon_rpc; horizon_rpc.call(...)` and run it via `sandbox.runCode`.",
    modeInstructions[spec.mode],
    ...(spec.mode === "verify" && ctx.verifierAgentSpec?.prompt
      ? [
          "",
          "Evolved Independent Verifier Gate Criteria (agents/verifier.md):",
          ctx.verifierAgentSpec.prompt.slice(0, 2_200),
        ]
      : []),
    ...(spec.mode === "verify" && evalHarnessPaths.length > 0
      ? [
          `Automated crew regression evals to execute via sandbox.runCode: ${evalHarnessPaths.join(", ")}`,
        ]
      : []),
    ...(playbookPaths.length > 0
      ? [
          `Available crew skills & routines (inspect via workspace.readFile when relevant): ${playbookPaths.slice(0, 8).join(", ")}`,
        ]
      : []),
    "",
    `Available tools (max ${maxSteps} steps):`,
    ...workerToolCatalog(spec.mode, depth, hasSandbox),
    ...(ctx.readOnlyConnectors && ctx.readOnlyConnectors.toolLines.length > 0
      ? ["", "Connected read-only external tools:", ...ctx.readOnlyConnectors.toolLines]
      : []),
    "",
    "Respond with strictly ONE JSON object per turn:",
    '- Tool call: {"type":"tool_call","tool":"<name>","args":{...},"reason":"short why"}',
    spec.mode === "verify"
      ? '- Final verdict: {"type":"final","verdict":"pass"|"fail","summary":"concise evidence","findings":["exact file:line or test result"]}'
      : '- Final deliverable: {"type":"final","summary":"compressed high-signal deliverable","findings":["exact file:line, diff, or verified fact"]}',
  ].join("\n");

  const entityHistory =
    !ctx.isReplay && spec.entityKey ? readEntityMemory(ctx.crewDir, spec.entityKey) : "";

  // Capture ALL currently active steering nudges BEFORE seeding `workerSeenNudges`
  // so every worker inherits the complete Authoritative Operating Brief on Turn 1.
  const initialNudges = (ctx.getLiveNudges?.() ?? ctx.crew.nudges ?? [])
    .map((n) => n.trim())
    .filter(Boolean);

  const authoritativeBrief = buildAuthoritativeCrewBrief({
    crew: ctx.crew,
    goalHeadline: ctx.goalHeadline,
    autonomyMode: crewMode(ctx.crew),
    nudges: initialNudges,
    ...(ctx.learnedRules ? { learnedRules: ctx.learnedRules } : {}),
    ...(ctx.backlogSummary ? { backlogDigest: ctx.backlogSummary } : {}),
    ...(ctx.repoSkills ? { repoSkills: ctx.repoSkills } : {}),
    currentPlan: ctx.currentPlan,
    currentMemory: ctx.currentMemory,
    ...(ctx.getLiveBudgetStatus ? { liveBudget: ctx.getLiveBudgetStatus() } : {}),
    maxContextChars: 8_000,
  });

  const messages: { role: string; content: string }[] = [
    { role: "system", content: systemPrompt },
    {
      role: "user",
      content: [
        authoritativeBrief,
        ...(entityHistory
          ? [`Persistent entity state (${spec.entityKey}):\n${entityHistory}`]
          : []),
        `Your role: ${spec.role} (${spec.mode}, depth ${depth}${spec.entityKey ? `, entity=${spec.entityKey}` : ""})`,
        `Assigned task:\n${spec.task}`,
      ].join("\n\n"),
    },
  ];

  let stepsUsed = 0;
  let toolCalls = 0;
  let workerCostUsd = 0;
  let parseRetries = 0;
  let finalVerdict: "pass" | "fail" | undefined;
  let finalOutput = "";
  const modelLabel = `${model} · ${spec.role} [${spec.mode}${depth > 1 ? ` d${depth}` : ""}]`;
  // Each manager owns its own scoped BackgroundWorkerPool (structured concurrency):
  // child completions never leak to the parent pool, and all children settle before this manager exits.
  const scopedPool =
    spec.mode === "manager" && depth < MAX_DELEGATION_DEPTH
      ? createBackgroundWorkerPool()
      : undefined;

  ctx.recordEvent({
    seq: spawnSeq,
    atMs: ctx.nowMs(),
    kind: "worker_status",
    workerId,
    parentId,
    role: spec.role,
    mode: spec.mode,
    depth,
    model,
    status: "running",
    taskPreview: spec.task.slice(0, 600),
  });
  ctx.onProgress?.(`Spawned ${spec.role} (${spec.mode})`);

  let currentMaxSteps = maxSteps;
  let extensionsUsed = 0;
  let completedWithFinal = false;
  const workerSeenNudges = new Set<string>(initialNudges);
  let lastWorkerDailyCap = ctx.getLiveBudgetStatus?.().dailyCapUsd;

  for (let stepIdx = 0; stepIdx < currentMaxSteps; stepIdx++) {
    if (!ctx.isReplay && ctx.isCrewPaused?.()) {
      finalOutput = finalOutput || "Stopped early: crew paused by user.";
      break;
    }
    if (!ctx.isReplay && ctx.getLiveBudgetStatus) {
      const budget = ctx.getLiveBudgetStatus();
      if (lastWorkerDailyCap !== undefined && budget.dailyCapUsd !== lastWorkerDailyCap) {
        const prevCap = lastWorkerDailyCap;
        lastWorkerDailyCap = budget.dailyCapUsd;
        const capLabel =
          budget.dailyCapUsd > 0 ? `$${budget.dailyCapUsd.toFixed(2)}/day` : "unlimited";
        const remLabel =
          budget.dailyCapUsd > 0
            ? `$${budget.remainingUsd.toFixed(2)} remaining today`
            : "no daily limit";
        ctx.onProgress?.(`${spec.role} · budget updated to ${capLabel}`);
        appendUserNotice(
          messages,
          `[LIVE BUDGET UPDATE]: Daily budget cap changed from $${prevCap.toFixed(2)} to ${capLabel} (${remLabel}). Adjust your turn pacing and scope accordingly.`,
        );
      }
    }
    if (ctx.isBudgetExhausted?.()) {
      finalOutput = finalOutput || "Stopped early: crew daily budget cap reached.";
      break;
    }
    if (!ctx.isReplay && ctx.getLiveNudges) {
      for (const rawNudge of ctx.getLiveNudges()) {
        const text = rawNudge.trim();
        if (!text || workerSeenNudges.has(text)) {
          continue;
        }
        workerSeenNudges.add(text);
        ctx.recordEvent({
          seq: ctx.nextSeq(),
          atMs: ctx.nowMs(),
          kind: "inbound_trigger",
          triggerKind: "event",
          actor: "human",
          topic: "crew.steering.live_nudge",
          payload: { text, workerId, role: spec.role },
          scope: "service",
          provenance: "recorded",
        });
        ctx.onProgress?.(`${spec.role} · applying live nudge: ${trimClean(text, 48)}`);
        appendUserNotice(
          messages,
          `[LIVE HUMAN STEERING NUDGE RECEIVED MID-RUN]: ${text}\nAcknowledge this steering immediately and adjust your very next action accordingly.`,
        );
      }
    }
    stepsUsed += 1;
    const turnStart = ctx.nowMs();
    const res = await invokeOrgModel(
      ctx.orgModel,
      {
        model,
        estimatedMaxCostUsd: 0.06,
        messages,
      },
      {
        fetchImpl: ctx.fetchImpl,
        allowLiveCli: ctx.allowLiveCli,
        ...(ctx.apiKey ? { apiKey: ctx.apiKey } : {}),
        modelOverride: model,
      },
    );
    const turnEnd = ctx.nowMs();
    workerCostUsd += res.actualCostUsd;
    ctx.addCostUsd(res.actualCostUsd);
    ctx.recordEvent({
      seq: ctx.nextSeq(),
      atMs: turnStart,
      kind: "llm_turn",
      model: modelLabel,
      durationMs: Math.max(0, turnEnd - turnStart),
      inputTokens: res.inputTokens,
      outputTokens: res.outputTokens,
      costUsd: res.actualCostUsd,
      promptPreview: (messages.at(-1)?.content ?? spec.task).slice(0, 8_000),
      responsePreview: res.content.slice(0, 12_000),
    });

    const action = parseWorkerAction(res.content);
    if (action.type === "final") {
      if (action.parseFailed && parseRetries < 2 && stepIdx + 1 < currentMaxSteps) {
        parseRetries += 1;
        messages.push({ role: "assistant", content: res.content.slice(0, 500) });
        messages.push({
          role: "user",
          content:
            'FORMAT ERROR: Never emit XML <invoke> tags. Reply with strictly ONE raw JSON object: {"type":"tool_call","tool":"<name>","args":{...},"reason":"short why"} OR {"type":"final","summary":"...","findings":[...]}.',
        });
        continue;
      }
      completedWithFinal = !action.parseFailed;
      finalVerdict = action.verdict;
      finalOutput = action.parseFailed
        ? "Worker ended after malformed output; retry with explicit JSON."
        : action.output;
      break;
    }
    parseRetries = 0;

    messages.push({ role: "assistant", content: res.content });
    ctx.onProgress?.(`${spec.role} (${spec.mode}) · ${action.tool}`);

    const toolStartMs = ctx.nowMs();
    let observation: unknown;
    let effect: "read" | "write" = "read";
    if (action.tool === "fleet.extendTurns") {
      const requested = Math.floor(Number(action.args.extraSteps ?? 4));
      const reason = typeof action.args.reason === "string" ? action.args.reason.trim() : "";
      const budget = ctx.getLiveBudgetStatus?.();
      const budgetHeadroomOk =
        !budget || budget.dailyCapUsd === 0 || budget.spentTodayUsd < budget.dailyCapUsd * 0.92;
      if (!reason) {
        observation = {
          granted: false,
          reason: "fleet.extendTurns requires a concrete reason explaining what goal work remains.",
          remainingSteps: currentMaxSteps - stepIdx - 1,
        };
      } else if (toolCalls === 0) {
        observation = {
          granted: false,
          reason: "Execute at least one real tool call before requesting extra turns.",
          remainingSteps: currentMaxSteps - stepIdx - 1,
        };
      } else if (
        extensionsUsed >= MAX_WORKER_TURN_EXTENSIONS ||
        currentMaxSteps >= MAX_WORKER_ADAPTIVE_STEPS
      ) {
        observation = {
          granted: false,
          reason: `Worker adaptive turn ceiling reached (${currentMaxSteps}/${MAX_WORKER_ADAPTIVE_STEPS} steps, ${extensionsUsed}/${MAX_WORKER_TURN_EXTENSIONS} extensions). Wrap up with a clear handoff.`,
          remainingSteps: currentMaxSteps - stepIdx - 1,
        };
      } else if (!budgetHeadroomOk) {
        observation = {
          granted: false,
          reason: "Insufficient remaining daily budget headroom (< 8% left) to extend turns.",
          remainingSteps: currentMaxSteps - stepIdx - 1,
          ...(budget ? { remainingBudgetUsd: Number(budget.remainingUsd.toFixed(2)) } : {}),
        };
      } else {
        const clamped = Math.max(
          1,
          Math.min(MAX_WORKER_STEPS_PER_EXTENSION, Number.isFinite(requested) ? requested : 4),
        );
        const added = Math.min(clamped, MAX_WORKER_ADAPTIVE_STEPS - currentMaxSteps);
        currentMaxSteps += added;
        extensionsUsed += 1;
        ctx.onProgress?.(`${spec.role} · extended turn budget to ${currentMaxSteps} steps`);
        observation = {
          granted: true,
          addedSteps: added,
          newMaxSteps: currentMaxSteps,
          remainingSteps: currentMaxSteps - stepIdx - 1,
          extensionsUsed,
          extensionsLeft: MAX_WORKER_TURN_EXTENSIONS - extensionsUsed,
          ...(budget ? { remainingBudgetUsd: Number(budget.remainingUsd.toFixed(2)) } : {}),
        };
      }
    } else {
      const isAllowed =
        isToolAllowedForWorker(action.tool, action.args, spec.mode, depth) ||
        Boolean(ctx.readOnlyConnectors?.has(action.tool));
      if (!isAllowed) {
        observation = {
          error: "tool_disallowed_for_worker_mode",
          tool: action.tool,
          mode: spec.mode,
          depth,
        };
      } else if (ctx.readOnlyConnectors?.has(action.tool)) {
        observation = await ctx.readOnlyConnectors.invoke(action.tool, action.args);
      } else {
        const childCtx: BuiltInToolContext = {
          ...ctx,
          delegationDepth: depth,
          parentWorkerId: workerId,
          ...(scopedPool ? { workerPool: scopedPool } : { workerPool: undefined }),
        };
        const outcome = await dispatchBuiltIn(childCtx, {
          tool: action.tool,
          args: action.args,
          reason: action.reason,
        });
        if (outcome.handled) {
          effect = outcome.effect;
          observation = outcome.observation;
        } else if (ctx.replayTransport) {
          const res = await ctx.replayTransport.invoke({
            tool: action.tool,
            effect: "read",
            scope: "service",
            args: action.args,
          });
          observation = boundJsonValue(res.value);
        } else {
          observation = { error: "tool_unavailable_in_worker", tool: action.tool };
        }
      }
    }

    toolCalls += 1;
    const toolEndMs = ctx.nowMs();
    ctx.recordEvent({
      seq: ctx.nextSeq(),
      atMs: toolStartMs,
      kind: "tool_call",
      tool: action.tool,
      effect,
      scope: "service",
      args: { ...action.args, _worker: `${spec.role} (${spec.mode})`, _workerId: workerId },
      result: boundJsonValue(observation),
      durationMs: Math.max(0, toolEndMs - toolStartMs),
      provenance: [{ path: "/", kind: "recorded" }],
    });

    const remaining = currentMaxSteps - stepIdx - 1;
    const obsText = JSON.stringify(boundJsonValue(observation, 30, 6_000)).slice(0, 12_000);
    const hasDeliveryWarning =
      spec.mode === "manager" &&
      typeof observation === "object" &&
      observation !== null &&
      "_deliveryCheckpoint" in (observation as Record<string, unknown>);
    const deliveryReminder = hasDeliveryWarning
      ? '\n[DELIVERY CHECKPOINT]: Stop expanding read_only discovery and spawn a "coder" worker (isolated sandbox.worktree + sandbox.devEnv) followed by a fresh "verify" worker now.'
      : "";
    const drainedChildren = scopedPool ? scopedPool.drainCompleted() : [];
    const activeChildren = scopedPool ? scopedPool.activeHandles() : [];
    const childNotice =
      drainedChildren.length > 0
        ? `\n[Background child workers completed (${drainedChildren.length})]: ${JSON.stringify(boundJsonValue(drainedChildren, 16, 6_000))}`
        : "";
    const activeTag =
      activeChildren.length > 0
        ? ` (${activeChildren.length} child worker(s) still running: ${activeChildren.map((w) => w.role).join(", ")})`
        : "";
    const canExtend =
      extensionsUsed < MAX_WORKER_TURN_EXTENSIONS && currentMaxSteps < MAX_WORKER_ADAPTIVE_STEPS;
    const extendHint = canExtend
      ? " Or call fleet.extendTurns if actively finishing an unmet goal step."
      : "";
    messages.push({
      role: "user",
      content:
        remaining <= 1
          ? `Tool result for ${action.tool}:\n${obsText}${childNotice}${deliveryReminder}\n\nFinal turn${activeTag}: return {"type":"final",...} now with your compressed deliverable.${extendHint}`
          : `Tool result for ${action.tool}:\n${obsText}${childNotice}${deliveryReminder}\n\n${remaining} step(s) left${activeTag}. Call the next tool or return {"type":"final",...}.`,
    });
  }

  if (scopedPool && scopedPool.activeHandles().length > 0) {
    await scopedPool.awaitWorkers({ mode: "all" });
  }

  const hitStepLimit = !completedWithFinal && stepsUsed >= currentMaxSteps;
  if (!finalOutput) {
    finalOutput = `Completed ${stepsUsed}/${currentMaxSteps} step(s) (${toolCalls} tool call(s)) for "${spec.role}".`;
  }

  if (!ctx.isReplay && spec.entityKey) {
    const stamp = new Date(ctx.nowMs()).toISOString().slice(0, 19);
    appendEntityMemory(
      ctx.crewDir,
      spec.entityKey,
      `### ${stamp} · ${spec.role} (${spec.mode}${finalVerdict ? ` · ${finalVerdict}` : ""})\n${finalOutput.slice(0, 2_400)}`,
    );
    // Runtime-enforced independent verification receipt: when a fresh `verify` worker concludes
    // on a work item (via matching work item ID or entityKey), record the live receipt automatically.
    if (spec.mode === "verify" && (finalVerdict === "pass" || finalVerdict === "fail")) {
      recordWorkVerification(
        ctx.crewDir,
        {
          id: spec.entityKey,
          verifier: spec.role,
          verdict: finalVerdict,
          summary: finalOutput.slice(0, 400),
          provenance: "recorded",
        },
        ctx.nowMs(),
      );
    }
  }

  ctx.recordEvent({
    seq: ctx.nextSeq(),
    atMs: ctx.nowMs(),
    kind: "worker_status",
    workerId,
    parentId,
    role: spec.role,
    mode: spec.mode,
    depth,
    model,
    status: finalVerdict === "fail" ? "failed" : "completed",
    ...(finalVerdict ? { verdict: finalVerdict } : {}),
    stepsUsed,
    toolCalls,
    costUsd: Number(workerCostUsd.toFixed(4)),
    summary: finalOutput.slice(0, 2_400),
  });
  ctx.onProgress?.(`Finished ${spec.role} (${spec.mode})`);

  ctx.recordSpecialist({
    role: spec.role,
    mode: spec.mode,
    depth,
    model,
    stepsUsed,
    toolCalls,
    ...(finalVerdict ? { verdict: finalVerdict } : {}),
    costUsd: workerCostUsd,
  });

  return {
    workerId,
    role: spec.role,
    mode: spec.mode,
    depth,
    tier: spec.tier,
    model,
    stepsUsed,
    maxSteps: currentMaxSteps,
    ...(hitStepLimit ? { hitStepLimit: true } : {}),
    ...(extensionsUsed > 0 ? { extensionsUsed } : {}),
    toolCalls,
    costUsd: Number(workerCostUsd.toFixed(4)),
    ...(spec.entityKey ? { entityKey: spec.entityKey } : {}),
    ...(finalVerdict ? { verdict: finalVerdict } : {}),
    output: finalOutput.slice(0, 6_000),
  };
}
