import { randomUUID } from "node:crypto";
import { type Crew, type HorizonWorkbenchState, crewMode } from "@horizon/core";
import {
  type CapabilityClaims,
  type ConnectedMcpServer,
  type HorizonProxyServer,
  type RpcToolDefinition,
  createHorizonProxyServer,
} from "@horizon/proxy";
import { evaluateWriteGuardrails } from "./guardrail-gate.js";
import { type OrgModelConfig, invokeOrgModel } from "./llm-adapter.js";
import { buildLiveConnectorTools, resolveScopedConnectorSecret } from "./runner-connectors.js";
import type { EncryptedHostVault } from "./vault.js";

export interface PreparedCodeModeSession {
  readonly runId: string;
  readonly proxyUrl: string;
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly allowedTools: readonly string[];
  readonly isPromotedScript: boolean;
  revoke(): void;
}

export interface CodeModeBridge {
  prepareRun(
    crew: Crew,
    input: {
      readonly relPath: string;
      readonly timeoutSec: number;
      /** Optional explicit permission pin for a version-hashed FleetProgram. */
      readonly pinnedAllowedTools?: readonly string[];
    },
  ): Promise<PreparedCodeModeSession>;
  isRunRevoked(runId: string): boolean;
  close(): Promise<void>;
}

export interface CodeModeBridgeOptions {
  readonly secretVault: EncryptedHostVault;
  readonly getState: () => HorizonWorkbenchState;
  readonly getMcpServers: (userId?: string) => readonly ConnectedMcpServer[];
  readonly getOrgModel: () => OrgModelConfig;
  readonly fetchImpl: typeof fetch;
  readonly allowLiveCli: boolean;
  readonly nowMs?: () => number;
}

interface ActiveCodeModeRun {
  readonly crew: Crew;
  readonly isPromotedScript: boolean;
  readonly toolsByName: ReadonlyMap<string, RpcToolDefinition>;
}

function isPromotedCrewScript(crew: Crew, state: HorizonWorkbenchState, relPath: string): boolean {
  const norm = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!norm.startsWith("scripts/") && !norm.startsWith("software/")) {
    return false;
  }
  if (crew.fleet?.scripts.some((s) => s.path === norm)) {
    return true;
  }
  return state.artifacts.some(
    (a) => a.crewId === crew.id && a.kind === "script" && a.path === norm,
  );
}

/**
 * Fail-closed loopback Code-Mode RPC bridge for `sandbox.runCode`:
 * - Lazily listens on `127.0.0.1:0` with a dedicated `HorizonProxyServer` shut down in `close()`.
 * - Issues short-lived Ed25519 capability JWTs scoped to the crew's connected connectors & teams.
 * - Ad-hoc / exploratory scripts receive strictly READ-ONLY tools (`effect === "read"`).
 * - Promoted `scripts/` (deterministic plane) may also invoke write tools ONLY when crew autonomy
 *   permits AND the synchronous Action Firewall (`evaluateWriteGuardrails`) approves; blocked or
 *   `propose`-tier writes are denied cleanly with `403 requires_inbox_approval`.
 * - Every run token is revoked immediately when `runCode` finishes.
 */
