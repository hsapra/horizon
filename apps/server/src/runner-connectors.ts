import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Crew, TraceEvent } from "@horizon/core";
import {
  type CapabilityClaims,
  type ConnectedMcpServer,
  DEFAULT_CONNECTOR_REGISTRY,
  type RpcToolDefinition,
  WriteRejectedError,
  createMcpProxyTools,
} from "@horizon/proxy";
import type { OutboxRecord, RuntimeStore } from "@horizon/runtime";
import { crewSlug } from "./daemon-helpers.js";
import { boundJsonValue } from "./llm-adapter.js";
import type { EncryptedHostVault } from "./vault.js";

/**
 * Resolves a connector credential strictly from the specified user's personal vault slot
 * (`personal:<userId>:<connectorId>`), except the org-level Slack bot. Fails closed (returns `undefined`) when no userId
 * is provided or when that user has not connected the connector.
 */
export function resolveScopedConnectorSecret(
  secretVault: EncryptedHostVault,
  connectorId: string,
  userId?: string,
): string | undefined {
  // Slack is the workspace bot app, not a person; every other connector acts as the user.
  if (connectorId === "slack") {
    return secretVault.getNamed("slack");
  }
  const cleanUserId = userId?.trim();
  if (!cleanUserId) {
    return undefined;
  }
  return secretVault.getNamed(`personal:${cleanUserId}:${connectorId}`);
}

export interface PendingToolWrite {
  readonly itemId: string;
  readonly idempotencyKey: string;
  readonly runId: string;
  readonly crewId: string;
  readonly tool: string;
  readonly args: Record<string, unknown>;
  readonly ownerId?: string;
}

export interface ExecutedWriteOutcome {
  readonly tool: string;
  readonly result: unknown;
  readonly alreadyExecuted: boolean;
}

export interface ResolvedToolEntry {
  readonly def: RpcToolDefinition;
  readonly requireInboxApproval: boolean;
}

