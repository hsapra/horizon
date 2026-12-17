import {
  type AgentHarnessSpec,
  type PersistentAgentNode,
  crewMode,
  evaluateVerificationFreshness,
} from "@horizon/core";
import { DEFAULT_CONNECTOR_REGISTRY } from "@horizon/proxy";
import { formatBacklogDigest, readBacklog, recordWorkVerification } from "./crew-backlog.js";
import { buildAuthoritativeCrewBrief } from "./crew-policy.js";
import {
  beginReview,
  computeWorkspaceFingerprint,
  currentReviewRevision,
  formatEvidenceLedgerDigest,
} from "./evidence-ledger.js";
import { readAgentCraftMemory } from "./fleet-topology-store.js";
import { WORKER_STEP_JSON_SCHEMA, boundJsonValue, invokeOrgModel } from "./llm-adapter.js";
import {
  type ToolDescription,
  buildNativeTools,
  nativeToolInstructions,
  supportsNativeTools,
} from "./native-tools.js";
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
  builtInDescriptions,
  builtInToolCatalog,
  formatToolLine,
  hasToolRuntime,
  passesRosterAllowlist,
} from "./tool-descriptions.js";

export type WorkerMode = "read_only" | "coder" | "verify" | "manager";
export type WorkerCompletionStatus = "completed" | "malformed" | "exhausted" | "failed";

export const MAX_DELEGATION_DEPTH = 3;
export const MAX_PARALLEL_WORKERS = 4;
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
}

export interface BackgroundWorkerHandle {
  readonly workerId: string;
  readonly role: string;
  readonly mode: WorkerMode;
  readonly depth: number;
  readonly entityKey?: string;
}

export interface BackgroundWorkerPool {
  fork(): BackgroundWorkerPool;
  register(
    handle: BackgroundWorkerHandle,
    promise: Promise<DelegatedWorkerResult>,
  ): Promise<DelegatedWorkerResult>;
  drainCompleted(): readonly DelegatedWorkerResult[];
  activeHandles(scope?: "run"): readonly BackgroundWorkerHandle[];
  awaitWorkers(options?: {
    readonly mode?: "any" | "all";
    readonly workerIds?: readonly string[];
  }): Promise<{
    readonly completed: readonly DelegatedWorkerResult[];
    readonly active: readonly BackgroundWorkerHandle[];
  }>;
}

