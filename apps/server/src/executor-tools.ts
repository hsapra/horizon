import type { GoalSource } from "@horizon/core";
import {
  type ConnectionScope,
  invokeExecutorReadTool,
  lookupExecutorToolMetadata,
  normalizeExecutorToolPath,
} from "@horizon/proxy";
import { GoalConflict, type GoalTool } from "@horizon/runtime";
import type { RouteContext } from "./routes/context.js";
import { companyConnectorVaultKey, personalConnectorVaultKey } from "./runner-connectors.js";
import { roleFromLabel } from "./sessions.js";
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
  if (scope === "service") return companyConnectorVaultKey(connector);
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
  if (!args || typeof args !== "object" || Array.isArray(args)) return false;
  for (const key of Object.keys(args)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") return false;
  }
  try {
    return JSON.stringify(args).length <= 32_768;
  } catch {
    return false;
  }
}

export function checkGoalOwner(ctx: ExecutorToolContext, owner: string): void {
  const member = ctx.getState().orgMembers.find((m) => m.id === owner);
  if (!member || roleFromLabel(member.role) === "member") {
    throw new GoalConflict("Goal owner no longer has access.");
  }
}

export function executorGoalTools(
  ctx: ExecutorToolContext,
  owner: string,
  isPrivate: boolean,
  pinnedTools?: GoalSource["tools"],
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
    if (server.hasToken && !readMcpToken(ctx.secretVault, server.scope, server.id, owner)) continue;

    for (const tool of server.tools) {
      if (!tool.enabled || tool.effect !== "read") continue;
      const norm = normalizeExecutorToolPath(tool.name);
      if (!norm) continue;
      const goalToolName = `executor.${server.id}.${norm.appSlug}.${norm.toolName}`;
      const pinnedScope = pinnedTools?.find((t) => t.tool === goalToolName)?.scope;
      if (pinnedScope && pinnedScope !== server.scope) continue;
      if (seen.has(goalToolName)) continue;
      seen.add(goalToolName);

      const boundServerId = server.id;
      const boundScope = server.scope;
      const canonical = norm.canonical;
      tools.push({
        name: goalToolName,
        effect: "read",
        scope: boundScope,
        description: tool.description || `${server.name} · ${canonical}`,
        inputSchema: tool.inputSchema || "{}",
        validate: isValidExecutorInput,
        async execute(args) {
          checkGoalOwner(ctx, owner);
          if (!isPrivate && boundScope !== "service") {
            throw new GoalConflict("Executor tool scope is not allowed for this goal.");
          }
          const ownerId = boundScope === "personal" ? owner : undefined;
          const liveServer = getMcpServers(boundScope, ownerId).find(
            (s) => s.id === boundServerId && s.kind === "executor" && s.status === "connected",
          );
          if (!liveServer) {
            throw new GoalConflict("Executor connection is no longer connected.");
          }
          const liveTool = liveServer.tools.find((t) => t.name === canonical);
          if (!liveTool || !liveTool.enabled || liveTool.effect !== "read") {
            throw new GoalConflict("Executor tool is disabled.");
          }
          const liveToken = readMcpToken(ctx.secretVault, boundScope, boundServerId, owner);
          if (liveServer.hasToken && !liveToken) {
            throw new GoalConflict("Executor connection token is missing.");
          }
          const deadline = AbortSignal.timeout(15_000);
          const boundedFetch: typeof fetch = (url, init) =>
            ctx.fetchImpl(url, {
              ...init,
              signal: init?.signal ? AbortSignal.any([deadline, init.signal]) : deadline,
            });
          const liveMeta = await lookupExecutorToolMetadata({
            url: liveServer.url,
            ...(liveToken ? { token: liveToken } : {}),
            path: canonical,
            fetchImpl: boundedFetch,
          });
          if (!liveMeta || liveMeta.effect !== "read") {
            throw new GoalConflict("Executor tool is no longer confirmed read-only.");
          }
          return invokeExecutorReadTool({
            url: liveServer.url,
            ...(liveToken ? { token: liveToken } : {}),
            path: canonical,
            input: args,
            fetchImpl: boundedFetch,
          });
        },
      });
    }
  }
  return tools;
}
