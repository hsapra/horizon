import {
  type ConnectionScope,
  invokeExecutorReadTool,
  lookupExecutorToolMetadata,
  normalizeExecutorToolPath,
} from "@horizon/proxy";
import { GoalConflict, type GoalTool } from "@horizon/runtime";
import type { RouteContext } from "./routes/context.js";
import { roleFromLabel } from "./routes/org.js";
import { companyConnectorVaultKey, personalConnectorVaultKey } from "./runner-connectors.js";
import type { EncryptedHostVault } from "./vault.js";

export type ExecutorToolContext = Pick<RouteContext, "getState" | "secretVault" | "fetchImpl"> &
  Partial<Pick<RouteContext, "getMcpServers">>;

export function mcpVaultKey(
  scope: ConnectionScope,
  serverId: string,
  ownerUserId?: string,
): string {
  const slug = serverId.replace(/[^a-zA-Z0-9_-]/g, "");
  if (!slug) return "";
  const connector = `mcp:${slug}`;
  if (scope === "service") {
    return companyConnectorVaultKey(connector);
  }
  const owner = ownerUserId?.trim() ?? "";
  return owner ? personalConnectorVaultKey(owner, connector) : "";
}

export function readMcpToken(
  secretVault: EncryptedHostVault,
  scope: ConnectionScope,
  serverId: string,
  ownerUserId?: string,
): string | undefined {
  const key = mcpVaultKey(scope, serverId, ownerUserId);
  return key ? secretVault.getNamed(key) : undefined;
}

function isValidExecutorInput(args: Record<string, unknown>): boolean {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return false;
  }
  for (const key of Object.keys(args)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      return false;
    }
  }
  try {
    return JSON.stringify(args).length <= 32_768;
  } catch {
    return false;
  }
}

function checkGoalOwner(ctx: ExecutorToolContext, owner: string): void {
  const member = ctx.getState().orgMembers.find((m) => m.id === owner);
  if (!member || roleFromLabel(member.role) === "member") {
    throw new GoalConflict("Goal owner no longer has access.");
  }
}

// Exposes enabled read-only Executor tools as ordinary GoalTools.
// Shared goals see company ("service") Executor connections only; private goals see
// owner personal connections first, then company. Every call rechecks owner, scope,
// enabled state, token, and live Executor read-only metadata before invoking `call`.
export function executorGoalTools(
  ctx: ExecutorToolContext,
  owner: string,
  isPrivate: boolean,
): GoalTool[] {
  const getMcpServers = ctx.getMcpServers;
  if (!getMcpServers) return [];
  const orderedServers = isPrivate
    ? [...getMcpServers("personal", owner), ...getMcpServers("service")]
    : getMcpServers("service");
  const tools: GoalTool[] = [];
  const seen = new Set<string>();

  for (const server of orderedServers) {
    if (server.kind !== "executor" || server.status !== "connected") continue;
    if (!isPrivate && server.scope !== "service") continue;
    if (server.scope === "personal" && server.ownerUserId !== owner) continue;
    const initialToken = readMcpToken(ctx.secretVault, server.scope, server.id, owner);
    if (server.hasToken && !initialToken) continue;

    for (const tool of server.tools) {
      if (!tool.enabled || tool.effect !== "read") continue;
      const norm = normalizeExecutorToolPath(tool.name);
      if (!norm) continue;
      const goalToolName = `executor.${norm.appSlug}.${norm.toolName}`;
      if (seen.has(goalToolName)) continue;
      seen.add(goalToolName);

      const boundServerId = server.id;
      const boundScope = server.scope;
      tools.push({
        name: goalToolName,
        effect: "read",
        scope: boundScope,
        description: tool.description || `${server.name} · ${norm.canonical}`,
        inputSchema: tool.inputSchema || "{}",
        validate: isValidExecutorInput,
        async execute(args) {
          checkGoalOwner(ctx, owner);
          if (!isPrivate && boundScope !== "service") {
            throw new GoalConflict("Executor tool scope is not allowed for this goal.");
          }
          const liveServers = getMcpServers(
            boundScope,
            boundScope === "personal" ? owner : undefined,
          );
          const liveServer = liveServers.find(
            (s) => s.id === boundServerId && s.kind === "executor" && s.status === "connected",
          );
          if (!liveServer) {
            throw new GoalConflict("Executor connection is no longer connected.");
          }
          const liveTool = liveServer.tools.find(
            (t) => normalizeExecutorToolPath(t.name)?.canonical === norm.canonical,
          );
          if (!liveTool || !liveTool.enabled || liveTool.effect !== "read") {
            throw new GoalConflict("Executor tool is disabled.");
          }
          const liveToken = readMcpToken(ctx.secretVault, boundScope, boundServerId, owner);
          if (liveServer.hasToken && !liveToken) {
            throw new GoalConflict("Executor connection token is missing.");
          }
          const boundedFetch: typeof fetch = (url, init) =>
            ctx.fetchImpl(url, { ...init, redirect: "error", signal: AbortSignal.timeout(15_000) });
          const liveMeta = await lookupExecutorToolMetadata({
            url: liveServer.url,
            ...(liveToken ? { token: liveToken } : {}),
            path: norm.canonical,
            fetchImpl: boundedFetch,
          });
          if (!liveMeta || liveMeta.effect !== "read") {
            throw new GoalConflict("Executor tool is no longer confirmed read-only.");
          }
          return invokeExecutorReadTool({
            url: liveServer.url,
            ...(liveToken ? { token: liveToken } : {}),
            path: norm.canonical,
            input: args,
            fetchImpl: boundedFetch,
          });
        },
      });
    }
  }
  return tools;
}
