import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { type Crew, type TraceEvent, toolResultFailed } from "@horizon/core";
import {
  type CapabilityClaims,
  type ConnectedMcpServer,
  ConnectorWriteRejected,
  DEFAULT_CONNECTOR_REGISTRY,
  type RpcToolDefinition,
  createMcpProxyTools,
} from "@horizon/proxy";
import { type OutboxReceipt, type RuntimeStore, priorOutboxReceipt } from "@horizon/runtime";
import { recordSentDelivery } from "./crew-backlog.js";
import { crewSlug } from "./daemon-helpers.js";
import { boundJsonValue } from "./llm-adapter.js";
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
  readonly workItemId?: string;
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
  | { readonly ok: true; readonly result: unknown }
  | { readonly ok: false; readonly error: string; readonly uncertain?: true }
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
    if (
      toolResultFailed(result) ||
      (result as { status?: string } | null)?.status === "paused_for_inbox"
    ) {
      // An MCP tool can report an error after a partial write. Only a preflight pause
      // proves the call never left this process.
      const paused = (result as { status?: string }).status === "paused_for_inbox";
      return {
        ok: false,
        ...(paused ? {} : { uncertain: true }),
        error: `${params.def.name}: ${paused ? "approval required" : "tool returned a failure"}`,
      };
    }
    return { ok: true, result };
  } catch (err) {
    return {
      ok: false,
      ...(err instanceof ConnectorWriteRejected ? {} : { uncertain: true }),
      error: (err instanceof Error ? err.message : String(err)).replaceAll(secret, "[redacted]"),
    };
  }
}

/** Claim synchronously before the first await, for both direct sends and Inbox approvals. */
export async function executeLiveWrite(
  params: Omit<Parameters<typeof invokeLiveTool>[0], "nowSec"> & {
    readonly store: RuntimeStore;
    readonly idempotencyKey: string;
    readonly stepKey: string;
    readonly nowMs: () => number;
  },
): Promise<OutboxReceipt> {
  const { store, idempotencyKey, stepKey, nowMs } = params;
  const prior = priorOutboxReceipt(store.getOutbox(idempotencyKey), false);
  if (prior) return prior;

  // A local dedupe key alone gives no retry guarantee at the destination.
  const intent = {
    idempotencyKey,
    runId: params.runId,
    stepKey,
    actionType: params.def.name,
    idempotent: false,
  };
  store.saveOutbox({ ...intent, status: "pending", updatedAt: nowMs() });
  const invoked = await invokeLiveTool({ ...params, nowSec: Math.floor(nowMs() / 1000) });
  const outcome = invoked.ok
    ? { status: "sent" as const, result: boundJsonValue(invoked.result, 40, 6_000) }
    : !invoked.uncertain
      ? { status: "retryable" as const, error: invoked.error }
      : {
          status: "uncertain_reconcile" as const,
          error: "Delivery could not be confirmed. Check the destination before retrying.",
        };
  store.saveOutbox({ ...intent, ...outcome, updatedAt: nowMs() });
  return { ...outcome, idempotencyKey, deduped: false };
}

const MAX_HYDRATED_PR_FILES = 25;
const MAX_HYDRATED_FILE_BYTES = 256_000;

const PR_DIFF = [
  "diff",
  "--raw",
  "-z",
  "--no-abbrev",
  "--no-renames",
  "--no-ext-diff",
  "--ignore-submodules=none",
  "--end-of-options",
];

function prSource(args: Record<string, unknown>) {
  if (
    typeof args._hydrationError === "string" ||
    (Array.isArray(args.files) && args.files.length > 0) ||
    (typeof args.path === "string" && typeof args.content === "string")
  )
    return;
  const repoName = typeof args.repo === "string" ? args.repo.split("/")[1]?.trim() : "";
  const branch = typeof args.branch === "string" ? args.branch.trim() : "";
  if (
    !repoName ||
    repoName === "." ||
    repoName === ".." ||
    !branch ||
    branch === "main" ||
    branch === "master"
  )
    return;
  const base = typeof args.base === "string" && args.base.trim() ? args.base.trim() : "main";
  return { repoName, branch, base };
}

