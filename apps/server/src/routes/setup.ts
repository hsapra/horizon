import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { hostname } from "node:os";
import {
  type HorizonWorkbenchState,
  type SandboxPool,
  type ToolScope,
  resolveTeamNames,
} from "@horizon/core";
import {
  type ConnectedMcpServer,
  DEFAULT_CONNECTOR_REGISTRY,
  MCP_PRESETS,
  type McpToolPermission,
  discoverMcpTools,
} from "@horizon/proxy";
import { detectLocalSandboxDriver, generateRemoteRunnerPairing } from "@horizon/sandbox";
import { testModelProvider, testOrgConnector } from "../doctor.js";
import {
  type ModelSelection,
  type OrgModelConfig,
  REASONING_EFFORTS,
  type ReasoningEffort,
} from "../llm-adapter.js";
import type { OrgConnectorId } from "../persistence.js";
import { companyConnectorVaultKey, personalConnectorVaultKey } from "../runner-connectors.js";
import { roleFromLabel } from "../sessions.js";
import { fetchSlackDirectory } from "../slack-bridge.js";
import {
  type RouteContext,
  readJson,
  requireRole,
  resolveScopedCaller,
  sendJson,
  toStringMap,
} from "./context.js";

export const SETUP_ADMIN_ID = "usr_admin";

function connectorVaultKey(connector: OrgConnectorId, scope: ToolScope, userId: string): string {
  return scope === "service"
    ? companyConnectorVaultKey(connector)
    : personalConnectorVaultKey(userId, connector);
}

function resolveConnectorRequest(
  ctx: RouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  body: Record<string, unknown>,
): {
  readonly connector: OrgConnectorId;
  readonly scope: ToolScope;
  readonly userId: string;
} | null {
  const plugin =
    typeof body.connector === "string" ? DEFAULT_CONNECTOR_REGISTRY.get(body.connector) : undefined;
  if (!plugin) {
    if (requireRole(ctx, req, res, ["admin", "builder", "member"])) {
      sendJson(res, 400, { error: "unsupported_connector" });
    }
    return null;
  }
  const connector: OrgConnectorId = plugin.id;
  const companyOnly = connector === "slack";
  const personalOnly = !companyOnly && connector !== "github";
  if ((companyOnly && body.scope === "personal") || (personalOnly && body.scope === "service")) {
    if (requireRole(ctx, req, res, ["admin", "builder", "member"])) {
      sendJson(res, 400, { error: "invalid_scope" });
    }
    return null;
  }
  const resolved = resolveScopedCaller(
    ctx,
    req,
    res,
    body.scope,
    companyOnly ? "service" : "personal",
  );
  return resolved ? { connector, ...resolved } : null;
}

function syncPersonalMemberConnector(
  ctx: RouteContext,
  userId: string,
  connector: OrgConnectorId,
  connected: boolean,
): void {
  const display = connector.charAt(0).toUpperCase() + connector.slice(1);
  const state = ctx.getState();
  const member = state.orgMembers.find((m) => m.id === userId);
  if (!member) {
    return;
  }
  const has = member.personalConnectors.some((c) => c.toLowerCase() === connector.toLowerCase());
  if (connected && !has) {
    ctx.setState({
      ...state,
      orgMembers: state.orgMembers.map((m) =>
        m.id === userId ? { ...m, personalConnectors: [...m.personalConnectors, display] } : m,
      ),
    });
  } else if (!connected && has) {
    ctx.setState({
      ...state,
      orgMembers: state.orgMembers.map((m) =>
        m.id === userId
          ? {
              ...m,
              personalConnectors: m.personalConnectors.filter(
                (c) => c.toLowerCase() !== connector.toLowerCase(),
              ),
            }
          : m,
      ),
    });
  }
}

