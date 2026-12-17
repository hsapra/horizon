import {
  type AgentHarnessSpec,
  type PersistentAgentNode,
  type TraceEvent,
  crewMode,
  evaluateVerificationFreshness,
} from "@horizon/core";
import { DEFAULT_CONNECTOR_REGISTRY } from "@horizon/proxy";
import { formatBacklogDigest, readBacklog, recordWorkVerification } from "./crew-backlog.js";
import { buildAuthoritativeCrewBrief } from "./crew-policy.js";
import { computeWorkspaceFingerprint, formatEvidenceLedgerDigest } from "./evidence-ledger.js";
import { readAgentCraftMemory } from "./fleet-topology-store.js";
import { WORKER_STEP_JSON_SCHEMA, boundJsonValue, invokeOrgModel } from "./llm-adapter.js";
import {
  formatPersistentOwnerResumeBrief,
  readPersistentOwnerState,
  recordOwnerVerificationFeedback,
  savePersistentOwnerCheckpoint,
} from "./owner-continuity.js";
import {
  appendEntityMemory,
  appendUserNotice,
  extractFirstJsonObject,
  readCrewMemory,
  readCrewPlan,
  readEntityMemory,
  trimClean,
} from "./runner-helpers.js";
import type { BuiltInToolContext, BuiltInToolOutcome } from "./runner-tools.js";
import {
  type ToolBlockerClaim,
  type ToolBlockerValidationResult,
  type ToolBlockerVerdict,
  formatToolBlockerCorrectionPrompt,
  parseToolBlockerClaims,
  summarizeUnsupportedToolBlockers,
  validateToolBlockerClaims,
} from "./tool-receipts.js";

export type WorkerMode = "read_only" | "coder" | "verify" | "manager";
export type WorkerCompletionStatus = "completed" | "malformed" | "exhausted" | "failed";