// Managers have private completion queues but share one run-wide concurrency limit.
export function createBackgroundWorkerPool(
  running = new Set<BackgroundWorkerHandle>(),
): BackgroundWorkerPool {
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

  const activeHandles = (scope?: "run"): readonly BackgroundWorkerHandle[] =>
    scope === "run" ? [...running] : [...active.values()].map((entry) => entry.handle);

  return {
    fork: () => createBackgroundWorkerPool(running),
    register(handle, promise) {
      running.add(handle);
      const tracked = promise
        .catch(
          (err): DelegatedWorkerResult => ({
            ...handle,
            tier: "specialist",
            model: "worker",
            stepsUsed: 0,
            completionStatus: "failed",
            toolCalls: 0,
            costUsd: 0,
            verdict: "fail",
            output: `Worker error: ${err instanceof Error ? err.message : String(err)}`,
          }),
        )
        .then((res) => {
          const tagged = { ...res, workerId: handle.workerId };
          running.delete(handle);
          active.delete(handle.workerId);
          completedQueue.push(tagged);
          return tagged;
        });
      active.set(handle.workerId, { handle, promise: tracked });
      return tracked;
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

// Discovery is name-level only. Dispatch additionally checks the actual operation and path.
function workerModeIncludes(tool: string, mode: WorkerMode, depth: number): boolean {
  if (
    tool === "sandbox.fs" ||
    tool === "sandbox.devEnv" ||
    tool === "sandbox.worktree" ||
    tool === "sandbox.status" ||
    tool === "work.list" ||
    tool === "work.upsert" ||
    tool === "work.recordAttempt" ||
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
  // Commands and scripts can mutate the workspace even when their tool effect is read.
  if (tool === "sandbox.exec" || tool === "sandbox.runCode") return mode !== "read_only";
  if (tool === "work.recordDelivery") return mode === "coder";
  if (tool === "sandbox.repoSync" || tool === "workspace.writeFile") {
    return mode === "coder" || mode === "manager";
  }
  if (tool === "program.register") {
    return mode === "coder";
  }
  if (tool === "sandbox.browser") {
    return mode === "verify" || mode === "coder";
  }
  if (tool === "fleet.extendTurns") {
    return true;
  }
  if (tool === "fleet.delegate" || tool === "fleet.await") {
    return mode === "manager" && depth < MAX_DELEGATION_DEPTH;
  }
  return false;
}

export function isToolAllowedForWorker(
  tool: string,
  args: Record<string, unknown>,
  mode: WorkerMode,
  depth: number,
): boolean {
  if (!workerModeIncludes(tool, mode, depth)) return false;
  if (tool === "sandbox.fs" && mode !== "coder") {
    return typeof args.op === "string" && READ_ONLY_SANDBOX_FS_OPS.has(args.op);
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
  if (tool === "sandbox.worktree" && mode === "read_only") {
    return args.op === "list";
  }
  if (tool === "workspace.writeFile" && mode === "manager") {
    const targetPath = typeof args.path === "string" ? args.path.trim().replace(/^\/+/, "") : "";
    return targetPath.startsWith("agents/");
  }
  return true;
}

/**
 * The primary route determines who receives work. It must not turn every
 * specialist into a coordinator. Resolve the same envelope for discovery
 * (no args) and dispatch (including the requested operation).
 */
export function fleetToolPolicy(
  agent: PersistentAgentNode | undefined,
  mode: WorkerMode | "coordinator" | undefined,
  depth: number,
  connectorEffect: (tool: string) => "read" | "write" | undefined,
) {
  const allows = (tool: string, args?: Record<string, unknown>): boolean => {
    if (!passesRosterAllowlist(tool, agent)) return false;
    if (!mode || mode === "coordinator") return true;
    // Replays include historical built-in calls in connector metadata. Their
    // recorded effect cannot override current operation-level permissions.
    const effect =
      Object.hasOwn(builtInDescriptions, tool) || tool.startsWith("backlog.")
        ? undefined
        : connectorEffect(tool);
    if (effect) {
      // Only the primary owner can submit writes to the host Action Firewall.
      return effect === "read" || (depth === 0 && mode === "coder");
    }
    return args === undefined
      ? workerModeIncludes(tool, mode, depth)
      : isToolAllowedForWorker(tool, args, mode, depth);
  };
  return {
    allows,
    catalog: (tools: readonly ToolDescription[]) =>
      tools
        .filter(({ name }) => allows(name))
        .map((tool) =>
          !mode || mode === "coordinator" ? tool : describeWorkerTool(tool, mode, depth),
        ),
  };
}

let cachedCanonicalToolIds: ReadonlySet<string> | null = null;
function getCanonicalToolIds(): ReadonlySet<string> {
  if (!cachedCanonicalToolIds) {
    const ids = new Set(Object.keys(builtInDescriptions));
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
  readonly spec: Pick<
    DelegatedWorkerSpec,
    "role" | "mode" | "task" | "requiredTools" | "persistentAgent"
  >;
  readonly depth: number;
  readonly hasSandbox: boolean;
  readonly hasRepoTools?: boolean;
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

  const allowed = (tool: string, mode: WorkerMode) =>
    hasToolRuntime(tool, hasSandbox, input.hasRepoTools) &&
    fleetToolPolicy(spec.persistentAgent, mode, depth, (name) =>
      readOnlyConnectorNames?.has(name) ? "read" : undefined,
    ).allows(tool);
  const disallowed = [...requested].filter((tool) => !allowed(tool, spec.mode));
  if (disallowed.length === 0) {
    return { ok: true, disallowedTools: [] };
  }

  const allAllowedInCoder = disallowed.every((tool) => allowed(tool, "coder"));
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

function describeWorkerTool(
  { name, description }: ToolDescription,
  mode: WorkerMode,
  depth: number,
): ToolDescription {
  if (name === "sandbox.fs" && mode !== "coder") {
    return {
      name,
      description:
        '(read-only) — list, read, or search files inside /workspace | args: { op: "list"|"read"|"search", path?: string, startLine?: number, endLine?: number, query?: string }',
    };
  }
  if (name === "sandbox.worktree" && mode === "read_only") {
    return {
      name,
      description: '(read-only) — List existing worktrees | args: { op: "list", repoDir: string }',
    };
  }
  if (name === "sandbox.devEnv") {
    return {
      name,
      description:
        mode === "coder"
          ? '— Inspect/bootstrap deps & synthetic data, start persistent local dev services, check status, and tail service/worker logs | args: { op: "inspect"|"bootstrap"|"start"|"status"|"logs", repoDir?: string, installBrowser?: boolean, runSeed?: boolean, services?: [{ id, name, command, cwd?, port?, healthUrl? }], serviceId?: string, tailLines?: number }'
          : mode === "read_only"
            ? '(read-only) — Inspect dev stack readiness, service status, or service logs | args: { op: "inspect"|"status"|"logs", repoDir?: string, serviceId?: string, tailLines?: number }'
            : '— Inspect dev stack readiness, check active services, tail service/worker logs, or discover/healthcheck full-stack PR preview environments | args: { op: "inspect"|"status"|"logs"|"preview", repoDir?: string, serviceId?: string, tailLines?: number, repo?: string, prNumber?: number, branch?: string }',
    };
  }
  if (name === "workspace.writeFile" && mode === "manager") {
    return {
      name,
      description:
        "(agents/* only) — Persist a reusable specialist blueprint under agents/<role>.md | args: { path: string, content: string }",
    };
  }
  if (name === "fleet.delegate") {
    return {
      name,
      description: `— Spawn 1-${MAX_PARALLEL_WORKERS} parallel child workers (subject to available slots across the run) (${depth + 1 < MAX_DELEGATION_DEPTH ? "manager, " : ""}read_only, coder, or verify; set async: true to run non-blocking) with optional entityKey continuity | args: { specialists: [{ role: string, mode?: "${depth + 1 < MAX_DELEGATION_DEPTH ? 'manager"|"read_only' : "read_only"}"|"coder"|"verify", tier?: "lead"|"specialist"|"fast", entityKey?: string, task: string, maxSteps?: number }], async?: boolean }`,
    };
  }
  if (name === "fleet.extendTurns" && depth > 0) {
    return {
      name,
      description:
        "— Request up to +6 extra turns (max 2 extensions, ceiling 28 steps) if you are actively making concrete progress toward your goal and need more steps to finish/verify (gated by live daily budget & progress) | args: { extraSteps: number, reason: string }",
    };
  }
  return { name, description };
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
  const policy = fleetToolPolicy(spec.persistentAgent, spec.mode, depth, (name) =>
    ctx.readOnlyConnectors?.has(name) ? "read" : undefined,
  );
  const catalog = policy.catalog([
    ...builtInToolCatalog(!ctx.isReplay && Boolean(ctx.sandboxManager), ctx.hasRepoTools ?? true),
    ...(ctx.readOnlyConnectors?.tools ?? []),
  ]);
  const nativeTools =
    !ctx.isReplay && supportsNativeTools(ctx.orgModel)
      ? buildNativeTools(catalog, WORKER_STEP_JSON_SCHEMA)
      : undefined;
  const offers = (name: string) => catalog.some((tool) => tool.name === name);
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
      "You are the PERSISTENT DELIVERABLE OWNER for this work item from end to end. Inspect current state, sync/refresh upstream sources if needed, implement the complete solution cleanly, run automated checks (reusing recorded passing checks at unchanged revisions), resolve any open verification findings directly when resumed, commit/prepare the final deliverable cleanly, and return exact modified paths, revision state, and verification evidence. Do not split your own deliverable into extra handoffs.",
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
    nativeTools
      ? nativeToolInstructions
      : "The host executes the listed tools. Reply with one raw JSON object per turn. Use workspace-relative paths (repos/<repo>, worktrees/<name>).",
    "Follow current human steering and Inbox decisions over older notes. Check prior work and reuse passing checks at the same revision. Use only tools offered to you. If a dependency is missing, report it once with the relevant evidence.",
    ...(spec.mode === "coder" && offers("sandbox.runCode")
      ? [
          "Reuse programs under software/ for recurring checks. Use horizon_rpc for authenticated calls.",
        ]
      : []),
    modeInstructions[spec.mode],
    ...(spec.mode === "verify" && ctx.verifierAgentSpec?.prompt
      ? [
          "",
          "Evolved Independent Verifier Gate Criteria (agents/verifier.md):",
          ctx.verifierAgentSpec.prompt.slice(0, 2_200),
        ]
      : []),
    ...(spec.mode === "verify" && evalHarnessPaths.length > 0
      ? [`Crew regression checks: ${evalHarnessPaths.join(", ")}`]
      : []),
    ...(offers("workspace.readFile") && playbookPaths.length > 0
      ? [
          `Available crew skills & routines (inspect via workspace.readFile when relevant): ${playbookPaths.slice(0, 8).join(", ")}`,
        ]
      : []),
    "",
    ...(nativeTools
      ? [
          `You have up to ${maxSteps} steps. Use paths relative to the workspace root (repos/<repo>, worktrees/<name>).`,
        ]
      : [
          `Available tools (max ${maxSteps} steps):`,
          ...catalog.map(formatToolLine),
          "",
          "Respond with strictly ONE JSON object per turn:",
          '- Tool call: {"type":"tool_call","tool":"<name>","args":{...},"reason":"short why"}',
          spec.mode === "verify"
            ? '- Final verdict: {"type":"final","verdict":"pass"|"fail","summary":"concise evidence","findings":["exact file:line or test result"]}'
            : '- Final deliverable: {"type":"final","summary":"compressed high-signal deliverable","findings":["exact file:line, diff, or verified fact"]}',
        ]),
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
  const review =
    spec.mode === "verify" && canUseWorkspaceDisk ? beginReview(ctx.crewDir) : undefined;
  let verifierFreshnessNote = "";
  if (canUseWorkspaceDisk && spec.mode === "verify" && spec.entityKey) {
    const matchedItem = readBacklog(ctx.crewDir).find(
      (i) => i.id === spec.entityKey || i.entityKey === spec.entityKey,
    );
    if (matchedItem) {
      const freshness = evaluateVerificationFreshness(matchedItem.verificationReceipts, {
        currentRevisionFingerprint: currentReviewRevision(
          ctx.crewDir,
          matchedItem.verificationReceipts.at(-1),
        ),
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
              `Your Persistent Agent Craft Memory (${spec.persistentAgent?.memoryPath ?? "memory/agents"}):\n${agentCraftMemory}`,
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
  const scopedPool = ctx.workerPool;

  ctx.recordEvent({
    seq: spawnSeq,
    atMs: ctx.nowMs(),
    kind: "worker_status",
    ...(spec.persistentAgent ? { agentId: spec.persistentAgent.id } : {}),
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
        ...(nativeTools ? { nativeTools } : { jsonSchema: WORKER_STEP_JSON_SCHEMA }),
      },
    );
    const turnEnd = ctx.nowMs();
    workerCostUsd += res.actualCostUsd;
    ctx.addCostUsd(res.actualCostUsd);
    ctx.recordEvent({
      seq: ctx.nextSeq(),
      atMs: turnStart,
      kind: "llm_turn",
      workerId,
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
          content: nativeTools
            ? nativeToolInstructions
            : 'FORMAT ERROR: Never emit XML <invoke> tags. Reply with strictly ONE raw JSON object: {"type":"tool_call","tool":"<name>","args":{...},"reason":"short why"} OR {"type":"final","summary":"...","findings":[...]}.',
        });
        continue;
      }
      completedWithFinal = !action.parseFailed;
      exitedMalformed = Boolean(action.parseFailed);
      finalVerdict = action.parseFailed && spec.mode === "verify" ? "fail" : action.verdict;
      finalOutput = action.parseFailed ? "Worker ended after malformed output." : action.output;
      break;
    }
    parseRetries = 0;

    messages.push({
      role: "assistant",
      content: nativeTools
        ? `Requested ${action.tool} with ${JSON.stringify(action.args)}. ${action.reason}`
        : res.content,
    });
    ctx.onProgress?.(`${spec.role} (${spec.mode}) · ${action.tool}`);

    const toolStartMs = ctx.nowMs();
    let observation: unknown;
    let effect: "read" | "write" = "read";
    const permitted = policy.allows(action.tool, action.args);
    if (permitted && action.tool === "fleet.extendTurns") {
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
      if (!permitted) {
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
          activeAgentNode: spec.persistentAgent,
          activeActor: `${spec.role} (${spec.mode})`,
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

    review?.inspect(action.tool, effect, observation);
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
      result: boundJsonValue(observation, 40, 4_000),
      durationMs: Math.max(0, toolEndMs - toolStartMs),
      provenance: [{ path: "/", kind: "recorded" }],
    });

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
      offers("fleet.extendTurns") &&
      extensionsUsed < MAX_WORKER_TURN_EXTENSIONS &&
      currentMaxSteps < MAX_WORKER_ADAPTIVE_STEPS;
    const extendHint = canExtend
      ? " Or call fleet.extendTurns if actively finishing an unmet goal step."
      : "";
    const finish = nativeTools ? "finish" : 'return {"type":"final",...}';
    messages.push({
      role: "user",
      content:
        remaining <= 1
          ? `Tool result for ${action.tool}:\n${obsText}${childNotice}${deliveryReminder}\n\nFinal turn${activeTag}: ${finish} now with your compressed deliverable.${extendHint}`
          : `Tool result for ${action.tool}:\n${obsText}${childNotice}${deliveryReminder}\n\n${remaining} step(s) left${activeTag}. Call the next tool or ${finish}.`,
    });
  }

  if (scopedPool && scopedPool.activeHandles().length > 0) {
    await scopedPool.awaitWorkers({ mode: "all" });
  }

  const hitStepLimit = !completedWithFinal && !exitedMalformed && stepsUsed >= currentMaxSteps;
  if (!finalOutput) {
    finalOutput = `Completed ${stepsUsed}/${currentMaxSteps} step(s) (${toolCalls} tool call(s)) for "${spec.role}".`;
  }
  const result = review?.finish();
  if (spec.mode === "verify" && completedWithFinal && !finalVerdict) {
    finalVerdict = "fail";
    finalOutput = "Verification rejected: no verdict returned.";
  }
  if (spec.mode === "verify" && finalVerdict === "pass" && (!toolCalls || result?.error)) {
    finalVerdict = "fail";
    finalOutput = `Verification rejected: ${result?.error ?? "No successful inspection."}`;
  }
  const completionStatus: WorkerCompletionStatus = exitedMalformed
    ? "malformed"
    : finalVerdict === "fail"
      ? "failed"
      : hitStepLimit
        ? "exhausted"
        : completedWithFinal
          ? "completed"
          : "failed";

  if (canUseWorkspaceDisk && spec.entityKey && completedWithFinal) {
    const finishNow = ctx.nowMs();
    const stamp = new Date(finishNow).toISOString().slice(0, 19);
    const endRevisionFingerprint =
      result?.revisionFingerprint ?? computeWorkspaceFingerprint(ctx.crewDir);
    appendEntityMemory(
      ctx.crewDir,
      spec.entityKey,
      `### ${stamp} · ${spec.role} (${spec.mode}${finalVerdict ? ` · ${finalVerdict}` : ""})\n${finalOutput.slice(0, 3_600)}`,
    );
    // Persist owner continuity for end-to-end deliverable owners so future follow-ups or
    // verification failures resume this SAME owner with full working context.
    if (
      spec.mode === "coder" ||
      spec.mode === "manager" ||
      (spec.mode === "read_only" && !readPersistentOwnerState(ctx.crewDir, spec.entityKey))
    ) {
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
          verifier: spec.persistentAgent?.id ?? spec.role,
          verdict: finalVerdict,
          summary: finalOutput.slice(0, 400),
          provenance: ctx.isReplay ? "replayed" : "recorded",
          revisionFingerprint: endRevisionFingerprint,
          ...(result?.verifiedScopes.length
            ? { verifiedScopes: result.verifiedScopes }
            : spec.changedScopes?.length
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
    ...(spec.persistentAgent ? { agentId: spec.persistentAgent.id } : {}),
    workerId,
    parentId,
    role: spec.role,
    mode: spec.mode,
    depth,
    model,
    status: completionStatus === "completed" ? "completed" : "failed",
    completionStatus,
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
    completionStatus,
    ...(extensionsUsed > 0 ? { extensionsUsed } : {}),
    toolCalls,
    costUsd: Number(workerCostUsd.toFixed(4)),
    ...(spec.entityKey ? { entityKey: spec.entityKey } : {}),
    ...(finalVerdict ? { verdict: finalVerdict } : {}),
    output: finalOutput.slice(0, 6_000),
  };
}