export function buildCleanState(
  orgName: string,
  adminName: string,
  teams: readonly string[],
  hostUrl: string,
  localIsolation: string,
): HorizonWorkbenchState {
  const hostName = hostname();
  const localPoolId = "pool-local-host";
  return {
    orgName,
    hostAppliance: {
      name: hostName,
      hardware: `${process.platform} (${process.arch})`,
      daemonStatus: "healthy",
      uptime: "Active",
      idlePowerWatts: 0,
      tailscaleUrl: hostUrl,
    },
    crews: [],
    artifacts: [],
    metaProposals: [],
    sandboxPools: [
      {
        id: localPoolId,
        name: "Local Host Container",
        provider: "mac-mini-local",
        location: hostName,
        isolation: localIsolation,
        latencyLabel: "< 1ms",
        status: "online",
        capacityUsed: 0,
        capacityMax: 6,
        outboundOnly: false,
      },
    ],
    defaultSandboxPoolId: localPoolId,
    inbox: [],
    bootstrappingSources: [],
    knownUnknowns: [],
    refiningScenarios: [],
    busEvents: [],
    boundaryAudits: [],
    iorEntities: [],
    decisionLedger: [],
    proceduralMemory: [],
    workingNow: [],
    upcoming: [],
    threads: [],
    modelRoutes: [],
    orgMembers: [
      {
        id: SETUP_ADMIN_ID,
        name: adminName,
        role: "Org Admin",
        team: teams[0] ?? "Engineering",
        personalConnectors: [],
        subSessionPolicy: "Private sub-session",
      },
    ],
  };
}

function connectorStatusEntry(
  ctx: RouteContext,
  id: OrgConnectorId,
  scope: ToolScope,
  userId: string,
): { readonly connected: boolean; readonly account?: string } {
  const key = connectorVaultKey(id, scope, userId);
  const connected = Boolean(ctx.secretVault.getNamed(key));
  const account =
    scope === "service"
      ? ctx.getConnectorAccounts()[id]
      : ctx.getPersonalConnectorAccounts(userId)[id];
  return connected && account ? { connected, account } : { connected };
}