export function createCodeModeBridge(options: CodeModeBridgeOptions): CodeModeBridge {
  const activeRuns = new Map<string, ActiveCodeModeRun>();
  let proxyServer: HorizonProxyServer | null = null;
  let proxyUrlPromise: Promise<string> | null = null;

  function ensureProxy(): HorizonProxyServer {
    if (proxyServer) {
      return proxyServer;
    }
    proxyServer = createHorizonProxyServer({
      accessTtlSeconds: 120,
      ...(options.nowMs ? { nowMs: options.nowMs } : {}),
      credentials: {
        getServiceSecret: () => undefined,
        getPersonalSecret: (userId, connector) =>
          resolveScopedConnectorSecret(options.secretVault, connector, userId),
      },
      tools: [],
      resolveTool: (toolName: string, claims: CapabilityClaims) =>
        activeRuns.get(claims.runId)?.toolsByName.get(toolName),
      listTools: (claims: CapabilityClaims) => {
        const run = activeRuns.get(claims.runId);
        return run ? [...run.toolsByName.values()] : [];
      },
      resolveServiceSecret: (connector: string, claims: CapabilityClaims) => {
        const run = activeRuns.get(claims.runId);
        const secret = resolveScopedConnectorSecret(
          options.secretVault,
          connector,
          claims.userId ?? run?.crew.ownerId,
        );
        if (secret) {
          return secret;
        }
        // Public MCP servers without bearer tokens use the standard marker secret.
        if (run?.toolsByName) {
          for (const def of run.toolsByName.values()) {
            if (def.connector === connector && def.name.startsWith("mcp.")) {
              return "mcp_public";
            }
          }
        }
        return undefined;
      },
      authorizeToolCall: async ({ tool, claims, args }) => {
        const run = activeRuns.get(claims.runId);
        if (!run) {
          return {
            allowed: false,
            status: 403,
            code: "run_not_active",
            message: "Code-Mode run is no longer active.",
          };
        }
        if (tool.effect === "read") {
          return { allowed: true };
        }
        // Fail-closed: ad-hoc scripts can NEVER execute writes.
        if (!run.isPromotedScript) {
          return {
            allowed: false,
            status: 403,
            code: "write_not_allowed_for_adhoc_script",
            message: `Write tool "${tool.name}" is blocked for ad-hoc scripts; promote the script under scripts/ first.`,
          };
        }
        const mode = crewMode(run.crew);
        if (mode === "dry_run" || run.crew.autonomy === "shadow") {
          return {
            allowed: false,
            status: 403,
            code: "requires_inbox_approval",
            message: `Write tool "${tool.name}" is blocked while crew is in dry-run/shadow mode.`,
          };
        }
        if (run.crew.autonomy === "propose") {
          return {
            allowed: false,
            status: 403,
            code: "requires_inbox_approval",
            message: `Write tool "${tool.name}" requires human Inbox approval in propose mode.`,
          };
        }
        if (mode === "guarded") {
          const orgModel = options.getOrgModel();
          const apiKey =
            orgModel.mode === "api_key"
              ? options.secretVault.getNamed(`llm:${orgModel.provider}`)
              : undefined;
          const state = options.getState();
          const learnedRules = state.proceduralMemory
            .filter((r) => r.crewName === run.crew.name || r.scope === "shared-org")
            .map((r) => r.rule);
          const gate = await evaluateWriteGuardrails({
            crewName: run.crew.name,
            crewGoal: run.crew.goal?.headline ?? run.crew.summary,
            guardrails: run.crew.guardrails ?? [],
            ...(learnedRules.length > 0 ? { learnedRules } : {}),
            tool: tool.name,
            args,
            reason: `Promoted deterministic script invocation (${claims.runId})`,
            orgModel,
            ...(run.crew.modelTier ? { modelTier: run.crew.modelTier } : {}),
            ...(apiKey ? { apiKey } : {}),
            fetchImpl: options.fetchImpl,
            allowLiveCli: options.allowLiveCli,
          });
          if (gate.decision !== "allow") {
            return {
              allowed: false,
              status: 403,
              code: "requires_inbox_approval",
              message: `Action Firewall blocked write "${tool.name}": ${gate.trippedGuardrail ?? gate.reason}`,
            };
          }
        }
        return { allowed: true };
      },
      llmHandler: (req) => {
        const orgModel = options.getOrgModel();
        const apiKey =
          orgModel.mode === "api_key"
            ? options.secretVault.getNamed(`llm:${orgModel.provider}`)
            : undefined;
        return invokeOrgModel(orgModel, req, {
          ...(apiKey ? { apiKey } : {}),
          fetchImpl: options.fetchImpl,
          allowLiveCli: options.allowLiveCli,
        });
      },
    });
    return proxyServer;
  }

  async function ensureListening(): Promise<{
    readonly server: HorizonProxyServer;
    readonly url: string;
  }> {
    const server = ensureProxy();
    if (!proxyUrlPromise) {
      proxyUrlPromise = server.listen({ port: 0, host: "127.0.0.1" });
    }
    const url = await proxyUrlPromise;
    return { server, url };
  }

  return {
    async prepareRun(crew, input): Promise<PreparedCodeModeSession> {
      const { server, url } = await ensureListening();
      const state = options.getState();
      const promoted = isPromotedCrewScript(crew, state, input.relPath);
      const ownerId = crew.ownerId?.trim() || undefined;
      const resolvedTools = buildLiveConnectorTools({
        secretVault: options.secretVault,
        mcpServers: options.getMcpServers(ownerId),
        fetchImpl: options.fetchImpl,
        allowAskInbox: true,
        ...(ownerId ? { userId: ownerId } : {}),
      });

      const normPath = input.relPath.replace(/\\/g, "/").replace(/^\/+/, "");
      const registeredProgram = crew.fleet?.scripts.find((s) => s.path === normPath);
      const effectivePinnedTools =
        input.pinnedAllowedTools ?? registeredProgram?.pinnedAllowedTools;
      const pinnedSet = effectivePinnedTools ? new Set(effectivePinnedTools) : null;

      const toolsByName = new Map<string, RpcToolDefinition>();
      const allowedTools: string[] = [];
      const allowWritesInToken =
        promoted && crew.autonomy !== "shadow" && crewMode(crew) !== "dry_run";

      for (const [name, entry] of resolvedTools.entries()) {
        toolsByName.set(name, entry.def);
        // Never grant autonomous Code-Mode tokens to MCP tools explicitly configured as `ask_inbox`.
        if (entry.requireInboxApproval) {
          continue;
        }
        const permittedByEffect = entry.def.effect === "read" || allowWritesInToken;
        const permittedByPin = pinnedSet ? pinnedSet.has(name) : true;
        if (permittedByEffect && permittedByPin) {
          allowedTools.push(name);
        }
      }

      const runId = `cm_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      activeRuns.set(runId, {
        crew,
        isPromotedScript: promoted,
        toolsByName,
      });

      const ttlSeconds = Math.max(30, Math.min(300, Math.round(input.timeoutSec) + 30));
      const tokens = server.issueRunTokens({
        runId,
        crewId: crew.id,
        responsibilityId: crew.responsibilities[0]?.id ?? `${crew.id}/code-mode`,
        goalId: crew.goal?.kpiLabel ?? crew.id,
        authMode: ownerId ? "user-scoped" : "service-only",
        ...(ownerId ? { userId: ownerId } : {}),
        allowedTools,
        budgetCapUsd: crew.dailyBudgetUsd ?? 25,
        ttlSeconds,
      });

      let revoked = false;
      return {
        runId,
        proxyUrl: url,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        allowedTools,
        isPromotedScript: promoted,
        revoke() {
          if (revoked) {
            return;
          }
          revoked = true;
          server.revokeRun(runId);
          activeRuns.delete(runId);
        },
      };
    },

    isRunRevoked(runId: string): boolean {
      return proxyServer ? proxyServer.tokens.isRevoked(runId) : false;
    },

    async close(): Promise<void> {
      for (const runId of activeRuns.keys()) {
        proxyServer?.revokeRun(runId);
      }
      activeRuns.clear();
      proxyUrlPromise = null;
      if (proxyServer) {
        const srv = proxyServer;
        proxyServer = null;
        await srv.close();
      }
    },
  };
}
