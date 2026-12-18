import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { hostname } from "node:os";
import {
  type HorizonWorkbenchState,
  type SandboxPool,
  createInitialWorkbenchState,
} from "@horizon/core";
import {
  type ConnectedMcpServer,
  DEFAULT_CONNECTOR_REGISTRY,
  MCP_PRESETS,
  type McpToolPermission,
  discoverMcpTools,
} from "@horizon/proxy";
import { detectLocalSandboxDriver, generateRemoteRunnerPairing } from "@horizon/sandbox";
import { runHostDoctor, testModelProvider, testOrgConnector } from "../doctor.js";
import {
  type ModelSelection,
  type OrgModelConfig,
  REASONING_EFFORTS,
  type ReasoningEffort,
} from "../llm-adapter.js";
import type { OrgConnectorId } from "../persistence.js";
import { teamSlug } from "../sessions.js";
import { fetchSlackDirectory } from "../slack-bridge.js";
import {
  type RouteContext,
  readJson,
  requireRole,
  requireTeamAccess,
  sendJson,
  toStringMap,
} from "./context.js";

type ConnectorScope = "service" | "team" | "personal";

function parseConnectorScope(raw: unknown): ConnectorScope {
  if (raw === "team" || raw === "personal") {
    return raw;
  }
  return "service";
}