export async function handlePublicSetupRoutes(
  ctx: RouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  path: string,
  url?: URL,
): Promise<boolean> {
  if (method === "GET" && path === "/api/org") {
    sendJson(res, 200, ctx.getOrgMeta());
    return true;
  }

  if (method === "POST" && path === "/api/org/setup") {
    if (ctx.getOrgMeta().initialized) {
      sendJson(res, 409, { error: "already_initialized" });
      return true;
    }
    const body = await readJson(req);
    const orgName = typeof body.orgName === "string" ? body.orgName.trim() : "";
    const adminName = typeof body.adminName === "string" ? body.adminName.trim() : "";
    if (!orgName || !adminName) {
      sendJson(res, 400, { error: "org_and_admin_required" });
      return true;
    }
    let teams: readonly string[] = ["Engineering", "Product", "Sales", "Operations"];
    if (body.teams !== undefined) {
      if (!Array.isArray(body.teams) || body.teams.some((t) => typeof t !== "string")) {
        sendJson(res, 400, { error: "invalid_team", message: "Teams must be a list of names." });
        return true;
      }
      if (body.teams.length > 0) {
        const resolved = resolveTeamNames(body.teams as string[], []);
        if (!resolved.ok) {
          sendJson(res, 400, { error: resolved.error, message: resolved.message });
          return true;
        }
        teams = resolved.teams;
      }
    }
    ctx.setOrgMeta({ initialized: true, orgName, teams, adminName });
    const driver = ctx.skipCliProbes ? null : await detectLocalSandboxDriver();
    const localIsolation = driver
      ? `${driver.binary === "docker" ? "Docker OCI" : driver.kind} + Read-Only Rootfs`
      : "Local Host Sandbox";
    const cpUrl = ctx.getControlPlaneUrl();
    const nextState = buildCleanState(orgName, adminName, teams, cpUrl, localIsolation);
    ctx.setState(nextState);
    ctx.persist();

    const sessionToken = ctx.sessionStore.issue({
      userId: SETUP_ADMIN_ID,
      name: adminName,
      role: "admin",
      teams: [teams[0] ?? "Engineering"],
    });
    await ctx.bus.publish({
      topic: "org.initialized",
      sourcePrincipal: "user/admin",
      targetScope: "org",
      payload: { orgName, teams },
    });
    ctx.wiki.ensureSchema(orgName);
    sendJson(res, 200, { ok: true, orgName, sessionToken });
    return true;
  }

  if (method === "GET" && path === "/api/doctor") {
    const refresh = url?.searchParams.get("refresh") === "1";
    const report = await ctx.getDoctor(refresh);
    sendJson(res, 200, report);
    return true;
  }

  if (method === "GET" && path === "/api/sandboxes/providers") {
    sendJson(res, 200, { providers: ctx.sandboxRegistry.list() });
    return true;
  }

  const poolCfgMatch = /^\/api\/sandboxes\/pools\/([^/]+)\/config$/.exec(path);
  if (method === "GET" && poolCfgMatch?.[1]) {
    const poolId = decodeURIComponent(poolCfgMatch[1]);
    const pool = ctx.getState().sandboxPools.find((p) => p.id === poolId);
    if (!pool) {
      sendJson(res, 404, { error: "pool_not_found" });
      return true;
    }
    const providerId =
      pool.providerId ??
      (pool.provider === "horizond-remote"
        ? "remote-runner"
        : pool.provider === "mac-mini-local"
          ? "local-container"
          : pool.provider);
    const plugin = ctx.sandboxRegistry.get(providerId);
    const config = ctx.getSandboxPoolConfig(pool.id, providerId);
    const savedSecrets: Record<string, boolean> = {};
    for (const field of plugin?.manifest.configFields ?? []) {
      if (field.type === "secret") {
        savedSecrets[field.key] = Boolean(
          ctx.secretVault.getNamed(`sandbox:${pool.id}:${field.key}`) ??
            ctx.secretVault.getNamed(`sandbox:${providerId}:${field.key}`) ??
            (field.key === "apiKey" || field.key === "tokenSecret"
              ? ctx.secretVault.getNamed(`sandbox:${providerId}`)
              : undefined),
        );
      }
    }
    sendJson(res, 200, { poolId: pool.id, providerId, config, savedSecrets });
    return true;
  }

  if (method === "GET" && path === "/api/connectors/status") {
    const caller = requireRole(ctx, req, res, ["admin", "builder", "member"]);
    if (!caller) {
      return true;
    }
    const connected = Object.fromEntries(
      DEFAULT_CONNECTOR_REGISTRY.ids().map((id) => [
        id,
        connectorStatusEntry(ctx, id, id === "slack" ? "service" : "personal", caller.userId),
      ]),
    );
    sendJson(res, 200, {
      userId: caller.userId,
      connected,
      service: { github: connectorStatusEntry(ctx, "github", "service", caller.userId) },
    });
    return true;
  }

  if (method === "GET" && path === "/api/mcp/servers") {
    const caller = requireRole(ctx, req, res, ["admin", "builder", "member"]);
    if (!caller) {
      return true;
    }
    sendJson(res, 200, { presets: MCP_PRESETS, servers: ctx.getMcpServers(caller.userId) });
    return true;
  }

  if (method === "GET" && path === "/api/models/status") {
    sendJson(res, 200, {
      orgModel: ctx.getOrgModel(),
      savedApiKeys: {
        anthropic: Boolean(ctx.secretVault.getNamed("llm:anthropic")),
        openai: Boolean(ctx.secretVault.getNamed("llm:openai")),
        gemini: Boolean(ctx.secretVault.getNamed("llm:gemini")),
        openrouter: Boolean(ctx.secretVault.getNamed("llm:openrouter")),
      },
    });
    return true;
  }

  return false;
}

