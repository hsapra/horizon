import { execFileSync } from "node:child_process";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Crew, TraceEvent } from "@horizon/core";
import {
  type CapabilityClaims,
  type ConnectedMcpServer,
  DEFAULT_CONNECTOR_REGISTRY,
  type RpcToolDefinition,
  createMcpProxyTools,
} from "@horizon/proxy";
import type { PendingApprovalRecord, RuntimeStore } from "@horizon/runtime";
import { readBacklog } from "./crew-backlog.js";
import { crewSlug } from "./daemon-helpers.js";
import { teamSlug } from "./sessions.js";
import type { EncryptedHostVault } from "./vault.js";

/**
 * Resolves a connector credential strictly within a crew's authorized boundary:
 * 1. Matching team connector `team:<teamSlug>:<connectorId>` for teams in `teamIds`
 * 2. Fallback to org-wide service connector `<connectorId>`
 * Never accesses credentials belonging to teams outside `teamIds`.
 */
export function resolveScopedConnectorSecret(
  secretVault: EncryptedHostVault,
  connectorId: string,
  teamIds?: readonly string[],
): string | undefined {
  for (const team of teamIds ?? []) {
    const slug = teamSlug(team);
    if (!slug) {
      continue;
    }
    const teamSecret = secretVault.getNamed(`team:${slug}:${connectorId}`);
    if (teamSecret) {
      return teamSecret;
    }
  }
  return secretVault.getNamed(connectorId) ?? secretVault.getById(connectorId);
}

export interface PendingToolWrite {
  readonly itemId: string;
  readonly idempotencyKey: string;
  readonly runId: string;
  readonly crewId: string;
  readonly tool: string;
  readonly args: Record<string, unknown>;
  readonly createdAtMs: number;
  readonly payloadDigest?: string;
  readonly scope?: "service" | "personal";
  readonly scopedUserId?: string;
  readonly workItemId?: string;
  readonly workItemRevision?: number;
  readonly expiresAtMs?: number;
}

export interface ExecutedWriteOutcome {
  readonly tool: string;
  readonly result: unknown;
  readonly alreadyExecuted: boolean;
  readonly idempotencyKey?: string;
  readonly hostAttested?: boolean;
  readonly reconciled?: boolean;
  readonly workItemId?: string;
}

export type ReconcileWriteHook = (params: {
  readonly idempotencyKey: string;
  readonly tool: string;
  readonly args: Record<string, unknown>;
  readonly crewId: string;
}) => Promise<
  | { readonly found: true; readonly result: unknown; readonly externalReceiptId?: string }
  | { readonly found: false; readonly definitive?: boolean }
>;

export class ApprovalExecutionError extends Error {
  readonly httpStatus: number;
  readonly code: string;
  constructor(httpStatus: number, code: string, message: string) {
    super(message);
    this.name = "ApprovalExecutionError";
    this.httpStatus = httpStatus;
    this.code = code;
  }
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
}

const SECRET_ARG_KEY_RE =
  /^(api[_-]?key|token|secret|password|authorization|access[_-]?token|refresh[_-]?token|private[_-]?key)$/i;

/** Strips any accidental secret-named fields so credentials remain strictly inside EncryptedHostVault. */
export function sanitizeApprovalArgs(args: Record<string, unknown>): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (SECRET_ARG_KEY_RE.test(k)) {
      continue;
    }
    if (v && typeof v === "object" && !Array.isArray(v)) {
      clean[k] = sanitizeApprovalArgs(v as Record<string, unknown>);
    } else {
      clean[k] = v;
    }
  }
  return clean;
}

export function computeApprovalPayloadDigest(input: {
  readonly crewId: string;
  readonly tool: string;
  readonly args: Record<string, unknown>;
  readonly scope: "service" | "personal";
  readonly scopedUserId?: string;
  readonly workItemId?: string;
  readonly workItemRevision?: number;
}): string {
  return createHash("sha256")
    .update(
      stableJson({
        crewId: input.crewId,
        tool: input.tool,
        args: input.args,
        scope: input.scope,
        ...(input.scopedUserId ? { scopedUserId: input.scopedUserId } : {}),
        ...(input.workItemId ? { workItemId: input.workItemId } : {}),
        ...(input.workItemRevision !== undefined
          ? { workItemRevision: input.workItemRevision }
          : {}),
      }),
    )
    .digest("hex");
}