function connectorVaultKey(
  connector: OrgConnectorId,
  scope: ConnectorScope,
  opts: { readonly userId?: string; readonly teamId?: string },
): string {
  if (scope === "team" && opts.teamId) {
    return `team:${teamSlug(opts.teamId)}:${connector}`;
  }
  if (scope === "personal" && opts.userId) {
    return `personal:${opts.userId}:${connector}`;
  }
  return connector;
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

function buildCleanState(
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
        id: "usr_admin",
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
  scope: ConnectorScope = "service",
  opts: { readonly userId?: string; readonly teamId?: string } = {},
): { readonly connected: boolean; readonly account?: string } {
  const key = connectorVaultKey(id, scope, opts);
  const connected = Boolean(ctx.secretVault.getNamed(key));
  const account =
    scope === "team" && opts.teamId
      ? ctx.getTeamConnectorAccounts(opts.teamId)[id]
      : scope === "personal" && opts.userId
        ? ctx.getPersonalConnectorAccounts(opts.userId)[id]
        : ctx.getConnectorAccounts()[id];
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
    const rawTeams = Array.isArray(body.teams)
      ? body.teams.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
      : [];
    const teams =
      rawTeams.length > 0 ? rawTeams : ["Engineering", "Product", "Sales", "Operations"];
    const loadSamples = Boolean(body.loadSamples);

    ctx.setOrgMeta({ initialized: true, orgName, teams, adminName });
    const driver = ctx.skipCliProbes ? null : await detectLocalSandboxDriver();
    const localIsolation = driver
      ? `${driver.binary === "docker" ? "Docker OCI" : driver.kind} + Read-Only Rootfs`
      : "Local Host Sandbox";
    const cpUrl = ctx.getControlPlaneUrl();
    const nextState = loadSamples
      ? {
          ...createInitialWorkbenchState(),
          orgName,
          hostAppliance: {
            ...createInitialWorkbenchState().hostAppliance,
            tailscaleUrl: cpUrl,
          },
        }
      : buildCleanState(orgName, adminName, teams, cpUrl, localIsolation);
    const prevCrews = ctx.getState().crews;
    ctx.setState(nextState);
    ctx.persist();
    for (const oldCrew of prevCrews) {
      if (!nextState.crews.some((c) => c.id === oldCrew.id)) {
        ctx.daemon.removeCrewTimers(oldCrew.id);
      }
    }
    for (const c of nextState.crews) {
      ctx.daemon.syncCrewTimers(c.id);
    }
    void ctx.daemon.flushDueTimers().catch(() => undefined);

    const sessionToken = ctx.sessionStore.issue({
      userId: nextState.orgMembers[0]?.id ?? "usr_admin",
      name: adminName,
      role: "admin",
      teams,
    });
    await ctx.bus.publish({
      topic: "org.initialized",
      sourcePrincipal: "user/admin",
      targetScope: "org",
      payload: { orgName, teams, loadSamples },
    });
    ctx.wiki.ensureSchema(orgName);
    if (!loadSamples) {
      void ctx.wikiLibrarian.bootstrap();
    }
    sendJson(res, 200, { ok: true, orgName, sessionToken });
    return true;
  }

  if (method === "GET" && path === "/api/doctor") {
    const report = await runHostDoctor(ctx.fetchImpl, ctx.skipCliProbes);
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
    const scope = parseConnectorScope(url?.searchParams.get("scope"));
    let userId: string | undefined;
    let teamId: string | undefined;
    if (scope === "team") {
      const rawTeam = url?.searchParams.get("teamId")?.trim() ?? "";
      if (!rawTeam || !teamSlug(rawTeam)) {
        sendJson(res, 400, { error: "team_required" });
        return true;
      }
      if (!requireTeamAccess(ctx, req, res, rawTeam)) {
        return true;
      }
      teamId = rawTeam;
    } else if (scope === "personal") {
      const caller = requireRole(ctx, req, res, ["admin", "builder", "member"]);
      if (!caller) {
        return true;
      }
      userId = caller.userId;
    }
    const connected = Object.fromEntries(
      DEFAULT_CONNECTOR_REGISTRY.ids().map((id) => [
        id,
        connectorStatusEntry(ctx, id, scope, {
          ...(userId ? { userId } : {}),
          ...(teamId ? { teamId } : {}),
        }),
      ]),
    );
    sendJson(res, 200, {
      ...(scope !== "service" ? { scope } : {}),
      ...(teamId ? { teamId } : {}),
      ...(userId ? { userId } : {}),
      connected,
    });
    return true;
  }

  if (method === "GET" && path === "/api/mcp/servers") {
    sendJson(res, 200, { presets: MCP_PRESETS, servers: ctx.getMcpServers() });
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
    let wikiModel: ModelSelection | undefined = current.wikiModel;
    if ("wikiModel" in body) {
      if (body.wikiModel === null) {
        wikiModel = undefined;
      } else if (
        body.wikiModel &&
        typeof body.wikiModel === "object" &&
        !Array.isArray(body.wikiModel)
      ) {
        wikiModel = parseSelection(
          body.wikiModel as Record<string, unknown>,
          current.wikiModel ?? primary,
        );
      }
    }
    const nextModel: OrgModelConfig = {
      ...primary,
      monthlyCapUsd,
      ...(wikiModel ? { wikiModel } : {}),
    };
    ctx.setOrgModel(nextModel);
    ctx.persist();
    sendJson(res, 200, { ok: true, orgModel: nextModel });
    return true;
  }

  if (method === "POST" && path === "/api/connectors/test") {
    const body = await readJson(req);
    const scope = parseConnectorScope(body.scope);
    let userId: string | undefined;
    let teamId: string | undefined;
    if (scope === "team") {
      const rawTeam = typeof body.teamId === "string" ? body.teamId.trim() : "";
      if (!rawTeam || !teamSlug(rawTeam)) {
        sendJson(res, 400, { error: "team_required" });
        return true;
      }
      if (!requireTeamAccess(ctx, req, res, rawTeam)) {
        return true;
      }
      teamId = rawTeam;
    } else if (scope === "personal") {
      const caller = requireRole(ctx, req, res, ["admin", "builder", "member"]);
      if (!caller) {
        return true;
      }
      userId = caller.userId;
    } else if (!requireRole(ctx, req, res, ["admin"])) {
      return true;
    }

    const plugin =
      typeof body.connector === "string"
        ? DEFAULT_CONNECTOR_REGISTRY.get(body.connector)
        : undefined;
    if (!plugin) {
      sendJson(res, 400, { error: "unsupported_connector" });
      return true;
    }
    const connector: OrgConnectorId = plugin.id;
    const mode = body.mode === "cli" ? "cli" : "token";
    let token = typeof body.token === "string" ? body.token.trim() : "";
    if (connector === "github" && mode === "cli") {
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
      const vaultKey = connectorVaultKey(connector, scope, {
        ...(userId ? { userId } : {}),
        ...(teamId ? { teamId } : {}),
      });
      ctx.secretVault.setNamed(vaultKey, token);
      if (scope === "team" && teamId) {
        const slug = teamSlug(teamId);
        ctx.setTeamConnectorAccount(teamId, connector, result.account);
        ctx.persist();
        await ctx.bus.publish({
          topic: "connector.connected",
          sourcePrincipal: `team/${slug}`,
          targetScope: `team/${slug}`,
          payload: {
            scope: "team",
            teamId,
            teamSlug: slug,
            connector,
            ...(result.account ? { account: result.account } : {}),
          },
        });
      } else if (scope === "personal" && userId) {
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
      } else {
        ctx.setConnectorAccount(connector, result.account);
        if (connector === "slack") {
          const directory = await fetchSlackDirectory(token, ctx.fetchImpl);
          if (directory.members.length > 0) {
            const state = ctx.getState();
            let linkedAny = false;
            const nextMembers = state.orgMembers.map((m) => {
              if (m.slackUserId) {
                return m;
              }
              const match = directory.members.find(
                (sm) =>
                  (sm.email && m.email && sm.email.toLowerCase() === m.email.toLowerCase()) ||
                  sm.name.trim().toLowerCase() === m.name.trim().toLowerCase(),
              );
              if (!match) {
                return m;
              }
              linkedAny = true;
              return {
                ...m,
                slackUserId: match.slackUserId,
                ...(!m.email && match.email ? { email: match.email } : {}),
              };
            });
            if (linkedAny) {
              ctx.setState({ ...state, orgMembers: nextMembers });
            }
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
        if (ctx.getOrgMeta().initialized) {
          ctx.wikiLibrarian.enqueueConnectorSync(connector);
        }
      }
    }
    sendJson(res, 200, result);
    return true;
  }

  if (method === "POST" && path === "/api/connectors/disconnect") {
    const body = await readJson(req);
    const scope = parseConnectorScope(body.scope);
    let userId: string | undefined;
    let teamId: string | undefined;
    if (scope === "team") {
      const rawTeam = typeof body.teamId === "string" ? body.teamId.trim() : "";
      if (!rawTeam || !teamSlug(rawTeam)) {
        sendJson(res, 400, { error: "team_required" });
        return true;
      }
      if (!requireTeamAccess(ctx, req, res, rawTeam)) {
        return true;
      }
      teamId = rawTeam;
    } else if (scope === "personal") {
      const caller = requireRole(ctx, req, res, ["admin", "builder", "member"]);
      if (!caller) {
        return true;
      }
      userId = caller.userId;
    } else if (!requireRole(ctx, req, res, ["admin"])) {
      return true;
    }

    const plugin =
      typeof body.connector === "string"
        ? DEFAULT_CONNECTOR_REGISTRY.get(body.connector)
        : undefined;
    if (!plugin) {
      sendJson(res, 400, { error: "unsupported_connector" });
      return true;
    }
    const connector: OrgConnectorId = plugin.id;
    const vaultKey = connectorVaultKey(connector, scope, {
      ...(userId ? { userId } : {}),
      ...(teamId ? { teamId } : {}),
    });
    const removed = ctx.secretVault.deleteNamed(vaultKey);
    if (scope === "team" && teamId) {
      ctx.setTeamConnectorAccount(teamId, connector, undefined);
    } else if (scope === "personal" && userId) {
      ctx.setPersonalConnectorAccount(userId, connector, undefined);
      syncPersonalMemberConnector(ctx, userId, connector, false);
    } else {
      ctx.setConnectorAccount(connector, undefined);
    }
    ctx.persist();
    sendJson(res, 200, {
      ok: true,
      disconnected: removed,
      connector,
      scope,
      ...(teamId ? { teamId } : {}),
    });
    return true;
  }

  if (method === "POST" && path === "/api/mcp/servers") {
    if (!requireRole(ctx, req, res, ["admin"])) {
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
      const secretId = token ? ctx.secretVault.setNamed(`mcp:${name}`, token) : undefined;
      const id = preset?.id ?? `mcp_${randomBytes(4).toString("hex")}`;
      const serverEntry: ConnectedMcpServer = {
        id,
        name,
        logoId: preset?.logoId ?? "mcp",
        url: urlStr,
        ...(secretId ? { secretId } : {}),
        status: "connected",
        tools,
      };
      ctx.setMcpServers([...ctx.getMcpServers().filter((s) => s.id !== id), serverEntry]);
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
    if (!requireRole(ctx, req, res, ["admin"])) {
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
    const servers = ctx.getMcpServers();
    if (!servers.some((s) => s.id === serverId)) {
      sendJson(res, 404, { error: "mcp_server_not_found" });
      return true;
    }
    ctx.setMcpServers(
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