export async function handleMutatingSetupRoutes(
  ctx: RouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  path: string,
): Promise<boolean> {
  if (method === "POST" && path === "/api/sandboxes/test") {
    if (!requireRole(ctx, req, res, ["admin"])) {
      return true;
    }
    const body = await readJson(req);
    const providerId = typeof body.providerId === "string" ? body.providerId : "";
    const poolId = typeof body.poolId === "string" ? body.poolId.trim() : "";
    const plugin = ctx.sandboxRegistry.get(providerId);
    if (!plugin) {
      sendJson(res, 404, { error: "unknown_provider" });
      return true;
    }
    const submitted = toStringMap(body.config);
    const merged: Record<string, string> = {
      ...(poolId ? ctx.getSandboxPoolConfig(poolId, providerId) : {}),
      ...submitted,
    };
    for (const field of plugin.manifest.configFields) {
      if (field.type === "secret" && !merged[field.key]?.trim()) {
        const saved =
          (poolId ? ctx.secretVault.getNamed(`sandbox:${poolId}:${field.key}`) : undefined) ??
          ctx.secretVault.getNamed(`sandbox:${providerId}:${field.key}`) ??
          (field.key === "apiKey" || field.key === "tokenSecret"
            ? ctx.secretVault.getNamed(`sandbox:${providerId}`)
            : undefined);
        if (saved) {
          merged[field.key] = saved;
        }
      }
    }
    const health = await plugin.healthCheck(merged);
    sendJson(res, 200, health);
    return true;
  }

  if (method === "POST" && path === "/api/sandboxes/pairing") {
    if (!requireRole(ctx, req, res, ["admin"])) {
      return true;
    }
    const body = await readJson(req);
    const cpUrl =
      typeof body.controlPlaneUrl === "string" && body.controlPlaneUrl.trim()
        ? body.controlPlaneUrl.trim()
        : ctx.getControlPlaneUrl();
    sendJson(res, 200, generateRemoteRunnerPairing(cpUrl));
    return true;
  }

  if (method === "POST" && path === "/api/settings/default-sandbox") {
    if (!requireRole(ctx, req, res, ["admin"])) {
      return true;
    }
    const body = await readJson(req);
    const poolId = typeof body.poolId === "string" ? body.poolId : "";
    const state = ctx.getState();
    if (!poolId || !state.sandboxPools.some((p) => p.id === poolId)) {
      sendJson(res, 404, { error: "pool_not_found" });
      return true;
    }
    ctx.setState({ ...state, defaultSandboxPoolId: poolId });
    ctx.persist();
    sendJson(res, 200, { ok: true, defaultSandboxPoolId: poolId });
    return true;
  }

  if (method === "POST" && path === "/api/sandboxes/pools") {
    if (!requireRole(ctx, req, res, ["admin"])) {
      return true;
    }
    const body = await readJson(req);
    const providerId = typeof body.providerId === "string" ? body.providerId : "";
    const plugin = ctx.sandboxRegistry.get(providerId);
    if (!plugin) {
      sendJson(res, 404, { error: "unknown_provider" });
      return true;
    }
    const config = toStringMap(body.config);
    const errors = plugin.validateConfig(config);
    if (errors.length > 0) {
      sendJson(res, 400, { error: "invalid_config", detail: errors.join("; ") });
      return true;
    }
    const poolId = `sb_${providerId}_${randomBytes(3).toString("hex")}`;
    const secretKeys = new Set(
      plugin.manifest.configFields.filter((f) => f.type === "secret").map((f) => f.key),
    );
    const nonSecretConfig: Record<string, string> = {};
    for (const [key, rawVal] of Object.entries(config)) {
      const val = rawVal.trim();
      if (!val) {
        continue;
      }
      if (secretKeys.has(key) || key === "apiKey" || key === "tokenSecret") {
        ctx.secretVault.setNamed(`sandbox:${poolId}:${key}`, val);
        ctx.secretVault.setNamed(`sandbox:${providerId}:${key}`, val);
        if (key === "apiKey" || key === "tokenSecret") {
          ctx.secretVault.setNamed(`sandbox:${providerId}`, val);
        }
      } else {
        nonSecretConfig[key] = val;
      }
    }
    ctx.setSandboxPoolConfig(poolId, nonSecretConfig);
    const name =
      typeof body.name === "string" && body.name.trim()
        ? body.name.trim()
        : plugin.manifest.displayName;
    const maxMachines =
      typeof body.maxMachines === "number" && body.maxMachines > 0 ? body.maxMachines : 16;
    const providerKey: SandboxPool["provider"] =
      providerId === "e2b" ||
      providerId === "modal" ||
      providerId === "daytona" ||
      providerId === "http-microvm"
        ? providerId
        : providerId === "remote-runner"
          ? "horizond-remote"
          : "mac-mini-local";
    const locationLabel = config.baseUrl?.trim()
      ? new URL(config.baseUrl.trim()).hostname
      : [config.region?.trim(), config.gpu?.trim(), config.appName?.trim()]
          .filter(Boolean)
          .join(" · ") || plugin.manifest.displayName;
    const pool: SandboxPool = {
      id: poolId,
      name,
      provider: providerKey,
      providerId,
      location: locationLabel,
      isolation:
        plugin.manifest.isolation === "microvm"
          ? "MicroVM"
          : plugin.manifest.isolation === "remote-host"
            ? "Outbound Remote Runner"
            : "Container",
      latencyLabel: plugin.manifest.outboundOnly ? "Outbound" : "Cloud",
      status: "online",
      capacityUsed: 0,
      capacityMax: maxMachines,
      outboundOnly: plugin.manifest.outboundOnly,
    };
    const state = ctx.getState();
    ctx.setState({ ...state, sandboxPools: [...state.sandboxPools, pool] });
    ctx.persist();
    sendJson(res, 201, { ok: true, pool });
    return true;
  }

  const patchPoolMatch = /^\/api\/sandboxes\/pools\/([^/]+)$/.exec(path);
  if (method === "PATCH" && patchPoolMatch?.[1]) {
    if (!requireRole(ctx, req, res, ["admin"])) {
      return true;
    }
    const poolId = decodeURIComponent(patchPoolMatch[1]);
    const state = ctx.getState();
    const existing = state.sandboxPools.find((p) => p.id === poolId);
    if (!existing) {
      sendJson(res, 404, { error: "pool_not_found" });
      return true;
    }
    const body = await readJson(req);
    const providerId =
      existing.providerId ??
      (existing.provider === "horizond-remote"
        ? "remote-runner"
        : existing.provider === "mac-mini-local"
          ? "local-container"
          : existing.provider);
    const plugin = ctx.sandboxRegistry.get(providerId);
    if (!plugin) {
      sendJson(res, 404, { error: "unknown_provider" });
      return true;
    }
    const incoming = toStringMap(body.config);
    const currentNonSecret = ctx.getSandboxPoolConfig(poolId, providerId);
    const secretKeys = new Set(
      plugin.manifest.configFields.filter((f) => f.type === "secret").map((f) => f.key),
    );
    const mergedForValidation: Record<string, string> = { ...currentNonSecret };
    const nextNonSecret: Record<string, string> = { ...currentNonSecret };
    for (const [key, rawVal] of Object.entries(incoming)) {
      const val = rawVal.trim();
      if (secretKeys.has(key) || key === "apiKey" || key === "tokenSecret") {
        if (val) {
          mergedForValidation[key] = val;
        }
      } else if (val) {
        nextNonSecret[key] = val;
        mergedForValidation[key] = val;
      } else {
        delete nextNonSecret[key];
        delete mergedForValidation[key];
      }
    }
    for (const key of secretKeys) {
      if (!mergedForValidation[key]) {
        const saved =
          ctx.secretVault.getNamed(`sandbox:${poolId}:${key}`) ??
          ctx.secretVault.getNamed(`sandbox:${providerId}:${key}`) ??
          (key === "apiKey" || key === "tokenSecret"
            ? ctx.secretVault.getNamed(`sandbox:${providerId}`)
            : undefined);
        if (saved) {
          mergedForValidation[key] = saved;
        }
      }
    }
    const errors = plugin.validateConfig(mergedForValidation);
    if (errors.length > 0) {
      sendJson(res, 400, { error: "invalid_config", detail: errors.join("; ") });
      return true;
    }
    for (const [key, rawVal] of Object.entries(incoming)) {
      const val = rawVal.trim();
      if (val && (secretKeys.has(key) || key === "apiKey" || key === "tokenSecret")) {
        ctx.secretVault.setNamed(`sandbox:${poolId}:${key}`, val);
        ctx.secretVault.setNamed(`sandbox:${providerId}:${key}`, val);
        if (key === "apiKey" || key === "tokenSecret") {
          ctx.secretVault.setNamed(`sandbox:${providerId}`, val);
        }
      }
    }
    ctx.setSandboxPoolConfig(poolId, nextNonSecret);
    const nextName =
      typeof body.name === "string" && body.name.trim() ? body.name.trim() : existing.name;
    const nextLocation = nextNonSecret.baseUrl
      ? new URL(nextNonSecret.baseUrl).hostname
      : [nextNonSecret.region, nextNonSecret.gpu, nextNonSecret.appName]
          .filter(Boolean)
          .join(" · ") || existing.location;
    const updatedPool: SandboxPool = {
      ...existing,
      name: nextName,
      providerId,
      location: nextLocation,
    };
    ctx.setState({
      ...state,
      sandboxPools: state.sandboxPools.map((p) => (p.id === poolId ? updatedPool : p)),
    });
    ctx.persist();
    sendJson(res, 200, { ok: true, pool: updatedPool, config: nextNonSecret });
    return true;
  }

  if (method === "POST" && path === "/api/models/test") {
    if (!requireRole(ctx, req, res, ["admin"])) {
      return true;
    }
    const body = await readJson(req);
    const provider =
      body.provider === "anthropic" ||
      body.provider === "openai" ||
      body.provider === "gemini" ||
      body.provider === "ollama" ||
      body.provider === "openrouter"
        ? body.provider
        : "anthropic";
    const mode = body.mode === "cli" || body.mode === "local" ? body.mode : "api_key";
    const apiKey = typeof body.apiKey === "string" ? body.apiKey : undefined;
    const baseUrl = typeof body.baseUrl === "string" ? body.baseUrl : undefined;
    const result = await testModelProvider(
      {
        provider,
        mode,
        ...(apiKey ? { apiKey } : {}),
        ...(baseUrl ? { baseUrl } : {}),
      },
      ctx.fetchImpl,
    );
    if (result.healthy) {
      if (mode === "api_key" && apiKey) {
        ctx.secretVault.setNamed(`llm:${provider}`, apiKey.trim());
      }
      ctx.setOrgModel({
        ...ctx.getOrgModel(),
        provider,
        mode,
        ...(typeof body.model === "string" && body.model.trim()
          ? { model: body.model.trim() }
          : {}),
      });
      ctx.persist();
    }
    ctx.invalidateDoctor();
    sendJson(res, 200, result);
    return true;
  }

  if (method === "POST" && path === "/api/models/config") {
    if (!requireRole(ctx, req, res, ["admin"])) {
      return true;
    }
    const body = await readJson(req);
    const current = ctx.getOrgModel();
    const parseSelection = (
      raw: Record<string, unknown>,
      fallback: ModelSelection,
    ): ModelSelection => {
      const provider =
        raw.provider === "anthropic" ||
        raw.provider === "openai" ||
        raw.provider === "gemini" ||
        raw.provider === "ollama" ||
        raw.provider === "openrouter"
          ? raw.provider
          : fallback.provider;
      const mode =
        raw.mode === "cli" || raw.mode === "api_key" || raw.mode === "local"
          ? raw.mode
          : fallback.mode;
      // A newly picked model without an effort has none, so the old one must not carry over.
      const reasoningEffort = REASONING_EFFORTS.includes(raw.reasoningEffort as ReasoningEffort)
        ? (raw.reasoningEffort as ReasoningEffort)
        : "model" in raw
          ? undefined
          : fallback.reasoningEffort;
      const speedMode =
        raw.speedMode === "standard" || raw.speedMode === "fast"
          ? raw.speedMode
          : fallback.speedMode;
      const model =
        typeof raw.model === "string" && raw.model.trim() ? raw.model.trim() : fallback.model;
      return {
        provider,
        mode,
        ...(model ? { model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(speedMode ? { speedMode } : {}),
      };
    };

    const primary = parseSelection(body, current);
    const monthlyCapUsd =
      typeof body.monthlyCapUsd === "number" && body.monthlyCapUsd >= 0
        ? body.monthlyCapUsd
        : current.monthlyCapUsd;
    const nextModel: OrgModelConfig = {
      ...primary,
      monthlyCapUsd,
    };
    ctx.setOrgModel(nextModel);
    ctx.persist();
    ctx.invalidateDoctor();
    sendJson(res, 200, { ok: true, orgModel: nextModel });
    return true;
  }

  if (method === "POST" && path === "/api/connectors/test") {
    const body = await readJson(req);
    const resolved = resolveConnectorRequest(ctx, req, res, body);
    if (!resolved) return true;
    const { connector, scope, userId } = resolved;
    const hostLogin = connector === "github" && body.mode === "cli";
    const requireHostOwner = () => {
      const session = ctx.resolveCaller(req);
      const owner = ctx.getSetupAdmin();
      if (
        owner &&
        session?.userId === owner.id &&
        session.role === "admin" &&
        roleFromLabel(owner.role) === "admin"
      )
        return true;
      sendJson(res, 403, { error: "host_owner_required" });
      return false;
    };
    let token = typeof body.token === "string" ? body.token.trim() : "";
    if (hostLogin) {
      if (!requireHostOwner()) return true;
      const cliToken = await ctx.readGitHubCliToken();
      if (!cliToken) {
        sendJson(res, 200, {
          healthy: false,
          detail: "GitHub CLI is not authenticated. Run `gh auth login` on this host.",
        });
        return true;
      }
      token = cliToken;
    }
    const result = await testOrgConnector(connector, token, ctx.fetchImpl);
    if (result.healthy) {
      // The owner may have been removed or signed out during the provider check.
      if (hostLogin) {
        if (!requireHostOwner()) return true;
      } else if (!resolveScopedCaller(ctx, req, res, scope, scope)) {
        return true;
      }
      ctx.secretVault.setNamed(connectorVaultKey(connector, scope, userId), token);
      if (scope === "service") {
        ctx.setConnectorAccount(connector, result.account);
        if (connector === "slack") {
          const directory = await fetchSlackDirectory(token, ctx.fetchImpl);
          if (directory.members.length > 0) {
            const state = ctx.getState();
            let linkedAny = false;
            const nextMembers = state.orgMembers.map((m) => {
              const email = m.email?.toLowerCase();
              if (m.slackUserId || !email) return m;
              const match = directory.members.find((sm) => sm.email?.toLowerCase() === email);
              if (!match) return m;
              linkedAny = true;
              return { ...m, slackUserId: match.slackUserId };
            });
            if (linkedAny) ctx.setState({ ...state, orgMembers: nextMembers });
          }
        }
        ctx.persist();
        await ctx.bus.publish({
          topic: "connector.connected",
          sourcePrincipal: "org/admin",
          targetScope: "org",
          payload: {
            scope: "service",
            connector,
            ...(result.account ? { account: result.account } : {}),
          },
        });
      } else {
        ctx.setPersonalConnectorAccount(userId, connector, result.account);
        syncPersonalMemberConnector(ctx, userId, connector, true);
        ctx.persist();
        await ctx.bus.publish({
          topic: "connector.connected",
          sourcePrincipal: `user/${userId}`,
          targetScope: `personal/${userId}`,
          payload: {
            scope: "personal",
            ownerUserId: userId,
            connector,
            ...(result.account ? { account: result.account } : {}),
          },
        });
      }
    }
    sendJson(res, 200, { ...result, scope });
    return true;
  }

  if (method === "POST" && path === "/api/connectors/disconnect") {
    const body = await readJson(req);
    const resolved = resolveConnectorRequest(ctx, req, res, body);
    if (!resolved) return true;
    const { connector, scope, userId } = resolved;
    const removed = ctx.secretVault.deleteNamed(connectorVaultKey(connector, scope, userId));
    if (scope === "service") {
      ctx.setConnectorAccount(connector, undefined);
    } else {
      ctx.setPersonalConnectorAccount(userId, connector, undefined);
      syncPersonalMemberConnector(ctx, userId, connector, false);
    }
    ctx.persist();
    sendJson(res, 200, { ok: true, disconnected: removed, connector, scope });
    return true;
  }

  if (method === "POST" && path === "/api/mcp/servers") {
    const caller = requireRole(ctx, req, res, ["admin", "builder", "member"]);
    if (!caller) {
      return true;
    }
    const body = await readJson(req);
    const preset = MCP_PRESETS.find((p) => p.id === body.presetId);
    const urlStr =
      typeof body.url === "string" && body.url.trim()
        ? body.url.trim()
        : (preset?.defaultUrl ?? "");
    const name =
      typeof body.name === "string" && body.name.trim()
        ? body.name.trim()
        : (preset?.name ?? "Custom MCP");
    const token = typeof body.token === "string" ? body.token.trim() : undefined;
    if (!urlStr) {
      sendJson(res, 400, { error: "url_required" });
      return true;
    }
    try {
      const tools = await discoverMcpTools(urlStr, token, ctx.fetchImpl);
      const id = preset?.id ?? `mcp_${randomBytes(4).toString("hex")}`;
      const serverSlug = id.replace(/[^a-zA-Z0-9_-]/g, "");
      const connectorKey = `mcp:${serverSlug}`;
      const vaultKey = `personal:${caller.userId}:${connectorKey}`;
      if (token) {
        ctx.secretVault.setNamed(vaultKey, token);
      } else {
        ctx.secretVault.deleteNamed(vaultKey);
      }
      const serverEntry: ConnectedMcpServer = {
        id,
        name,
        logoId: preset?.logoId ?? "mcp",
        url: urlStr,
        ...(token ? { secretId: connectorKey } : {}),
        status: "connected",
        tools,
      };
      ctx.setMcpServers(caller.userId, [
        ...ctx.getMcpServers(caller.userId).filter((s) => s.id !== id),
        serverEntry,
      ]);
      ctx.persist();
      sendJson(res, 201, { ok: true, server: serverEntry });
    } catch (err) {
      sendJson(res, 400, {
        error: "mcp_connect_failed",
        detail: err instanceof Error ? err.message : "Failed to discover MCP tools",
      });
    }
    return true;
  }

  const mcpPermMatch = /^\/api\/mcp\/servers\/([^/]+)\/permissions$/.exec(path);
  if (method === "POST" && mcpPermMatch?.[1]) {
    const caller = requireRole(ctx, req, res, ["admin", "builder", "member"]);
    if (!caller) {
      return true;
    }
    const serverId = decodeURIComponent(mcpPermMatch[1]);
    const body = await readJson(req);
    const toolName = typeof body.toolName === "string" ? body.toolName : "";
    const permission: McpToolPermission | null =
      body.permission === "ask_inbox" ||
      body.permission === "allow" ||
      body.permission === "disabled"
        ? body.permission
        : null;
    if (!toolName || !permission) {
      sendJson(res, 400, { error: "invalid_permission" });
      return true;
    }
    const servers = ctx.getMcpServers(caller.userId);
    if (!servers.some((s) => s.id === serverId)) {
      sendJson(res, 404, { error: "mcp_server_not_found" });
      return true;
    }
    ctx.setMcpServers(
      caller.userId,
      servers.map((s) =>
        s.id === serverId
          ? {
              ...s,
              tools: s.tools.map((t) => (t.name === toolName ? { ...t, permission } : t)),
            }
          : s,
      ),
    );
    ctx.persist();
    sendJson(res, 200, { ok: true });
    return true;
  }

  if (method === "POST" && path === "/api/settings/org-url") {
    if (!requireRole(ctx, req, res, ["admin"])) {
      return true;
    }
    const body = await readJson(req);
    const raw = typeof body.url === "string" ? body.url.trim().replace(/\/+$/, "") : "";
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      sendJson(res, 400, { error: "invalid_url" });
      return true;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      sendJson(res, 400, { error: "invalid_url" });
      return true;
    }
    ctx.setPublicUrl(raw);
    ctx.persist();
    sendJson(res, 200, { ok: true, url: raw });
    return true;
  }

  return false;
}