function getOrCreateApprovalMacKey(secretVault: EncryptedHostVault): string {
  const existing = secretVault.getNamed("host:approval_mac_key");
  if (existing) {
    return existing;
  }
  const created = randomBytes(32).toString("hex");
  secretVault.setNamed("host:approval_mac_key", created);
  return created;
}

export function computeApprovalIntegrityMac(
  secretVault: EncryptedHostVault,
  record: Omit<
    PendingApprovalRecord,
    "status" | "resolvedAtMs" | "resolvedByActorId" | "receipt" | "error" | "integrityMac"
  >,
): string {
  const key = getOrCreateApprovalMacKey(secretVault);
  const canonical = stableJson({
    itemId: record.itemId,
    idempotencyKey: record.idempotencyKey,
    runId: record.runId,
    crewId: record.crewId,
    tool: record.tool,
    payloadDigest: record.payloadDigest,
    requestedByActor: record.requestedByActor,
    ...(record.assignedApproverId ? { assignedApproverId: record.assignedApproverId } : {}),
    allowedRoles: [...record.allowedRoles],
    ...(record.allowedTeams ? { allowedTeams: [...record.allowedTeams] } : {}),
    scope: record.scope,
    ...(record.scopedUserId ? { scopedUserId: record.scopedUserId } : {}),
    ...(record.workItemId ? { workItemId: record.workItemId } : {}),
    ...(record.workItemRevision !== undefined ? { workItemRevision: record.workItemRevision } : {}),
    idempotent: record.idempotent,
    createdAtMs: record.createdAtMs,
    ...(record.expiresAtMs !== undefined ? { expiresAtMs: record.expiresAtMs } : {}),
  });
  return createHmac("sha256", key).update(canonical).digest("hex");
}

export function createPersistedApprovalRequest(params: {
  readonly store: RuntimeStore;
  readonly secretVault: EncryptedHostVault;
  readonly pendingWrites?: Map<string, PendingToolWrite>;
  readonly itemId: string;
  readonly idempotencyKey: string;
  readonly runId: string;
  readonly crewId: string;
  readonly tool: string;
  readonly args: Record<string, unknown>;
  readonly requestedByActor: string;
  readonly assignedApproverId?: string;
  readonly assignedApproverName?: string;
  readonly allowedRoles?: readonly ("admin" | "builder" | "member")[];
  readonly allowedTeams?: readonly string[];
  readonly scope?: "service" | "personal";
  readonly scopedUserId?: string;
  readonly workItemId?: string;
  readonly workItemRevision?: number;
  readonly idempotent?: boolean;
  readonly createdAtMs: number;
  readonly expiresAtMs?: number;
}): PendingApprovalRecord {
  const sanitizedArgs = sanitizeApprovalArgs(params.args);
  const scope = params.scope ?? "service";
  const payloadDigest = computeApprovalPayloadDigest({
    crewId: params.crewId,
    tool: params.tool,
    args: sanitizedArgs,
    scope,
    ...(params.scopedUserId ? { scopedUserId: params.scopedUserId } : {}),
    ...(params.workItemId ? { workItemId: params.workItemId } : {}),
    ...(params.workItemRevision !== undefined ? { workItemRevision: params.workItemRevision } : {}),
  });
  const baseRecord = {
    itemId: params.itemId,
    idempotencyKey: params.idempotencyKey,
    runId: params.runId,
    crewId: params.crewId,
    tool: params.tool,
    args: sanitizedArgs,
    payloadDigest,
    requestedByActor: params.requestedByActor,
    ...(params.assignedApproverId ? { assignedApproverId: params.assignedApproverId } : {}),
    ...(params.assignedApproverName ? { assignedApproverName: params.assignedApproverName } : {}),
    allowedRoles: params.allowedRoles ?? (["admin", "builder"] as const),
    ...(params.allowedTeams && params.allowedTeams.length > 0
      ? { allowedTeams: [...params.allowedTeams] }
      : {}),
    scope,
    ...(params.scopedUserId ? { scopedUserId: params.scopedUserId } : {}),
    ...(params.workItemId ? { workItemId: params.workItemId } : {}),
    ...(params.workItemRevision !== undefined ? { workItemRevision: params.workItemRevision } : {}),
    idempotent: params.idempotent ?? false,
    createdAtMs: params.createdAtMs,
    ...(params.expiresAtMs !== undefined ? { expiresAtMs: params.expiresAtMs } : {}),
  };
  const integrityMac = computeApprovalIntegrityMac(params.secretVault, baseRecord);
  const record: PendingApprovalRecord = {
    ...baseRecord,
    status: "open",
    integrityMac,
  };
  params.store.saveApprovalRequest(record);
  params.pendingWrites?.set(params.itemId, {
    itemId: record.itemId,
    idempotencyKey: record.idempotencyKey,
    runId: record.runId,
    crewId: record.crewId,
    tool: record.tool,
    args: record.args,
    createdAtMs: record.createdAtMs,
    payloadDigest: record.payloadDigest,
    scope: record.scope,
    ...(record.scopedUserId ? { scopedUserId: record.scopedUserId } : {}),
    ...(record.workItemId ? { workItemId: record.workItemId } : {}),
    ...(record.workItemRevision !== undefined ? { workItemRevision: record.workItemRevision } : {}),
    ...(record.expiresAtMs !== undefined ? { expiresAtMs: record.expiresAtMs } : {}),
  });
  return record;
}