// -z keeps paths exact. --no-renames exposes every rename as a deletion plus an
// addition, so a connector that can only upsert files cannot publish half of it.
function prChanges(diff: string | null) {
  if (diff === null || (diff && !diff.endsWith("\0")) || diff.includes("\uFFFD")) {
    return "Could not read the complete Git diff.";
  }
  const fields = diff.split("\0");
  fields.pop();
  if (fields.length > MAX_HYDRATED_PR_FILES * 2)
    return `PR exceeds the ${MAX_HYDRATED_PR_FILES}-file limit.`;
  const changes: { path: string; oid: string }[] = [];
  for (let i = 0; i < fields.length; i += 2) {
    const path = fields[i + 1];
    const match = /^:(\d{6}) (\d{6}) [a-f0-9]+ ([a-f0-9]{40}|[a-f0-9]{64}) ([AM])$/.exec(
      fields[i] ?? "",
    );
    const oid = match?.[3];
    if (
      !match ||
      !oid ||
      !path ||
      path !== path.trim() ||
      path.includes("..") ||
      /[?#%]/.test(path) ||
      !(
        (match[2] === "100644" && (match[1] === "000000" || match[1] === "100644")) ||
        (match[1] === "100755" && match[2] === "100755")
      )
    ) {
      return "Cannot export the complete diff. Only added or modified regular files with supported paths and modes can be published.";
    }
    changes.push({ path, oid });
  }
  return changes;
}

// Pin reads to the diff's blob IDs and verify the bytes. This also catches an
// apparently successful sandbox response with missing or silently clipped output.
function completeBlob(oid: string, content: string | null): content is string {
  if (typeof content !== "string" || content.includes("\0")) return false;
  const size = Buffer.byteLength(content);
  return (
    size <= MAX_HYDRATED_FILE_BYTES &&
    createHash(oid.length === 40 ? "sha1" : "sha256")
      .update(`blob ${size}\0`)
      .update(content)
      .digest("hex") === oid
  );
}

export function hydratePrFilesFromSandbox(
  dataDir: string,
  crewId: string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const source = prSource(args);
  if (!source) return args;
  const { repoName, base, branch } = source;
  const repoDir = join(dataDir, "crews", crewSlug(crewId), "repos", repoName);
  if (!existsSync(join(repoDir, ".git"))) return args;
  const runGit = (gitArgs: readonly string[]): string | null => {
    try {
      return execFileSync("git", [...gitArgs], {
        cwd: repoDir,
        encoding: "utf8",
        timeout: 10_000,
        maxBuffer: MAX_HYDRATED_FILE_BYTES,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      return null;
    }
  };
  // Fall back only when resolving the base, never after a failed or oversized diff.
  const localBase = runGit([
    "rev-parse",
    "--verify",
    "--quiet",
    "--end-of-options",
    `${base}^{commit}`,
  ]);
  const ref = localBase ? base : `origin/${base}`;
  const changes = prChanges(runGit([...PR_DIFF, `${ref}..${branch}`, "--"]));
  if (typeof changes === "string") return { ...args, _hydrationError: changes };
  const files = [];
  for (const { path, oid } of changes) {
    const content = runGit(["cat-file", "blob", oid]);
    if (!completeBlob(oid, content))
      return {
        ...args,
        _hydrationError: `Cannot export complete text for "${path}" within the file size limit.`,
      };
    files.push({ path, content });
  }
  return files.length ? { ...args, files } : args;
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
  ) => Promise<{ readonly exitCode: number; readonly stdout: string; readonly timedOut?: boolean }>,
): Promise<Record<string, unknown>> {
  const source = prSource(args);
  if (!source) return args;
  const { repoName, base, branch } = source;
  const q = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
  const cwd = `repos/${repoName}`;
  const diff = `git ${PR_DIFF.join(" ")}`;
  // Missing checkout or successful empty diff can mean an already pushed branch.
  // A failed command or missing end marker cannot establish that.
  const result = await execInSandbox(crew, {
    command: `if [ ! -e ${q(`${cwd}/.git`)} ]; then printf END; else
      cd ${q(cwd)} || exit 1
      if git rev-parse --verify --quiet --end-of-options ${q(`${base}^{commit}`)} >/dev/null; then
        ${diff} ${q(`${base}..${branch}`)} --
      else
        ${diff} ${q(`origin/${base}..${branch}`)} --
      fi && printf END
    fi`,
    timeoutSec: 15,
    maxStdoutChars: 64_000,
  }).catch(() => null);
  const changes = prChanges(
    result &&
      !result.timedOut &&
      result.exitCode === 0 &&
      result.stdout?.endsWith("END") &&
      !/\[truncated|\[\d+\s+chars?\s+truncated\]|… \(\d+ chars omitted\)/i.test(result.stdout)
      ? result.stdout.slice(0, -3)
      : null,
  );
  if (typeof changes === "string") return { ...args, _hydrationError: changes };
  const files = [];
  for (const { path, oid } of changes) {
    const blob = await execInSandbox(crew, {
      command: `git cat-file blob ${oid}`,
      cwd,
      timeoutSec: 15,
      maxStdoutChars: MAX_HYDRATED_FILE_BYTES + 4096,
    }).catch(() => null);
    if (!blob || blob.timedOut || blob.exitCode !== 0 || !completeBlob(oid, blob.stdout)) {
      return {
        ...args,
        _hydrationError: `Cannot export complete text for "${path}" within the file size limit.`,
      };
    }
    files.push({ path, content: blob.stdout });
  }
  return files.length ? { ...args, files } : args;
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
  const crewTeamIds = params.crew?.access.sharedTeams;
  const tools = buildLiveConnectorTools({
    secretVault: params.secretVault,
    mcpServers: params.mcpServers,
    fetchImpl: params.fetchImpl,
    allowAskInbox: true,
    ...(crewTeamIds ? { teamIds: crewTeamIds } : {}),
  });
  const entry = tools.get(pending.tool);
  if (!entry) {
    throw new Error(`Approved write tool "${pending.tool}" is not connected`);
  }
  const receipt = await executeLiveWrite({
    def: entry.def,
    runId: pending.runId,
    crew: params.crew,
    crewId: pending.crewId,
    args: pending.args,
    secretVault: params.secretVault,
    store: params.store,
    idempotencyKey: pending.idempotencyKey,
    stepKey: pending.itemId,
    nowMs: params.nowMs,
    ...(crewTeamIds ? { teamIds: crewTeamIds } : {}),
  });
  if (receipt.status !== "sent") {
    throw new Error(receipt.error);
  }
  if (pending.workItemId && params.dataDir) {
    recordSentDelivery(
      join(params.dataDir, "crews", crewSlug(pending.crewId)),
      pending.workItemId,
      pending.tool,
      pending.args,
      receipt.result,
      pending.idempotencyKey,
      params.nowMs(),
    );
  }
  if (params.pendingWrites.get(params.itemId) === pending) {
    params.pendingWrites.delete(params.itemId);
  }
  return { tool: pending.tool, result: receipt.result, alreadyExecuted: receipt.deduped };
}
