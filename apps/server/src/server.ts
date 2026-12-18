import { randomBytes } from "node:crypto";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { type GlobalEventBus, createGlobalEventBus } from "@horizon/bus";
import { type HorizonWorkbenchState, memberTeams } from "@horizon/core";
import type { ConnectedMcpServer, ConnectionScope } from "@horizon/proxy";
import { createSandboxProviderRegistry } from "@horizon/sandbox";
import { type OrgWiki, createOrgWiki } from "@horizon/wiki";
import { type HostDoctorReport, readGitHubCliToken, runHostDoctor } from "./doctor.js";
import { readMcpToken } from "./executor-tools.js";
import { DEFAULT_ORG_MODEL, type OrgModelConfig } from "./llm-adapter.js";
import { type OAuthManager, createOAuthManager } from "./oauth.js";
import {
  type OrgConnectorId,
  type PersistedOrgMeta,
  loadPersistedData,
  savePersistedData,
  serveStaticAsset,
} from "./persistence.js";
import { createChatRoutes } from "./routes/chat.js";
import {
  InvalidJsonError,
  PayloadTooLargeError,
  type RouteContext,
  applyCorsHeaders,
  createInviteSigner,
  sendJson,
} from "./routes/context.js";
import { createGoalRoutes } from "./routes/goals.js";
import { handleMutatingOAuthRoutes, handlePublicOAuthRoutes } from "./routes/oauth.js";
import { handleMutatingOrgRoutes, handlePublicOrgRoutes } from "./routes/org.js";
import {
  SETUP_ADMIN_ID,
  buildCleanState,
  handleMutatingSetupRoutes,
  handlePublicSetupRoutes,
} from "./routes/setup.js";
import {
  type SessionStore,
  createSessionStore,
  extractRequestToken,
  filterStateForCaller,
  isBusEventVisibleToCaller,
  roleFromLabel,
} from "./sessions.js";
import { type EncryptedHostVault, createEncryptedHostVault } from "./vault.js";

export interface ControlPlaneOptions {
  readonly dataDir: string;
  readonly nowMs?: () => number;
  readonly fetchImpl?: typeof fetch;
  readonly staticDir?: string;
  readonly allowedOrigins?: readonly string[];
  readonly publicUrl?: string;
  readonly adminToken?: string;
  readonly skipCliProbes?: boolean;
  readonly allowLiveCli?: boolean;
  readonly readGitHubCliToken?: () => Promise<string | null>;
}

export interface HorizonControlPlane {
  readonly bus: GlobalEventBus;
  readonly wiki: OrgWiki;
  readonly oauthManager: OAuthManager;
  readonly secretVault: EncryptedHostVault;
  readonly sessionStore: SessionStore;
  readonly adminToken: string;
  getState(): HorizonWorkbenchState;
  getOrgMeta(): PersistedOrgMeta;
  listen(port: number, host?: string): Promise<string>;
  close(): Promise<void>;
}