/** Hydrates open/pending persisted approval requests into the in-memory index on server startup. */
export function hydratePendingWritesFromStore(
  store: RuntimeStore,
  pendingWrites: Map<string, PendingToolWrite>,
): void {
  for (const record of store.listApprovalRequests()) {
    if (
      record.status === "open" ||
      record.status === "executing" ||
      record.status === "uncertain_reconcile"
    ) {
      pendingWrites.set(record.itemId, {
        itemId: record.itemId,
        idempotencyKey: record.idempotencyKey,
        runId: record.runId,
        crewId: record.crewId,
        tool: record.tool,
        args: record.args,
        createdAtMs: record.createdAtMs,
        payloadDigest: record.payloadDigest,
        scope: record.scope,
        ...(record.scopedUserId ? { scopedUserId: record.scopedUserId } : {}),
        ...(record.workItemId ? { workItemId: record.workItemId } : {}),
        ...(record.workItemRevision !== undefined
          ? { workItemRevision: record.workItemRevision }
          : {}),
        ...(record.expiresAtMs !== undefined ? { expiresAtMs: record.expiresAtMs } : {}),
      });
    }
  }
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
  readonly teamIds?: readonly string[];
}): Map<string, ResolvedToolEntry> {
  const map = new Map<string, ResolvedToolEntry>();
  for (const plugin of DEFAULT_CONNECTOR_REGISTRY.list()) {
    if (!resolveScopedConnectorSecret(params.secretVault, plugin.id, params.teamIds)) {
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

export async function invokeLiveTool(params: {
  readonly def: RpcToolDefinition;
  readonly runId: string;
  readonly crew: Crew | undefined;
  readonly crewId: string;
  readonly args: Record<string, unknown>;
  readonly secretVault: EncryptedHostVault;
  readonly nowSec: number;
  readonly teamIds?: readonly string[];
}): Promise<
  { readonly ok: true; readonly result: unknown } | { readonly ok: false; readonly error: string }
> {
  const effectiveTeams = params.teamIds ?? params.crew?.access.sharedTeams;
  const secret =
    resolveScopedConnectorSecret(params.secretVault, params.def.connector, effectiveTeams) ??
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

const approvalExecutionLocks = new Map<string, Promise<unknown>>();

async function withApprovalLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = approvalExecutionLocks.get(lockKey) ?? Promise.resolve();
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => gate);
  approvalExecutionLocks.set(lockKey, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (approvalExecutionLocks.get(lockKey) === chained) {
      approvalExecutionLocks.delete(lockKey);
    }
  }
}

function isDefinitiveClientRejection(errorMessage: string): boolean {
  // Definitive 4xx HTTP rejection (400/401/403/404/409/422) means upstream rejected before mutating.
  return (
    /\b4(?:00|01|03|04|09|22)\b/.test(errorMessage) ||
    errorMessage.startsWith("missing_credential:")
  );
}

function extractReceiptId(result: unknown): string | undefined {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return undefined;
  }
  const r = result as Record<string, unknown>;
  for (const key of ["ts", "id", "messageId", "url", "number"]) {
    const v = r[key];
    if (typeof v === "string" && v.trim()) {
      return v.trim().slice(0, 160);
    }
    if (typeof v === "number" && Number.isFinite(v)) {
      return String(v);
    }
  }
  return undefined;
}

/**
 * Executes a persisted, integrity-protected guarded write tool ONCE (serialized and backed by
 * `RuntimeStore` outbox + reconciliation) after rechecking authority, scope, expiry, revision,
 * and payload digest.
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
  readonly requirePersistedPayload?: boolean;
  readonly expectedPayloadDigest?: string;
  readonly caller?: {
    readonly userId: string;
    readonly name: string;
    readonly role: "admin" | "builder" | "member";
    readonly teams?: readonly string[];
  };
  readonly reconcileWrite?: ReconcileWriteHook;
}): Promise<ExecutedWriteOutcome | null> {
  const initialRecord = params.store.getApprovalRequest(params.itemId);
  const initialMem = params.pendingWrites.get(params.itemId);
  const lockKey = initialRecord?.idempotencyKey ?? initialMem?.idempotencyKey ?? params.itemId;

  return withApprovalLock(lockKey, async () => {
    const persisted = params.store.getApprovalRequest(params.itemId);
    const mem = params.pendingWrites.get(params.itemId);

    if (!persisted && !mem) {
      if (params.requirePersistedPayload) {
        throw new ApprovalExecutionError(
          409,
          "missing_approval_payload",
          "Approval payload is missing for this historical request; generate a fresh proposal before approving.",
        );
      }
      return null;
    }

    const now = params.nowMs();
    let record: PendingApprovalRecord;
    if (persisted) {
      record = persisted;
    } else if (mem) {
      const sanitizedArgs = sanitizeApprovalArgs(mem.args);
      const scope = mem.scope ?? "service";
      record = {
        itemId: mem.itemId,
        idempotencyKey: mem.idempotencyKey,
        runId: mem.runId,
        crewId: mem.crewId,
        tool: mem.tool,
        args: sanitizedArgs,
        payloadDigest:
          mem.payloadDigest ??
          computeApprovalPayloadDigest({
            crewId: mem.crewId,
            tool: mem.tool,
            args: sanitizedArgs,
            scope,
            ...(mem.scopedUserId ? { scopedUserId: mem.scopedUserId } : {}),
            ...(mem.workItemId ? { workItemId: mem.workItemId } : {}),
            ...(mem.workItemRevision !== undefined
              ? { workItemRevision: mem.workItemRevision }
              : {}),
          }),
        requestedByActor: "crew",
        allowedRoles: ["admin", "builder"],
        scope,
        ...(mem.scopedUserId ? { scopedUserId: mem.scopedUserId } : {}),
        ...(mem.workItemId ? { workItemId: mem.workItemId } : {}),
        ...(mem.workItemRevision !== undefined ? { workItemRevision: mem.workItemRevision } : {}),
        idempotent: false,
        createdAtMs: mem.createdAtMs,
        ...(mem.expiresAtMs !== undefined ? { expiresAtMs: mem.expiresAtMs } : {}),
        status: "open",
      };
    } else {
      return null;
    }

    // 1. Check terminal rejection / revocation / expiry BEFORE authority or execution.
    if (record.status === "rejected") {
      throw new ApprovalExecutionError(
        409,
        "approval_rejected",
        "This approval request was previously denied and cannot be executed.",
      );
    }
    if (record.status === "revoked") {
      throw new ApprovalExecutionError(
        409,
        "approval_revoked",
        "This approval request was revoked and cannot be executed.",
      );
    }
    if (
      record.status === "expired" ||
      (record.expiresAtMs !== undefined && now > record.expiresAtMs)
    ) {
      if (persisted && persisted.status !== "expired") {
        params.store.updateApprovalStatus(params.itemId, {
          status: "expired",
          resolvedAtMs: now,
          error: "Approval scope expired",
        });
      }
      params.pendingWrites.delete(params.itemId);
      throw new ApprovalExecutionError(
        410,
        "approval_scope_expired",
        "Approval request scope has expired; generate a fresh proposal.",
      );
    }

    // 2. Verify payload digest + HMAC integrity tag (detects tampering on disk or mismatched proposal).
    const recomputedDigest = computeApprovalPayloadDigest({
      crewId: record.crewId,
      tool: record.tool,
      args: record.args,
      scope: record.scope,
      ...(record.scopedUserId ? { scopedUserId: record.scopedUserId } : {}),
      ...(record.workItemId ? { workItemId: record.workItemId } : {}),
      ...(record.workItemRevision !== undefined
        ? { workItemRevision: record.workItemRevision }
        : {}),
    });
    if (recomputedDigest !== record.payloadDigest) {
      throw new ApprovalExecutionError(
        409,
        "payload_digest_mismatch",
        "Persisted approval payload digest does not match immutable request payload.",
      );
    }
    if (params.expectedPayloadDigest && params.expectedPayloadDigest !== record.payloadDigest) {
      throw new ApprovalExecutionError(
        409,
        "payload_digest_mismatch",
        "Caller expected payload digest does not match persisted approval request.",
      );
    }
    if (record.integrityMac) {
      const expectedMac = computeApprovalIntegrityMac(params.secretVault, record);
      const a = Buffer.from(record.integrityMac, "hex");
      const b = Buffer.from(expectedMac, "hex");
      if (a.length !== b.length || !timingSafeEqual(a, b)) {
        throw new ApprovalExecutionError(
          409,
          "approval_integrity_failed",
          "Persisted approval integrity MAC verification failed; refusing execution.",
        );
      }
    }

    // 3. Recheck caller authority, personal/team scope, and actor binding at execution time.
    if (params.caller) {
      const { userId, role, teams } = params.caller;
      if (record.scope === "personal" && record.scopedUserId && userId !== record.scopedUserId) {
        throw new ApprovalExecutionError(
          403,
          "unauthorized_actor",
          "Personal-scoped approval can only be approved by the scoped user.",
        );
      }
      if (record.assignedApproverId && userId !== record.assignedApproverId && role !== "admin") {
        throw new ApprovalExecutionError(
          403,
          "unauthorized_actor",
          "Only the bound approver or an org admin may execute this approval.",
        );
      }
      const roleAllowed =
        record.allowedRoles.includes(role) ||
        (Boolean(record.assignedApproverId) && userId === record.assignedApproverId);
      if (!roleAllowed) {
        throw new ApprovalExecutionError(
          403,
          "unauthorized_actor",
          `Role "${role}" is not authorized to approve external write "${record.tool}".`,
        );
      }
      if (record.allowedTeams && record.allowedTeams.length > 0 && role !== "admin") {
        const callerTeams = new Set((teams ?? []).map(teamSlug).filter(Boolean));
        const hasTeam = record.allowedTeams.some((t) => callerTeams.has(teamSlug(t)));
        if (!hasTeam) {
          throw new ApprovalExecutionError(
            403,
            "unauthorized_team_scope",
            "Approver does not belong to an authorized team for this crew write.",
          );
        }
      }
    }

    // 4. Recheck bound WorkItem revision so stale approvals cannot execute after item mutated.
    if (record.workItemId && record.workItemRevision !== undefined && params.dataDir) {
      const crewDir = join(params.dataDir, "crews", crewSlug(record.crewId));
      const item = readBacklog(crewDir).find((w) => w.id === record.workItemId);
      if (item && item.revision !== record.workItemRevision) {
        throw new ApprovalExecutionError(
          409,
          "work_item_revision_changed",
          `Work item "${record.workItemId}" moved from rev ${record.workItemRevision} to rev ${item.revision}; generate a fresh approval for the updated revision.`,
        );
      }
    }

    // 5. Idempotency & crash-reconciliation check BEFORE calling external connector.
    const existingOutbox = params.store.getOutbox(record.idempotencyKey);
    if (record.status === "executed" || existingOutbox?.status === "sent") {
      params.pendingWrites.delete(params.itemId);
      const cachedResult = existingOutbox?.result ?? record.receipt;
      if (persisted && persisted.status !== "executed") {
        params.store.updateApprovalStatus(params.itemId, {
          status: "executed",
          resolvedAtMs: now,
          ...(params.caller?.userId ? { resolvedByActorId: params.caller.userId } : {}),
          receipt: cachedResult,
        });
      }
      return {
        tool: record.tool,
        result: cachedResult,
        alreadyExecuted: true,
        idempotencyKey: record.idempotencyKey,
        hostAttested: true,
        ...(record.workItemId ? { workItemId: record.workItemId } : {}),
      };
    }

    const hadMidFlightExecution =
      record.status === "executing" ||
      record.status === "uncertain_reconcile" ||
      existingOutbox?.status === "uncertain_reconcile" ||
      (existingOutbox?.status === "pending" && existingOutbox.executionStartedAtMs !== undefined);

    if (hadMidFlightExecution) {
      if (params.reconcileWrite) {
        const lookup = await params.reconcileWrite({
          idempotencyKey: record.idempotencyKey,
          tool: record.tool,
          args: record.args,
          crewId: record.crewId,
        });
        if (lookup.found) {
          const reconciledAt = params.nowMs();
          params.store.saveOutbox({
            idempotencyKey: record.idempotencyKey,
            runId: record.runId,
            stepKey: record.itemId,
            crewId: record.crewId,
            actionType: record.tool,
            idempotent: record.idempotent,
            status: "sent",
            hostAttested: true,
            payloadDigest: record.payloadDigest,
            ...(lookup.externalReceiptId ? { externalReceiptId: lookup.externalReceiptId } : {}),
            reconciledAtMs: reconciledAt,
            result: lookup.result,
            updatedAt: reconciledAt,
          });
          params.store.updateApprovalStatus(params.itemId, {
            status: "executed",
            resolvedAtMs: reconciledAt,
            ...(params.caller?.userId ? { resolvedByActorId: params.caller.userId } : {}),
            receipt: lookup.result,
          });
          params.pendingWrites.delete(params.itemId);
          return {
            tool: record.tool,
            result: lookup.result,
            alreadyExecuted: true,
            reconciled: true,
            idempotencyKey: record.idempotencyKey,
            hostAttested: true,
            ...(record.workItemId ? { workItemId: record.workItemId } : {}),
          };
        }
        if (!lookup.definitive && !record.idempotent) {
          const msg =
            "External outcome is uncertain after a prior interruption and lookup could not prove absence; refusing duplicate write.";
          params.store.saveOutbox({
            idempotencyKey: record.idempotencyKey,
            runId: record.runId,
            stepKey: record.itemId,
            crewId: record.crewId,
            actionType: record.tool,
            idempotent: record.idempotent,
            status: "uncertain_reconcile",
            payloadDigest: record.payloadDigest,
            error: msg,
            updatedAt: now,
          });
          params.store.updateApprovalStatus(params.itemId, {
            status: "uncertain_reconcile",
            error: msg,
          });
          throw new ApprovalExecutionError(409, "uncertain_external_outcome", msg);
        }
      } else if (!record.idempotent) {
        const msg =
          "Previous execution attempt interrupted before local receipt and external reconciliation lookup is unavailable; leaving visibly uncertain without retrying.";
        params.store.saveOutbox({
          idempotencyKey: record.idempotencyKey,
          runId: record.runId,
          stepKey: record.itemId,
          crewId: record.crewId,
          actionType: record.tool,
          idempotent: record.idempotent,
          status: "uncertain_reconcile",
          payloadDigest: record.payloadDigest,
          error: msg,
          updatedAt: now,
        });
        params.store.updateApprovalStatus(params.itemId, {
          status: "uncertain_reconcile",
          error: msg,
        });
        throw new ApprovalExecutionError(409, "uncertain_external_outcome", msg);
      }
    }

    // 6. Execute using the exact frozen approved payload (`record.args`) and vault credentials.
    const crewTeamIds = params.crew?.access.sharedTeams;
    const tools = buildLiveConnectorTools({
      secretVault: params.secretVault,
      mcpServers: params.mcpServers,
      fetchImpl: params.fetchImpl,
      allowAskInbox: true,
      ...(crewTeamIds ? { teamIds: crewTeamIds } : {}),
    });
    const entry = tools.get(record.tool);
    if (!entry) {
      throw new ApprovalExecutionError(
        422,
        "write_failed",
        `Approved write tool "${record.tool}" is not connected`,
      );
    }

    // Commit mid-flight intent BEFORE calling the external system so a crash before local receipt is detectable.
    const execStart = params.nowMs();
    params.store.updateApprovalStatus(params.itemId, { status: "executing" });
    params.store.saveOutbox({
      idempotencyKey: record.idempotencyKey,
      runId: record.runId,
      stepKey: record.itemId,
      crewId: record.crewId,
      actionType: record.tool,
      idempotent: record.idempotent,
      status: "pending",
      payloadDigest: record.payloadDigest,
      executionStartedAtMs: execStart,
      updatedAt: execStart,
    });

    const invoked = await invokeLiveTool({
      def: entry.def,
      runId: record.runId,
      crew: params.crew,
      crewId: record.crewId,
      args: record.args,
      secretVault: params.secretVault,
      nowSec: Math.floor(execStart / 1000),
      ...(crewTeamIds ? { teamIds: crewTeamIds } : {}),
    });

    if (!invoked.ok) {
      const failAt = params.nowMs();
      if (isDefinitiveClientRejection(invoked.error) || record.idempotent) {
        // Upstream definitively rejected without applying the write (or action is idempotent):
        // leave approval open for retry once corrected.
        params.store.saveOutbox({
          idempotencyKey: record.idempotencyKey,
          runId: record.runId,
          stepKey: record.itemId,
          crewId: record.crewId,
          actionType: record.tool,
          idempotent: record.idempotent,
          status: "retryable",
          payloadDigest: record.payloadDigest,
          error: invoked.error,
          updatedAt: failAt,
        });
        params.store.updateApprovalStatus(params.itemId, {
          status: "open",
          error: invoked.error,
        });
        throw new ApprovalExecutionError(422, "write_failed", invoked.error);
      }
      // Network/5xx/ambiguous failure: mark uncertain_reconcile so retry reconciles before resending.
      params.store.saveOutbox({
        idempotencyKey: record.idempotencyKey,
        runId: record.runId,
        stepKey: record.itemId,
        crewId: record.crewId,
        actionType: record.tool,
        idempotent: record.idempotent,
        status: "uncertain_reconcile",
        payloadDigest: record.payloadDigest,
        error: invoked.error,
        updatedAt: failAt,
      });
      params.store.updateApprovalStatus(params.itemId, {
        status: "uncertain_reconcile",
        error: invoked.error,
      });
      throw new ApprovalExecutionError(409, "uncertain_external_outcome", invoked.error);
    }

    const doneAt = params.nowMs();
    const externalReceiptId = extractReceiptId(invoked.result);
    params.store.saveOutbox({
      idempotencyKey: record.idempotencyKey,
      runId: record.runId,
      stepKey: record.itemId,
      crewId: record.crewId,
      actionType: record.tool,
      idempotent: record.idempotent,
      status: "sent",
      hostAttested: true,
      payloadDigest: record.payloadDigest,
      ...(externalReceiptId ? { externalReceiptId } : {}),
      executionStartedAtMs: execStart,
      result: invoked.result,
      updatedAt: doneAt,
    });
    params.store.updateApprovalStatus(params.itemId, {
      status: "executed",
      resolvedAtMs: doneAt,
      ...(params.caller?.userId ? { resolvedByActorId: params.caller.userId } : {}),
      receipt: invoked.result,
    });
    params.pendingWrites.delete(params.itemId);
    return {
      tool: record.tool,
      result: invoked.result,
      alreadyExecuted: false,
      idempotencyKey: record.idempotencyKey,
      hostAttested: true,
      ...(record.workItemId ? { workItemId: record.workItemId } : {}),
    };
  });
}