export function buildLiveConnectorTools(params: {
  readonly secretVault: EncryptedHostVault;
  readonly mcpServers: readonly ConnectedMcpServer[];
  readonly fetchImpl: typeof fetch;
  readonly allowAskInbox?: boolean;
  readonly userId?: string;
}): Map<string, ResolvedToolEntry> {
  const map = new Map<string, ResolvedToolEntry>();
  for (const plugin of DEFAULT_CONNECTOR_REGISTRY.list()) {
    if (!resolveScopedConnectorSecret(params.secretVault, plugin.id, params.userId)) {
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
    if (
      server.secretId &&
      !resolveScopedConnectorSecret(params.secretVault, server.secretId, params.userId)
    ) {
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
      // ALWAYS preserve the per-tool `ask_inbox` requirement regardless of `allowAskInbox`:
      // `allowAskInbox` only exposes the tool definition so the runtime can intercept & queue
      // it into the human Inbox rather than silently bypassing the approval policy.
      map.set(def.name, {
        def,
        requireInboxApproval: askSet.has(rawName),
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
  userId?: string,
): CapabilityClaims {
  const cleanUserId = userId?.trim() || undefined;
  return {
    runId,
    crewId: crew?.id ?? crewId,
    responsibilityId: crew?.responsibilities[0]?.id ?? `${crewId}/resp-1`,
    goalId: crew?.goal?.kpiLabel ?? crewId,
    authMode: cleanUserId ? "user-scoped" : "service-only",
    ...(cleanUserId ? { userId: cleanUserId } : {}),
    allowedTools,
    budgetCapUsd: crew?.dailyBudgetUsd ?? 25,
    iat: nowSec,
    exp: nowSec + 300,
  };
}

export async function invokeLiveTool(params: {
  readonly def: RpcToolDefinition;
  readonly runId: string;
  readonly crew: Crew | undefined;
  readonly crewId: string;
  readonly args: Record<string, unknown>;
  readonly secretVault: EncryptedHostVault;
  readonly nowSec: number;
  readonly userId?: string;
  readonly write?: {
    readonly store: RuntimeStore;
    readonly idempotencyKey: string;
    readonly stepKey: string;
    readonly approved?: boolean;
    readonly nowMs: () => number;
  };
}): Promise<
  | { readonly ok: true; readonly result: unknown }
  | { readonly ok: false; readonly error: string; readonly status?: "uncertain_reconcile" }
> {
  const effectiveUserId = params.userId ?? params.crew?.ownerId;
  const secret =
    resolveScopedConnectorSecret(params.secretVault, params.def.connector, effectiveUserId) ??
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
    effectiveUserId,
  );
  const { write } = params;
  if (!write && params.def.effect !== "read") {
    return { ok: false, error: "missing_write_intent" };
  }
  let intent: OutboxRecord | undefined;
  if (write) {
    // Reserve synchronously before the first await. A crash after this point is ambiguous.
    const prior = write.store.getOutbox(write.idempotencyKey);
    const canDispatch = write.approved
      ? prior?.status === "awaiting_approval" && prior.runId === params.runId
      : !prior;
    if (!canDispatch) {
      return { ok: false, error: "Write is no longer available for dispatch." };
    }
    intent = {
      idempotencyKey: write.idempotencyKey,
      runId: params.runId,
      stepKey: write.stepKey,
      actionType: params.def.name,
      status: "pending",
      updatedAt: write.nowMs(),
    };
    write.store.saveOutbox(intent);
  }
  try {
    const raw = await params.def.handler({ claims, injectedSecret: secret, args: params.args });
    const result = write ? boundJsonValue(raw, 40, 6_000) : raw;
    if (write && intent) {
      write.store.saveOutbox({ ...intent, status: "sent", result, updatedAt: write.nowMs() });
    }
    return { ok: true, result };
  } catch (err) {
    if (write && intent) {
      if (!(err instanceof WriteRejectedError)) {
        const error = "Delivery unknown. Check the provider before attempting another write.";
        const status = "uncertain_reconcile";
        write.store.saveOutbox({ ...intent, status, error, updatedAt: write.nowMs() });
        return { ok: false, error, status };
      }
      write.store.saveOutbox({ ...intent, status: "awaiting_approval", updatedAt: write.nowMs() });
    }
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
 * Fallback PR file hydration for remote cloud sandboxes (Modal / E2B / Daytona / HTTP MicroVM)
 * where `repos/<repo>` lives inside the remote container rather than on Control Plane host disk.
 */
function containsTruncationMarker(text: string): boolean {
  return (
    text.includes("...[truncated") ||
    text.includes("... [truncated") ||
    /\[\d+\s+chars?\s+truncated\]/i.test(text) ||
    /… \(\d+ chars omitted\)/.test(text)
  );
}

export async function hydratePrFilesFromRemoteSandbox(
  crew: Crew,
  args: Record<string, unknown>,
  execInSandbox: (
    crew: Crew,
    input: {
      readonly command: string;
      readonly cwd?: string;
      readonly timeoutSec?: number;
      readonly maxStdoutChars?: number;
    },
  ) => Promise<{ readonly exitCode: number; readonly stdout: string }>,
): Promise<Record<string, unknown>> {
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
  const q = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
  const diffRes = await execInSandbox(crew, {
    command: `git diff --name-only --diff-filter=AM ${q(`${base}..${branch}`)} 2>/dev/null || git diff --name-only --diff-filter=AM ${q(`origin/${base}..${branch}`)} 2>/dev/null || true`,
    cwd: `repos/${repoName}`,
    timeoutSec: 15,
    maxStdoutChars: 64_000,
  }).catch(() => ({ exitCode: 1, stdout: "" }));
  const paths = diffRes.stdout
    .split(/\r?\n/)
    .map((p) => p.trim())
    .filter((p) => p && !p.includes(".."))
    .slice(0, MAX_HYDRATED_PR_FILES);
  if (paths.length === 0) {
    return args;
  }
  const files: { readonly path: string; readonly content: string }[] = [];
  for (const filePath of paths) {
    const showRes = await execInSandbox(crew, {
      command: `git show ${q(`${branch}:${filePath}`)}`,
      cwd: `repos/${repoName}`,
      timeoutSec: 15,
      maxStdoutChars: MAX_HYDRATED_FILE_BYTES + 4_096,
    }).catch(() => ({ exitCode: 1, stdout: "" }));
    if (showRes.exitCode !== 0 || showRes.stdout.includes("\u0000")) {
      continue;
    }
    if (
      containsTruncationMarker(showRes.stdout) ||
      Buffer.byteLength(showRes.stdout, "utf8") > MAX_HYDRATED_FILE_BYTES
    ) {
      return {
        ...args,
        _hydrationError: `Refused to publish truncated/oversized remote file "${filePath}" (${Buffer.byteLength(showRes.stdout, "utf8")} bytes). Export complete source cleanly before opening PR.`,
      };
    }
    files.push({ path: filePath, content: showRes.stdout });
  }
  return files.length > 0 ? { ...args, files } : args;
}

/**
 * Summarizes recorded verification evidence (all independent verify-worker verdicts from the
 * session plus recent top-level shell exits) so the Action Firewall evaluates precondition
 * guardrails against actual observed tool results without earlier verify passes getting
 * evicted by unrelated shell calls.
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
    if (
      (evt.tool === "fleet.delegate" || evt.tool === "fleet.await") &&
      evt.result &&
      typeof evt.result === "object"
    ) {
      const res = evt.result as { results?: unknown; completed?: unknown };
      const list = Array.isArray(res.results)
        ? res.results
        : Array.isArray(res.completed)
          ? res.completed
          : null;
      if (!list) {
        continue;
      }
      for (const item of list) {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          continue;
        }
        const w = item as Record<string, unknown>;
        const ranTools = typeof w.toolCalls !== "number" || w.toolCalls > 0;
        if (w.mode === "verify" && ranTools && (w.verdict === "pass" || w.verdict === "fail")) {
          const role = typeof w.role === "string" ? w.role : "verifier";
          const verdict = w.verdict;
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

export async function executeApprovedWrite(params: {
  readonly pending: PendingToolWrite;
  readonly crew: Crew;
  readonly store: RuntimeStore;
  readonly secretVault: EncryptedHostVault;
  readonly mcpServers: readonly ConnectedMcpServer[];
  readonly fetchImpl: typeof fetch;
  readonly nowMs: () => number;
}): Promise<ExecutedWriteOutcome> {
  const { pending, crew, store, nowMs } = params;
  const ownerId = crew.ownerId?.trim();
  if (!ownerId || pending.ownerId !== ownerId || pending.crewId !== crew.id) {
    throw new Error("The crew or owner has changed. Request a new approval.");
  }
  const existing = store.getOutbox(pending.idempotencyKey);
  if (existing?.status === "sent") {
    return { tool: pending.tool, result: existing.result, alreadyExecuted: true };
  }
  const tools = buildLiveConnectorTools({
    secretVault: params.secretVault,
    mcpServers: params.mcpServers,
    fetchImpl: params.fetchImpl,
    allowAskInbox: true,
    userId: ownerId,
  });
  const entry = tools.get(pending.tool);
  if (entry?.def.effect !== "write") {
    throw new Error(`Approved write tool "${pending.tool}" is not connected`);
  }
  // Use the exact files reviewed in the Inbox, even if the sandbox has since changed.
  const invoked = await invokeLiveTool({
    def: entry.def,
    runId: pending.runId,
    crew,
    crewId: crew.id,
    args: pending.args,
    secretVault: params.secretVault,
    nowSec: Math.floor(nowMs() / 1000),
    userId: ownerId,
    write: {
      store,
      idempotencyKey: pending.idempotencyKey,
      stepKey: pending.itemId,
      approved: true,
      nowMs,
    },
  });
  if (!invoked.ok) throw new Error(invoked.error);
  return { tool: pending.tool, result: invoked.result, alreadyExecuted: false };
}