export function createHorizonControlPlane(options: ControlPlaneOptions): HorizonControlPlane {
  const nowMs = options.nowMs ?? (() => Date.now());
  const fetchImpl = options.fetchImpl ?? fetch;
  const persisted = loadPersistedData(options.dataDir);

  let state: HorizonWorkbenchState =
    persisted?.state ?? buildCleanState("Horizon", "Org Admin", [], "", "Local Host Sandbox");
  let orgMeta: PersistedOrgMeta = persisted?.org ?? {
    initialized: false,
    orgName: state.orgName,
    teams: ["Engineering", "Product", "Sales", "Operations"],
  };
  // Sample setup on main issued the owner session to usr-1 but kept its fixture role.
  // Keep the original ID for personal data and respect explicitly changed roles.
  const legacyOwner =
    orgMeta.initialized && !state.orgMembers.some((m) => m.id === SETUP_ADMIN_ID)
      ? state.orgMembers.find((m) => m.id === "usr-1")
      : undefined;
  const setupAdminId = legacyOwner?.id ?? SETUP_ADMIN_ID;
  if (legacyOwner?.role === "VP RevOps (Builder)") {
    state = {
      ...state,
      orgMembers: state.orgMembers.map((m) =>
        m === legacyOwner ? { ...m, role: "Org Admin" } : m,
      ),
    };
  }
  const getSetupAdmin = () => state.orgMembers.find((m) => m.id === setupAdminId);
  const normalizeMcpServer = (
    server: ConnectedMcpServer,
    scope: ConnectionScope,
    ownerUserId?: string,
  ): ConnectedMcpServer => ({
    id: server.id,
    name: server.name,
    kind: server.kind === "executor" ? "executor" : "mcp",
    scope,
    ...(scope === "personal" && ownerUserId ? { ownerUserId } : {}),
    logoId: server.logoId,
    url: server.url,
    ...(server.hasToken ? { hasToken: true } : {}),
    status: server.status,
    tools: (server.tools ?? []).map((t) => ({
      name: t.name,
      description: t.description,
      effect: t.effect === "read" ? "read" : "write",
      enabled: typeof t.enabled === "boolean" ? t.enabled : false,
      ...(t.inputSchema ? { inputSchema: t.inputSchema } : {}),
    })),
  });
  let serviceMcpServers: readonly ConnectedMcpServer[] = Array.isArray(persisted?.serviceMcpServers)
    ? persisted.serviceMcpServers.map((s) => normalizeMcpServer(s, "service"))
    : [];
  let mcpServersByUser: Record<string, readonly ConnectedMcpServer[]> =
    persisted?.mcpServers && !Array.isArray(persisted.mcpServers)
      ? Object.fromEntries(
          Object.entries(persisted.mcpServers).map(([uid, list]) => [
            uid,
            Array.isArray(list) ? list.map((s) => normalizeMcpServer(s, "personal", uid)) : [],
          ]),
        )
      : {};
  const withLiveHasToken = (
    servers: readonly ConnectedMcpServer[],
    scope: ConnectionScope,
    userId?: string,
  ): readonly ConnectedMcpServer[] =>
    servers.map((s) => {
      const has = Boolean(readMcpToken(secretVault, scope, s.id, userId));
      if (has === Boolean(s.hasToken)) return s;
      const { hasToken: _dropped, ...rest } = s;
      return has ? { ...rest, hasToken: true } : rest;
    });
  const getMcpServers = (
    scope: ConnectionScope,
    userId?: string,
  ): readonly ConnectedMcpServer[] => {
    if (scope === "service") {
      return withLiveHasToken(serviceMcpServers, "service");
    }
    const clean = userId?.trim();
    return clean ? withLiveHasToken(mcpServersByUser[clean] ?? [], "personal", clean) : [];
  };
  const setMcpServers = (
    scope: ConnectionScope,
    next: readonly ConnectedMcpServer[],
    userId?: string,
  ): void => {
    if (scope === "service") {
      serviceMcpServers = next.map((s) => normalizeMcpServer(s, "service"));
      return;
    }
    const clean = userId?.trim();
    if (!clean) return;
    mcpServersByUser = {
      ...mcpServersByUser,
      [clean]: next.map((s) => normalizeMcpServer(s, "personal", clean)),
    };
  };
  let orgModel: OrgModelConfig = persisted?.orgModel ?? DEFAULT_ORG_MODEL;
  let connectorAccounts: Partial<Record<OrgConnectorId, string>> = {
    ...(persisted?.connectorAccounts ?? {}),
  };
  let personalConnectorAccounts: Record<string, Partial<Record<OrgConnectorId, string>>> = {
    ...(persisted?.personalConnectorAccounts ?? {}),
  };
  let sandboxPoolConfigs: Record<string, Record<string, string>> = {
    ...(persisted?.sandboxPoolConfigs ?? {}),
  };
  let publicUrlOverride =
    options.publicUrl?.trim().replace(/\/$/, "") ||
    process.env.HORIZON_PUBLIC_URL?.trim().replace(/\/$/, "") ||
    persisted?.publicUrl?.trim().replace(/\/$/, "") ||
    "";
  let controlPlaneUrl = "http://127.0.0.1:4310";
  const persist = () => {
    try {
      savePersistedData(options.dataDir, {
        org: orgMeta,
        state,
        mcpServers: mcpServersByUser,
        serviceMcpServers,
        orgModel,
        connectorAccounts,
        personalConnectorAccounts,
        sandboxPoolConfigs,
        ...(publicUrlOverride ? { publicUrl: publicUrlOverride } : {}),
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code ?? "ERR";
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[horizon-server] Failed to persist state (${code}): ${msg}\n`);
    }
  };

  const secretVault = createEncryptedHostVault(options.dataDir);
  const bus = createGlobalEventBus(nowMs);
  const wiki = createOrgWiki(join(options.dataDir, "org-wiki"));
  wiki.ensureSchema(orgMeta.orgName);
  const sandboxRegistry = createSandboxProviderRegistry(fetchImpl);
  const getSandboxPoolConfig = (poolId: string, providerId?: string): Record<string, string> => ({
    ...(providerId ? (sandboxPoolConfigs[providerId] ?? {}) : {}),
    ...(sandboxPoolConfigs[poolId] ?? {}),
  });
  const oauthManager = createOAuthManager({
    secretVault,
    getBaseUrl: () => publicUrlOverride || state.hostAppliance.tailscaleUrl || controlPlaneUrl,
    fetchImpl,
    nowMs,
  });

  const sseClients = new Map<ServerResponse, string>();
  const inviteSigner = createInviteSigner(randomBytes(32));
  const usedInvites = new Set<string>();
  const persistedAdminToken = secretVault.getNamed("control-plane:admin-token");
  const adminToken =
    options.adminToken?.trim() ||
    process.env.HORIZON_ADMIN_TOKEN?.trim() ||
    persistedAdminToken ||
    `hrz_adm_${randomBytes(16).toString("hex")}`;
  if (!persistedAdminToken && !options.adminToken && !process.env.HORIZON_ADMIN_TOKEN) {
    secretVault.setNamed("control-plane:admin-token", adminToken);
  }
  const sessionStore = createSessionStore({
    secretVault,
    adminToken,
    nowMs,
    getMember: (userId) => state.orgMembers.find((m) => m.id === userId),
    isOrgInitialized: () => orgMeta.initialized,
    getAdminSession: () => {
      const adminMember = getSetupAdmin();
      if (!adminMember && orgMeta.initialized) return null;
      const role = adminMember ? roleFromLabel(adminMember.role) : "admin";
      return {
        userId: setupAdminId,
        name: orgMeta.adminName ?? adminMember?.name ?? "Org Admin",
        role,
        teams: adminMember ? memberTeams(adminMember) : [],
        createdAtMs: 0,
      };
    },
  });
  const resolveCaller = sessionStore.resolveRequest;
  let server: Server | null = null;
  const DOCTOR_CACHE_TTL_MS = 60_000;
  let doctorCache: { readonly report: HostDoctorReport; readonly fetchedAtMs: number } | null =
    null;
  let doctorInflight: Promise<HostDoctorReport> | null = null;
  let doctorGeneration = 0;

  const refreshDoctor = (): Promise<HostDoctorReport> => {
    if (doctorInflight) {
      return doctorInflight;
    }
    const gen = doctorGeneration;
    const pending = runHostDoctor(fetchImpl, options.skipCliProbes ?? false)
      .then((report) => {
        if (gen === doctorGeneration) {
          doctorCache = { report, fetchedAtMs: nowMs() };
        }
        return report;
      })
      .finally(() => {
        if (doctorInflight === pending) {
          doctorInflight = null;
        }
      });
    doctorInflight = pending;
    return pending;
  };

  const invalidateDoctor = () => {
    doctorGeneration += 1;
    doctorCache = null;
    doctorInflight = null;
  };

  const getDoctor = (refresh = false): Promise<HostDoctorReport> => {
    if (!refresh && doctorCache) {
      if (nowMs() - doctorCache.fetchedAtMs >= DOCTOR_CACHE_TTL_MS) {
        void refreshDoctor().catch(() => {});
      }
      return Promise.resolve(doctorCache.report);
    }
    if (refresh) {
      invalidateDoctor();
    }
    return refreshDoctor();
  };

  bus.subscribe("*", (evt) => {
    const frame = `event: bus\ndata: ${JSON.stringify(evt)}\n\n`;
    for (const [res, rawToken] of sseClients.entries()) {
      if (res.destroyed || res.writableEnded) {
        sseClients.delete(res);
        continue;
      }
      const liveSession = sessionStore.resolveToken(rawToken);
      if (!liveSession) {
        // Session was revoked while SSE stream was open.
        try {
          res.end();
        } catch {
          // ignore
        }
        sseClients.delete(res);
        continue;
      }
      if (!isBusEventVisibleToCaller(evt, liveSession, goals.access)) {
        continue;
      }
      try {
        res.write(frame);
      } catch {
        sseClients.delete(res);
      }
    }
  });

  const ctx: RouteContext = {
    dataDir: options.dataDir,
    nowMs,
    fetchImpl,
    skipCliProbes: options.skipCliProbes ?? false,
    allowLiveCli: options.allowLiveCli ?? false,
    bus,
    wiki,
    oauthManager,
    secretVault,
    sandboxRegistry,
    sessionStore,
    usedInvites,
    resolveCaller,
    readGitHubCliToken: options.readGitHubCliToken ?? readGitHubCliToken,
    getDoctor,
    invalidateDoctor,
    getSetupAdmin,
    getState: () => state,
    setState: (next) => {
      state = next;
    },
    getOrgMeta: () => orgMeta,
    setOrgMeta: (next) => {
      orgMeta = next;
    },
    getMcpServers,
    setMcpServers,
    getOrgModel: () => orgModel,
    setOrgModel: (next) => {
      orgModel = next;
    },
    getConnectorAccounts: () => connectorAccounts,
    setConnectorAccount: (connector, account) => {
      if (account) {
        connectorAccounts = { ...connectorAccounts, [connector]: account };
      } else {
        const { [connector]: _removed, ...rest } = connectorAccounts;
        connectorAccounts = rest;
      }
    },
    getPersonalConnectorAccounts: (userId) => {
      const clean = userId.trim();
      return clean ? (personalConnectorAccounts[clean] ?? {}) : {};
    },
    setPersonalConnectorAccount: (userId, connector, account) => {
      const clean = userId.trim();
      if (!clean) {
        return;
      }
      const prev = personalConnectorAccounts[clean] ?? {};
      if (account) {
        personalConnectorAccounts = {
          ...personalConnectorAccounts,
          [clean]: { ...prev, [connector]: account },
        };
      } else {
        const { [connector]: _removed, ...rest } = prev;
        personalConnectorAccounts = { ...personalConnectorAccounts, [clean]: rest };
      }
    },
    getSandboxPoolConfig,
    setSandboxPoolConfig: (poolId, config) => {
      sandboxPoolConfigs = { ...sandboxPoolConfigs, [poolId]: { ...config } };
    },
    getControlPlaneUrl: () => controlPlaneUrl,
    setPublicUrl: (url) => {
      publicUrlOverride = url.trim().replace(/\/$/, "");
      state = {
        ...state,
        hostAppliance: {
          ...state.hostAppliance,
          tailscaleUrl: publicUrlOverride || controlPlaneUrl,
        },
      };
    },
    persist,
    signInvite: inviteSigner.sign,
    verifyInvite: inviteSigner.verify,
  };

  const goals = createGoalRoutes(ctx);
  const chat = createChatRoutes(ctx, goals);

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname;
    applyCorsHeaders(req, res, options.allowedOrigins);
    if (method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (
      !path.startsWith("/api/") &&
      options.staticDir &&
      serveStaticAsset(options.staticDir, path, res)
    ) {
      return;
    }

    try {
      if (method === "GET" && path === "/api/health") {
        sendJson(res, 200, {
          status: "ok",
          busSeq: bus.replay(1).length,
        });
        return;
      }

      if (
        method === "GET" &&
        /^\/api\/oauth\/[^/]+\/callback$/.test(path) &&
        (await handlePublicOAuthRoutes(ctx, req, res, method, path, url))
      ) {
        return;
      }

      const queryToken = path === "/api/events" ? url.searchParams.get("token") : null;
      const caller = resolveCaller(req, queryToken);
      const isBootstrapPublic =
        path === "/api/org" ||
        path === "/api/org/setup" ||
        path === "/api/auth/join" ||
        path === "/api/doctor" ||
        path === "/api/sandboxes/providers";
      if (!isBootstrapPublic && !caller) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }

      if (method === "GET" && path === "/api/auth/me") {
        if (!caller) {
          sendJson(res, 401, { error: "unauthorized" });
          return;
        }
        sendJson(res, 200, { session: caller });
        return;
      }

      if (method === "POST" && path === "/api/auth/logout") {
        const rawTok = extractRequestToken(req);
        const revoked = rawTok ? sessionStore.revoke(rawTok) : false;
        sendJson(res, 200, { ok: true, revoked });
        return;
      }

      if (path === "/api/goals" || path.startsWith("/api/goals/")) {
        await goals.handle(req, res, method, path);
        return;
      }
      if (path === "/api/chat") {
        await chat.handle(req, res, method);
        return;
      }
      if (method === "GET" && path === "/api/state") {
        sendJson(res, 200, filterStateForCaller(state, caller));
        return;
      }
      if (method === "GET" && path === "/api/events") {
        const rawTok = extractRequestToken(req, queryToken);
        if (!rawTok || !caller) {
          sendJson(res, 401, { error: "unauthorized" });
          return;
        }
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        res.write(": connected\n\n");
        sseClients.set(res, rawTok);
        const dropClient = () => sseClients.delete(res);
        req.on("close", dropClient);
        res.on("error", dropClient);
        res.on("close", dropClient);
        return;
      }

      if (
        (await handlePublicOAuthRoutes(ctx, req, res, method, path, url)) ||
        (await handlePublicSetupRoutes(ctx, req, res, method, path, url)) ||
        (await handlePublicOrgRoutes(ctx, req, res, method, path, url))
      ) {
        return;
      }

      if (
        (await handleMutatingOAuthRoutes(ctx, req, res, method, path)) ||
        (await handleMutatingSetupRoutes(ctx, req, res, method, path, url)) ||
        (await handleMutatingOrgRoutes(ctx, req, res, method, path))
      ) {
        return;
      }

      sendJson(res, 404, { error: "not_found" });
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        sendJson(res, 413, { error: "payload_too_large" });
        return;
      }
      if (err instanceof InvalidJsonError) {
        sendJson(res, 400, { error: "invalid_json" });
        return;
      }
      sendJson(res, 500, {
        error: "internal_error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    bus,
    wiki,
    oauthManager,
    secretVault,
    sessionStore,
    adminToken,
    getState: () => state,
    getOrgMeta: () => orgMeta,
    async listen(port, host = "127.0.0.1") {
      server = createServer((req, res) => void handleRequest(req, res));
      await new Promise<void>((resolve, reject) => {
        server?.once("error", reject);
        server?.listen(port, host, () => resolve());
      });
      const addr = server.address() as AddressInfo;
      controlPlaneUrl = `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${addr.port}`;
      if (!persisted && !orgMeta.initialized) {
        state = {
          ...state,
          hostAppliance: {
            ...state.hostAppliance,
            tailscaleUrl: publicUrlOverride || controlPlaneUrl,
          },
        };
      }
      goals.start();
      return controlPlaneUrl;
    },
    async close() {
      await goals.close();
      for (const client of sseClients.keys()) {
        client.end();
      }
      sseClients.clear();
      if (server) {
        const srv = server;
        server = null;
        await new Promise<void>((resolve, reject) => {
          srv.close((e) => (e ? reject(e) : resolve()));
          srv.closeAllConnections();
        });
      }
    },
  };
}