export const MAX_DELEGATION_DEPTH = 3;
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
  readonly resumeOwner?: boolean;
  readonly requiredTools?: readonly string[];
  readonly changedScopes?: readonly string[];
  readonly agentSpec?: AgentHarnessSpec;
  /** Persistent fleet node from `fleet.json` (carries craft memory, boundSkills, and scoped tool allowlist). */
  readonly persistentAgent?: PersistentAgentNode;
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
  readonly completionStatus: WorkerCompletionStatus;
  readonly extensionsUsed?: number;
  readonly toolCalls: number;
  readonly costUsd: number;
  readonly entityKey?: string;
  readonly verdict?: "pass" | "fail";
  readonly output: string;
  readonly toolBlockers?: readonly ToolBlockerClaim[];
  readonly toolBlockerVerdicts?: readonly ToolBlockerVerdict[];
  readonly unsupportedToolBlockers?: boolean;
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
            completionStatus: "failed",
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
      readonly toolBlockers?: readonly ToolBlockerClaim[];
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
    tool === "work.getEvidence" ||
    tool === "backlog.list" ||
    tool === "backlog.upsert" ||
    tool === "backlog.recordOutcome" ||
    tool === "wiki.list" ||
    tool === "wiki.search" ||
    tool === "wiki.read" ||
    tool === "web.search" ||
    tool === "web.fetch" ||
    tool === "workspace.listFiles" ||
    tool === "workspace.readFile" ||
    tool === "agent.updateMemory"
  ) {
    return true;
  }
  if (tool === "sandbox.repoSync") {
    return mode === "coder" || mode === "manager";
  }
  if (tool === "program.register") {
    return mode === "coder";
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

const BUILTIN_TOOL_IDS = [
  "sandbox.status",
  "sandbox.repoSync",
  "sandbox.fs",
  "sandbox.exec",
  "sandbox.browser",
  "sandbox.devEnv",
  "sandbox.runCode",
  "sandbox.worktree",
  "program.register",
  "work.list",
  "work.upsert",
  "work.recordAttempt",
  "work.recordDelivery",
  "work.recordOutcome",
  "work.getEvidence",
  "fleet.delegate",
  "fleet.await",
  "fleet.extendTurns",
  "workspace.listFiles",
  "workspace.readFile",
  "workspace.writeFile",
  "agent.updateMemory",
  "wiki.list",
  "wiki.search",
  "wiki.read",
  "wiki.write",
  "wiki.ingest",
  "web.search",
  "web.fetch",
] as const;

let cachedCanonicalToolIds: ReadonlySet<string> | null = null;
function getCanonicalToolIds(): ReadonlySet<string> {
  if (!cachedCanonicalToolIds) {
    const ids = new Set<string>(BUILTIN_TOOL_IDS);
    for (const plugin of DEFAULT_CONNECTOR_REGISTRY.list()) {
      for (const tool of plugin.createTools()) {
        ids.add(tool.name);
      }
    }
    cachedCanonicalToolIds = ids;
  }
  return cachedCanonicalToolIds;
}

function extractReferencedToolIds(taskText: string): readonly string[] {
  const canonical = getCanonicalToolIds();
  const found = new Set<string>();
  const matches = taskText.matchAll(/\b([a-z][a-z0-9_-]*\.[a-zA-Z][a-zA-Z0-9_.-]*)\b/g);
  for (const m of matches) {
    const token = m[1];
    if (!token) {
      continue;
    }
    if (canonical.has(token) || token.startsWith("mcp.")) {
      found.add(token);
    }
  }
  return [...found];
}

export interface WorkerAssignmentValidation {
  readonly ok: boolean;
  readonly disallowedTools: readonly string[];
  readonly suggestedMode?: WorkerMode | "lead";
  readonly message?: string;
}

/**
 * Deterministic pre-dispatch capability validation: verifies BEFORE spawning a worker that
 * every required/referenced Horizon tool ID is actually permitted for `spec.mode` and available
 * in this runtime context. Prevents burning minutes spawning workers that cannot complete their task.
 */
export function validateWorkerAssignment(input: {
  readonly spec: Pick<DelegatedWorkerSpec, "role" | "mode" | "task" | "requiredTools">;
  readonly depth: number;
  readonly hasSandbox: boolean;
  readonly readOnlyConnectorNames?: ReadonlySet<string>;
}): WorkerAssignmentValidation {
  const { spec, depth, hasSandbox, readOnlyConnectorNames } = input;
  const requested = new Set<string>(
    (spec.requiredTools ?? []).map((t) => t.trim()).filter(Boolean),
  );
  // Also validate exact canonical tool IDs (`<namespace>.<method>`) referenced in the assignment.
  for (const toolId of extractReferencedToolIds(spec.task)) {
    requested.add(toolId);
  }
  if (requested.size === 0) {
    return { ok: true, disallowedTools: [] };
  }

  const probeArgsFor = (tool: string): Record<string, unknown> => {
    if (tool === "sandbox.fs") {
      return { op: spec.mode === "coder" ? "write" : "read" };
    }
    if (tool === "sandbox.devEnv") {
      return { op: "inspect" };
    }
    if (tool === "sandbox.worktree") {
      return { op: spec.mode === "read_only" ? "list" : "create" };
    }
    return {};
  };

  const disallowed: string[] = [];
  for (const tool of requested) {
    if (tool.startsWith("sandbox.") && !hasSandbox) {
      disallowed.push(tool);
      continue;
    }
    const allowed =
      isToolAllowedForWorker(tool, probeArgsFor(tool), spec.mode, depth) ||
      Boolean(readOnlyConnectorNames?.has(tool));
    if (!allowed) {
      disallowed.push(tool);
    }
  }

  if (disallowed.length === 0) {
    return { ok: true, disallowedTools: [] };
  }

  const allAllowedInCoder = disallowed.every(
    (t) =>
      (!t.startsWith("sandbox.") || hasSandbox) &&
      (isToolAllowedForWorker(t, probeArgsFor(t), "coder", depth) ||
        Boolean(readOnlyConnectorNames?.has(t))),
  );
  const suggestedMode: WorkerMode | "lead" = allAllowedInCoder ? "coder" : "lead";

  return {
    ok: false,
    disallowedTools: disallowed,
    suggestedMode,
    message: `Cannot dispatch "${spec.role}" in mode "${spec.mode}": required tool(s) [${disallowed.join(", ")}] are not permitted/available for that mode. ${
      suggestedMode === "lead"
        ? "External write/host-only tools must be executed by the Lead after the worker prepares and verifies the deliverable."
        : `Use mode "${suggestedMode}" (persistent owner) instead.`
    }`,
  };
}

function workerToolCatalog(mode: WorkerMode, depth: number, hasSandbox: boolean): string[] {
  const lines: string[] = [];
  if (hasSandbox) {
    lines.push(
      "- sandbox.status — Inspect sandbox runtimes & cloned repos | args: {}",
      ...(mode === "coder" || mode === "manager"
        ? [
            "- sandbox.repoSync — Shallow-clone or refresh remote repository branch via host auth into repos/<repo> | args: { owner: string, repo: string, branch?: string, dir?: string }",
          ]
        : []),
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
    "- work.getEvidence — Inspect recorded execution/check receipts and incremental verification freshness for an entity/work item (REUSE passing receipts at unchanged revisions instead of re-running commands) | args: { entityKey?: string, workItemId?: string, changedScopes?: string[] }",
    "- wiki.search / wiki.read / wiki.list — Query Company LLM Wiki | args: { query?: string, path?: string }",
    "- web.search / web.fetch — Public web docs & references | args: { query?: string, url?: string }",
    "- workspace.listFiles / workspace.readFile — Read crew workspace files | args: { path?: string }",
  );
  if (mode === "coder") {
    lines.push(
      "- workspace.writeFile — Write reusable code under software/ or scripts/ | args: { path: string, content: string }",
      "- program.register — Promote an audited software/*.py or scripts/*.py program into an independently executable $0-LLM FleetProgram pinned by SHA-256 versionHash | args: { path, description?, triggers, pinnedAllowedTools? }",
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

const WORKER_CATALOG_BUILTINS: readonly string[] = [
  "sandbox.status",
  "sandbox.repoSync",
  "sandbox.fs",
  "sandbox.exec",
  "sandbox.browser",
  "sandbox.devEnv",
  "sandbox.runCode",
  "sandbox.worktree",
  "program.register",
  "work.list",
  "work.upsert",
  "work.recordAttempt",
  "work.recordDelivery",
  "work.recordOutcome",
  "work.getEvidence",
  "backlog.list",
  "backlog.upsert",
  "backlog.recordOutcome",
  "fleet.delegate",
  "fleet.await",
  "fleet.extendTurns",
  "workspace.listFiles",
  "workspace.readFile",
  "workspace.writeFile",
  "agent.updateMemory",
  "wiki.list",
  "wiki.search",
  "wiki.read",
  "web.search",
  "web.fetch",
];

const WORKER_CORE_ALWAYS_ALLOWED = new Set([
  "work.list",
  "work.getEvidence",
  "agent.updateMemory",
  "fleet.extendTurns",
]);

export function buildWorkerToolCatalog(params: {
  readonly mode: WorkerMode;
  readonly depth: number;
  readonly isReplay: boolean;
  readonly hasSandbox: boolean;
  readonly readOnlyConnectorNames?: Iterable<string>;
  readonly explicitAllowlist?: readonly string[];
}): ReadonlySet<string> {
  const allowlist = params.explicitAllowlist ?? [];
  const passesAllowlist = (tool: string): boolean =>
    allowlist.length === 0 || WORKER_CORE_ALWAYS_ALLOWED.has(tool) || allowlist.includes(tool);
  const probeArgsFor = (tool: string): Record<string, unknown> => {
    if (tool === "sandbox.fs") {
      return { op: "read" };
    }
    if (tool === "sandbox.devEnv") {
      return { op: "inspect" };
    }
    if (tool === "sandbox.worktree") {
      return { op: "list" };
    }
    if (tool === "workspace.writeFile") {
      return { path: "agents/probe.md" };
    }
    return {};
  };

  const catalog = new Set<string>();
  for (const tool of WORKER_CATALOG_BUILTINS) {
    if (tool.startsWith("sandbox.") && !params.hasSandbox) {
      continue;
    }
    if ((tool === "web.search" || tool === "web.fetch") && params.isReplay) {
      continue;
    }
    if (
      passesAllowlist(tool) &&
      isToolAllowedForWorker(tool, probeArgsFor(tool), params.mode, params.depth)
    ) {
      catalog.add(tool);
    }
  }
  if (params.readOnlyConnectorNames) {
    for (const tool of params.readOnlyConnectorNames) {
      const clean = tool.trim();
      if (clean && passesAllowlist(clean)) {
        catalog.add(clean);
      }
    }
  }
  return catalog;
}

export function parseWorkerAction(raw: string): WorkerAction {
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
    const toolBlockers = parseToolBlockerClaims(obj.toolBlockers);
    const output = findings.length > 0 ? `${summary}\n${findings.join("\n")}` : summary;
    return {
      type: "final",
      ...(verdict ? { verdict } : {}),
      output,
      ...(toolBlockers ? { toolBlockers } : {}),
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
  const canUseWorkspaceDisk = !ctx.isReplay || Boolean(ctx.hasReplayWorkspace);
  const spawnSeq = preallocated?.spawnSeq ?? ctx.nextSeq();
  const workerId = preallocated?.workerId ?? `w_${depth}_${spawnSeq}`;
  const parentId = ctx.parentWorkerId ?? "lead";
  const maxSteps = ctx.isReplay
    ? Math.min(2, spec.maxSteps)
    : Math.max(1, Math.min(MAX_WORKER_STEPS, spec.maxSteps || DEFAULT_WORKER_STEPS));
  const modeInstructions: Record<WorkerMode, string> = {
    read_only:
      "You are a READ-ONLY investigator. Inspect real files, data, wiki pages, or docs directly with your tools, then return a compressed, exact report with concrete citations and zero filler. Never mutate files.",
    coder:
      "You are the PERSISTENT DELIVERABLE OWNER for this work item from end to end. Inspect current state, sync/refresh upstream sources if needed (e.g. sandbox.repoSync), implement the complete solution cleanly, run automated checks (reusing recorded passing checks at unchanged revisions), resolve any open verification findings directly when resumed, commit/prepare the final deliverable cleanly, and return exact modified paths, revision state, and verification evidence. Do not split your own deliverable into extra handoffs.",
    verify:
      'You are an INDEPENDENT VERIFIER in a fresh context window (incremental verification). You did NOT author the changes. First check Recorded Execution & Verification Evidence and Verification Freshness: reuse recorded passing checks whose revision matches the current state, and focus verification strictly on what changed or remains unverified. Verify guardrails, correctness, and zero bloat, then return strictly verdict "pass" or "fail" with concrete findings and `verifiedScopes` so the same owner can fix targeted issues if anything fails. Never edit files.',
    manager: `You are an OPTIONAL PARALLEL COORDINATOR (depth ${depth}) ONLY for multiple genuinely independent deliverables. NEVER delegate single-deliverable step chains (no separate author -> editor -> rebaser -> verifier micro-agents on one item). Assign at most ONE persistent owner per independent deliverable, reuse recorded check receipts instead of re-running completed checks, and synthesize final results cleanly.`,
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
    "OPERATING DISCIPLINE: (1) Follow Authoritative Operating Brief precedence — active human steering & learned Inbox rulings ALWAYS supersede conflicting older thresholds/notes in PLAN.md, MEMORY.md, KPI descriptions, or agents/*.md. (2) Inspect discovered SKILL.md files and preloaded Durable Work Queue state before starting; respect the anti-reopen gate on closed (`already_covered`/`rejected`/`delivered`/`completed`) items. (3) Audit existing prior art before building anything new and record `existingPriorArt` via `work.upsert`. (4) REUSE Recorded Execution Evidence: never re-run identical passing checks/tests on an unchanged revision — inspect recorded receipts (`work.getEvidence`) and only verify what changed. (5) For recurring data joins or checks, author reusable Python software under `software/` (`import horizon_rpc`) and run via `sandbox.runCode`.",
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
    'If you believe a tool blocked you, list it in toolBlockers with its exact receiptSeq (e.g. [{"tool":"sandbox.exec","receiptSeq":7}]); the host verifies every toolBlockers claim against your recorded receipts.',
  ].join("\n");

  const entityHistory =
    canUseWorkspaceDisk && spec.entityKey ? readEntityMemory(ctx.crewDir, spec.entityKey) : "";
  const agentCraftMemory =
    canUseWorkspaceDisk && spec.persistentAgent
      ? readAgentCraftMemory(ctx.crewDir, spec.persistentAgent)
      : "";
  const boundSkillBlocks = (spec.persistentAgent?.boundSkills ?? [])
    .map((skillPath) => {
      const hit = ctx.harnessFiles.find((f) => f.path === skillPath);
      return hit ? `### ${hit.path}\n${hit.content.slice(0, 1_500)}` : "";
    })
    .filter(Boolean);
  const existingOwnerState =
    canUseWorkspaceDisk && spec.entityKey && spec.mode !== "verify"
      ? readPersistentOwnerState(ctx.crewDir, spec.entityKey)
      : null;
  const ownerResumeBrief = existingOwnerState
    ? formatPersistentOwnerResumeBrief(existingOwnerState)
    : "";
  const evidenceDigest = canUseWorkspaceDisk
    ? formatEvidenceLedgerDigest(ctx.crewDir, spec.entityKey, 8)
    : "";
  const currentRevisionFingerprint = canUseWorkspaceDisk
    ? computeWorkspaceFingerprint(ctx.crewDir)
    : undefined;
  let verifierFreshnessNote = "";
  if (canUseWorkspaceDisk && spec.mode === "verify" && spec.entityKey) {
    const matchedItem = readBacklog(ctx.crewDir).find(
      (i) => i.id === spec.entityKey || i.entityKey === spec.entityKey,
    );
    if (matchedItem) {
      const freshness = evaluateVerificationFreshness(matchedItem.verificationReceipts, {
        ...(currentRevisionFingerprint ? { currentRevisionFingerprint } : {}),
        ...(spec.changedScopes ? { changedScopes: spec.changedScopes } : {}),
      });
      verifierFreshnessNote = `INCREMENTAL VERIFICATION FRESHNESS (${matchedItem.id}): status=${freshness.status} — ${freshness.reason}${
        freshness.reusableScopes.length > 0
          ? ` | Reusable valid scopes: ${freshness.reusableScopes.join(", ")}`
          : ""
      }${
        freshness.staleScopes.length > 0
          ? ` | Scopes needing re-verification: ${freshness.staleScopes.join(", ")}`
          : ""
      }`;
    }
  }

  // Capture ALL currently active steering nudges BEFORE seeding `workerSeenNudges`
  // so every worker inherits the complete Authoritative Operating Brief on Turn 1.
  const initialNudges = (ctx.getLiveNudges?.() ?? ctx.crew.nudges ?? [])
    .map((n) => n.trim())
    .filter(Boolean);

  // Re-read authoritative workspace state at delegation time so subagents spawned
  // mid-run inherit live plan, memory, and backlog updates instead of stale Turn-0 snapshots.
  const freshPlan = canUseWorkspaceDisk
    ? readCrewPlan(ctx.crewDir) || ctx.currentPlan
    : ctx.currentPlan;
  const freshMemory = canUseWorkspaceDisk
    ? readCrewMemory(ctx.crewDir) || ctx.currentMemory
    : ctx.currentMemory;
  const freshBacklogDigest = canUseWorkspaceDisk
    ? formatBacklogDigest(readBacklog(ctx.crewDir))
    : (ctx.backlogSummary ?? "");

  const authoritativeBrief = buildAuthoritativeCrewBrief({
    crew: ctx.crew,
    goalHeadline: ctx.goalHeadline,
    autonomyMode: crewMode(ctx.crew),
    nudges: initialNudges,
    ...(ctx.learnedRules ? { learnedRules: ctx.learnedRules } : {}),
    ...(freshBacklogDigest ? { backlogDigest: freshBacklogDigest } : {}),
    ...(ctx.repoSkills ? { repoSkills: ctx.repoSkills } : {}),
    currentPlan: freshPlan,
    currentMemory: freshMemory,
    ...(ctx.getLiveBudgetStatus ? { liveBudget: ctx.getLiveBudgetStatus() } : {}),
    maxContextChars: 8_000,
  });

  const messages: { role: string; content: string }[] = [
    { role: "system", content: systemPrompt },
    {
      role: "user",
      content: [
        authoritativeBrief,
        ...(agentCraftMemory
          ? [
              `Your Persistent Agent Craft Memory (${spec.persistentAgent?.memoryPath ?? "memory/agents"} — update via agent.updateMemory when learning durable patterns):\n${agentCraftMemory}`,
            ]
          : []),
        ...(boundSkillBlocks.length > 0
          ? [`Skills bound to ${spec.role}:\n${boundSkillBlocks.join("\n\n")}`]
          : []),
        ...(ownerResumeBrief ? [ownerResumeBrief] : []),
        ...(evidenceDigest ? [evidenceDigest] : []),
        ...(verifierFreshnessNote ? [verifierFreshnessNote] : []),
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
  let exitedMalformed = false;
  let blockerCorrectionUsed = false;
  let workerBlockerValidation: ToolBlockerValidationResult | null = null;
  let finalToolBlockers: readonly ToolBlockerClaim[] | undefined;
  const workerEvents: TraceEvent[] = [];
  const readOnlyConnectorNames =
    ctx.readOnlyConnectors?.names ??
    (ctx.readOnlyConnectors?.toolLines ?? [])
      .map((line) => /^-\s+([a-zA-Z0-9_.-]+)/.exec(line.trim())?.[1] ?? "")
      .filter(Boolean);
  const workerCatalog = buildWorkerToolCatalog({
    mode: spec.mode,
    depth,
    isReplay: ctx.isReplay,
    hasSandbox,
    readOnlyConnectorNames,
    ...(spec.persistentAgent?.allowedTools
      ? { explicitAllowlist: spec.persistentAgent.allowedTools }
      : {}),
  });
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
        expectJson: true,
        jsonSchema: WORKER_STEP_JSON_SCHEMA,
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
      if (!action.parseFailed && action.toolBlockers && action.toolBlockers.length > 0) {
        const validation = validateToolBlockerClaims({
          claims: action.toolBlockers,
          events: workerEvents,
          catalog: workerCatalog,
          workerId,
        });
        if (validation.unsupported) {
          const canCorrect =
            !blockerCorrectionUsed &&
            stepIdx + 1 < currentMaxSteps &&
            !ctx.isBudgetExhausted?.() &&
            (ctx.isReplay || !ctx.isCrewPaused?.());
          if (canCorrect) {
            blockerCorrectionUsed = true;
            messages.push({ role: "assistant", content: res.content.slice(0, 500) });
            messages.push({
              role: "user",
              content: formatToolBlockerCorrectionPrompt({
                validation,
                catalog: workerCatalog,
                events: workerEvents,
                workerId,
              }),
            });
            continue;
          }
          workerBlockerValidation = validation;
          finalToolBlockers = action.toolBlockers;
          completedWithFinal = false;
          finalVerdict = spec.mode === "verify" ? "fail" : action.verdict;
          finalOutput = `${summarizeUnsupportedToolBlockers(validation)}\n${action.output}`;
          break;
        }
        workerBlockerValidation = validation;
        finalToolBlockers = action.toolBlockers;
      } else {
        workerBlockerValidation = null;
        finalToolBlockers = undefined;
      }
      completedWithFinal = !action.parseFailed;
      exitedMalformed = Boolean(action.parseFailed);
      finalVerdict = action.parseFailed && spec.mode === "verify" ? "fail" : action.verdict;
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
      const explicitAllowlist = spec.persistentAgent?.allowedTools ?? [];
      const coreAlwaysAllowed =
        action.tool === "work.list" ||
        action.tool === "work.getEvidence" ||
        action.tool === "agent.updateMemory" ||
        action.tool === "fleet.extendTurns";
      const passesExplicitAllowlist =
        explicitAllowlist.length === 0 ||
        coreAlwaysAllowed ||
        explicitAllowlist.includes(action.tool);
      const isAllowed =
        passesExplicitAllowlist &&
        (isToolAllowedForWorker(action.tool, action.args, spec.mode, depth) ||
          Boolean(ctx.readOnlyConnectors?.has(action.tool)));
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
          ...(spec.entityKey ? { activeEntityKey: spec.entityKey } : {}),
          ...(spec.persistentAgent ? { activeAgentNode: spec.persistentAgent } : {}),
          activeActor: `${spec.role} (${spec.mode})`,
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
    const receiptSeq = ctx.nextSeq();
    const toolEvent: TraceEvent = {
      seq: receiptSeq,
      atMs: toolStartMs,
      kind: "tool_call",
      tool: action.tool,
      effect,
      scope: "service",
      args: { ...action.args, _worker: `${spec.role} (${spec.mode})`, _workerId: workerId },
      result: boundJsonValue(observation, 40, 4_000),
      durationMs: Math.max(0, toolEndMs - toolStartMs),
      provenance: [{ path: "/", kind: "recorded" }],
    };
    workerEvents.push(toolEvent);
    ctx.recordEvent(toolEvent);

    const remaining = currentMaxSteps - stepIdx - 1;
    const obsText = JSON.stringify(boundJsonValue(observation, 60, 10_000)).slice(0, 16_000);
    const cpObj =
      spec.mode === "manager" &&
      typeof observation === "object" &&
      observation !== null &&
      "_deliveryCheckpoint" in (observation as Record<string, unknown>)
        ? ((observation as Record<string, unknown>)._deliveryCheckpoint as { guidance?: string })
        : undefined;
    const deliveryReminder = cpObj?.guidance ? `\n[ACTION CHECKPOINT]: ${cpObj.guidance}` : "";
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
          ? `Tool result (${action.tool}, receipt #${receiptSeq}):\n${obsText}${childNotice}${deliveryReminder}\n\nFinal turn${activeTag}: return {"type":"final",...} now with your compressed deliverable.${extendHint}`
          : `Tool result (${action.tool}, receipt #${receiptSeq}):\n${obsText}${childNotice}${deliveryReminder}\n\n${remaining} step(s) left${activeTag}. Call the next tool or return {"type":"final",...}.`,
    });
  }

  if (scopedPool && scopedPool.activeHandles().length > 0) {
    await scopedPool.awaitWorkers({ mode: "all" });
  }

  const hasUnsupportedBlockers = Boolean(workerBlockerValidation?.unsupported);
  if (hasUnsupportedBlockers && workerBlockerValidation) {
    ctx.recordEvent({
      seq: ctx.nextSeq(),
      atMs: ctx.nowMs(),
      kind: "decision",
      plane: "agent",
      summary: `Worker "${spec.role}" (${workerId}): ${summarizeUnsupportedToolBlockers(workerBlockerValidation)}`,
      outcome: "Rejected unsupported tool blocker claims",
      toolBlockerVerdicts: workerBlockerValidation.verdicts,
    });
  }

  const hitStepLimit =
    !completedWithFinal &&
    !exitedMalformed &&
    !hasUnsupportedBlockers &&
    stepsUsed >= currentMaxSteps;
  if (!finalOutput) {
    finalOutput = `Completed ${stepsUsed}/${currentMaxSteps} step(s) (${toolCalls} tool call(s)) for "${spec.role}".`;
  }
  // An independent verifier that executed ZERO inspection/verification tools cannot claim "pass".
  if (spec.mode === "verify" && finalVerdict === "pass" && toolCalls === 0) {
    finalVerdict = "fail";
    finalOutput = `Verification rejected: verifier declared "pass" without executing any inspection/verification tool.\n${finalOutput}`;
  }
  const completionStatus: WorkerCompletionStatus = exitedMalformed
    ? "malformed"
    : hasUnsupportedBlockers || finalVerdict === "fail"
      ? "failed"
      : hitStepLimit
        ? "exhausted"
        : "completed";

  if (canUseWorkspaceDisk && spec.entityKey && !exitedMalformed && !hasUnsupportedBlockers) {
    const finishNow = ctx.nowMs();
    const stamp = new Date(finishNow).toISOString().slice(0, 19);
    const endRevisionFingerprint = computeWorkspaceFingerprint(ctx.crewDir);
    appendEntityMemory(
      ctx.crewDir,
      spec.entityKey,
      `### ${stamp} · ${spec.role} (${spec.mode}${finalVerdict ? ` · ${finalVerdict}` : ""})\n${finalOutput.slice(0, 3_600)}`,
    );
    // Persist owner continuity for end-to-end deliverable owners so future follow-ups or
    // verification failures resume this SAME owner with full working context.
    if (spec.mode === "coder" || spec.mode === "manager" || spec.mode === "read_only") {
      savePersistentOwnerCheckpoint(ctx.crewDir, {
        entityKey: spec.entityKey,
        ownerRole: spec.role,
        ownerMode: spec.mode,
        ...(spec.entityKey.startsWith("wi_") ? { workItemId: spec.entityKey } : {}),
        revisionFingerprint: endRevisionFingerprint,
        summary: finalOutput,
        clearVerificationFindings: spec.mode === "coder",
        nowMs: finishNow,
      });
    }
    // Runtime-enforced independent verification receipt tied to revisionFingerprint + scopes.
    if (spec.mode === "verify" && (finalVerdict === "pass" || finalVerdict === "fail")) {
      recordWorkVerification(
        ctx.crewDir,
        {
          id: spec.entityKey,
          verifier: spec.role,
          verdict: finalVerdict,
          summary: finalOutput.slice(0, 400),
          provenance: ctx.isReplay ? "replayed" : "recorded",
          revisionFingerprint: endRevisionFingerprint,
          ...(spec.changedScopes && spec.changedScopes.length > 0
            ? { verifiedScopes: spec.changedScopes }
            : {}),
        },
        finishNow,
      );
      recordOwnerVerificationFeedback(ctx.crewDir, {
        entityKey: spec.entityKey,
        verdict: finalVerdict,
        verifierRole: spec.role,
        findingsSummary: finalOutput,
        revisionFingerprint: endRevisionFingerprint,
        nowMs: finishNow,
      });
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
    status:
      completionStatus === "malformed" || completionStatus === "failed" ? "failed" : "completed",
    completionStatus,
    ...(finalVerdict ? { verdict: finalVerdict } : {}),
    stepsUsed,
    toolCalls,
    costUsd: Number(workerCostUsd.toFixed(4)),
    summary: finalOutput.slice(0, 2_400),
    ...(workerBlockerValidation && workerBlockerValidation.verdicts.length > 0
      ? { toolBlockerVerdicts: workerBlockerValidation.verdicts }
      : {}),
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
    completionStatus,
    ...(extensionsUsed > 0 ? { extensionsUsed } : {}),
    toolCalls,
    costUsd: Number(workerCostUsd.toFixed(4)),
    ...(spec.entityKey ? { entityKey: spec.entityKey } : {}),
    ...(finalVerdict ? { verdict: finalVerdict } : {}),
    ...(finalToolBlockers ? { toolBlockers: finalToolBlockers } : {}),
    ...(workerBlockerValidation && workerBlockerValidation.verdicts.length > 0
      ? { toolBlockerVerdicts: workerBlockerValidation.verdicts }
      : {}),
    ...(hasUnsupportedBlockers ? { unsupportedToolBlockers: true } : {}),
    output: finalOutput.slice(0, 6_000),
  };
}
