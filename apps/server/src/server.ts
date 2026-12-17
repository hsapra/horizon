import { randomBytes } from "node:crypto";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { type GlobalEventBus, createGlobalEventBus } from "@horizon/bus";
import { type HorizonWorkbenchState, createInitialWorkbenchState } from "@horizon/core";
import {
  type ConnectedMcpServer,
  DEFAULT_CONNECTOR_REGISTRY,
  type HorizonProxyServer,
  createHorizonProxyServer,
} from "@horizon/proxy";
import { type RuntimeStore, createRuntimeStore } from "@horizon/runtime";
import { createSandboxProviderRegistry } from "@horizon/sandbox";
import { type OrgWiki, createOrgWiki } from "@horizon/wiki";
import { createAgentDesktops } from "./agent-desktop.js";
import { createCodeModeBridge } from "./code-mode-bridge.js";
import type { PendingToolWrite } from "./crew-runner.js";
import { type CrewDaemon, createCrewDaemon } from "./daemon.js";
import { createDesktopViewer } from "./desktop-viewer.js";
import { readGitHubCliToken } from "./doctor.js";
import { type ConnectorEventPoller, createConnectorEventPoller } from "./event-poller.js";
import { type GmailEventPoller, createGmailEventPoller } from "./gmail-poller.js";
import { DEFAULT_ORG_MODEL, type OrgModelConfig, invokeOrgModel } from "./llm-adapter.js";
import { type OAuthManager, createOAuthManager } from "./oauth.js";
import {
  type OrgConnectorId,
  type PersistedOrgMeta,
  loadPersistedData,
  savePersistedData,
  serveStaticAsset,
} from "./persistence.js";
import { handleChatRoutes } from "./routes/chat.js";
import {
  InvalidJsonError,
  PayloadTooLargeError,
  type RouteContext,
  applyCorsHeaders,
  createInviteSigner,
  isBearerAuthorized,
  sendJson,
} from "./routes/context.js";
import {
  handleMutatingCrewRoutes,
  handlePublicCrewRoutes,
  handleWebhookRoutes,
} from "./routes/crews.js";
import { handleMutatingOAuthRoutes, handlePublicOAuthRoutes } from "./routes/oauth.js";
import { handleMutatingOrgRoutes, handlePublicOrgRoutes } from "./routes/org.js";
import { handleMutatingSetupRoutes, handlePublicSetupRoutes } from "./routes/setup.js";
import { handleWebhookAdminRoutes } from "./routes/webhooks.js";
import { createSandboxManager } from "./sandbox-manager.js";
import {
  type AuthenticatedSession,
  type SessionStore,
  createSessionStore,
  extractRequestToken,
  filterStateForCaller,
  isBusEventVisibleToCaller,
  teamSlug,
} from "./sessions.js";
import { type EncryptedHostVault, createEncryptedHostVault } from "./vault.js";
import { type WikiLibrarian, createWikiLibrarian } from "./wiki-librarian.js";

export interface ControlPlaneOptions {
  readonly dataDir: string;
  readonly agentDesktopImage?: string;
  readonly nowMs?: () => number;
  readonly fetchImpl?: typeof fetch;
  readonly staticDir?: string;
  readonly allowedOrigins?: readonly string[];
  readonly publicUrl?: string;
  readonly requireAuth?: boolean;
  readonly requireSignedWebhooks?: boolean;
  readonly adminToken?: string;
  readonly skipCliProbes?: boolean;
  readonly autoStartDaemon?: boolean;
  readonly daemonTickIntervalMs?: number;
  readonly metaLoopEveryNSessions?: number;
  readonly enableEventPoller?: boolean;
  readonly eventPollIntervalMs?: number;
  readonly allowLiveCli?: boolean;
  readonly readGitHubCliToken?: () => Promise<string | null>;
}

export interface HorizonControlPlane {
  readonly bus: GlobalEventBus;
  readonly store: RuntimeStore;
  readonly wiki: OrgWiki;
  readonly wikiLibrarian: WikiLibrarian;
  readonly proxy: HorizonProxyServer;
  readonly daemon: CrewDaemon;
  readonly eventPoller: ConnectorEventPoller;
  readonly oauthManager: OAuthManager;
  readonly gmailPoller: GmailEventPoller;
  readonly secretVault: EncryptedHostVault;
  readonly sessionStore: SessionStore;
  readonly adminToken: string;
  getState(): HorizonWorkbenchState;
  getOrgMeta(): PersistedOrgMeta;
  registerActiveRun(crewId: string, runId: string): void;
  listen(port: number, host?: string): Promise<string>;
  close(): Promise<void>;
}

export function createHorizonControlPlane(options: ControlPlaneOptions): HorizonControlPlane {
  const nowMs = options.nowMs ?? (() => Date.now());
  const fetchImpl = options.fetchImpl ?? fetch;
  const persisted = loadPersistedData(options.dataDir);

  // Clear any stale in-flight workingNow rows left behind by a prior crashed/restarted process.
  let state: HorizonWorkbenchState = persisted?.state
    ? { ...persisted.state, workingNow: [] }
    : createInitialWorkbenchState();
  let orgMeta: PersistedOrgMeta = persisted?.org ?? {
    initialized: false,
    orgName: state.orgName,
    teams: ["Engineering", "Product", "Sales", "Operations"],
  };
  let mcpServers: readonly ConnectedMcpServer[] = [...(persisted?.mcpServers ?? [])];
  let orgModel: OrgModelConfig = persisted?.orgModel ?? DEFAULT_ORG_MODEL;
  let connectorAccounts: Partial<Record<OrgConnectorId, string>> = {
    ...(persisted?.connectorAccounts ?? {}),
  };
  let teamConnectorAccounts: Record<string, Partial<Record<OrgConnectorId, string>>> = {
    ...(persisted?.teamConnectorAccounts ?? {}),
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
  let requireSignedWebhooks =
    options.requireSignedWebhooks ??
    persisted?.requireSignedWebhooks ??
    (process.env.HORIZON_REQUIRE_SIGNED_WEBHOOKS === "true" ||
      process.env.HORIZON_REQUIRE_SIGNED_WEBHOOKS === "1" ||
      Boolean(options.requireAuth));
  let controlPlaneUrl = "http://127.0.0.1:4310";
  const snapshot = () => ({
    org: orgMeta,
    state,
    mcpServers,
    orgModel,
    connectorAccounts,
    teamConnectorAccounts,
    personalConnectorAccounts,
    sandboxPoolConfigs,
    ...(publicUrlOverride ? { publicUrl: publicUrlOverride } : {}),
    requireSignedWebhooks,
  });
  let lastSaved = snapshot();
  const persist = () => {
    const next = snapshot();
    try {
      savePersistedData(options.dataDir, next);
      lastSaved = next;
    } catch (cause) {
      // A rejected change must neither remain visible nor leak into the next save.
      ({
        org: orgMeta,
        state,
        mcpServers,
        orgModel,
        connectorAccounts,
        teamConnectorAccounts,
        personalConnectorAccounts,
        sandboxPoolConfigs,
        publicUrl: publicUrlOverride = "",
        requireSignedWebhooks,
      } = lastSaved);
      throw new Error("Could not save workspace state. Check storage and retry.", { cause });
    }
  };

  const secretVault = createEncryptedHostVault(options.dataDir);
  if (
    process.env.HORIZON_GITHUB_WEBHOOK_SECRET?.trim() &&
    !secretVault.getNamed("webhook:github")
  ) {
    secretVault.setNamed("webhook:github", process.env.HORIZON_GITHUB_WEBHOOK_SECRET.trim());
  }
  if (process.env.HORIZON_SLACK_WEBHOOK_SECRET?.trim() && !secretVault.getNamed("webhook:slack")) {
    secretVault.setNamed("webhook:slack", process.env.HORIZON_SLACK_WEBHOOK_SECRET.trim());
  }
  if (process.env.HORIZON_WEBHOOK_SECRET?.trim() && !secretVault.getNamed("webhook:generic")) {
    secretVault.setNamed("webhook:generic", process.env.HORIZON_WEBHOOK_SECRET.trim());
  }
  const bus = createGlobalEventBus(nowMs);
  const store = createRuntimeStore(join(options.dataDir, "runtime-state.json"));
  const wiki = createOrgWiki(join(options.dataDir, "org-wiki"));
  wiki.ensureSchema(orgMeta.orgName);
  const wikiLibrarian = createWikiLibrarian({
    wiki,
    bus,
    secretVault,
    getOrgName: () => orgMeta.orgName || state.orgName,
    getTeams: () => orgMeta.teams,
    getOrgModel: () => orgModel,
    fetchImpl,
    allowLiveCli: options.allowLiveCli ?? false,
    nowMs,
  });
  const sandboxRegistry = createSandboxProviderRegistry(fetchImpl);
  const getSandboxPoolConfig = (poolId: string, providerId?: string): Record<string, string> => ({
    ...(providerId ? (sandboxPoolConfigs[providerId] ?? {}) : {}),
    ...(sandboxPoolConfigs[poolId] ?? {}),
  });
  const codeModeBridge = createCodeModeBridge({
    secretVault,
    getState: () => state,
    getMcpServers: () => mcpServers,
    getOrgModel: () => orgModel,
    fetchImpl,
    allowLiveCli: options.allowLiveCli ?? false,
    nowMs,
  });
  const sandboxManager = createSandboxManager({
    ...(options.agentDesktopImage
      ? { desktops: createAgentDesktops(options.dataDir, options.agentDesktopImage) }
      : {}),
    dataDir: options.dataDir,
    secretVault,
    sandboxRegistry,
    getPools: () => state.sandboxPools,
    getPoolConfig: getSandboxPoolConfig,
    getControlPlaneUrl: () => publicUrlOverride || controlPlaneUrl,
    fetchImpl,
    codeModeBridge,
    skipContainerProbes: options.skipCliProbes ?? false,
  });
  const pendingWrites = new Map<string, PendingToolWrite>();
  const proxy = createHorizonProxyServer({
    credentials: {
      getServiceSecret: (c) => secretVault.getNamed(c) ?? secretVault.getById(c),
      getPersonalSecret: (userId, c) => secretVault.getNamed(`personal:${userId}:${c}`),
    },
    tools: DEFAULT_CONNECTOR_REGISTRY.list().flatMap((plugin) => plugin.createTools({ fetchImpl })),
    llmHandler: (req) =>
      invokeOrgModel(orgModel, req, { fetchImpl, allowLiveCli: options.allowLiveCli ?? false }),
  });

  const daemon = createCrewDaemon({
    dataDir: options.dataDir,
    bus,
    store,
    wiki,
    wikiLibrarian,
    secretVault,
    sandboxManager,
    pendingWrites,
    getMcpServers: () => mcpServers,
    nowMs,
    getState: () => state,
    setState(next) {
      const changed = next.crews !== state.crews || next.sandboxPools !== state.sandboxPools;
      state = next;
      if (changed) viewer.revalidate();
      persist();
    },
    getOrgModel: () => orgModel,
    isOrgInitialized: () => orgMeta.initialized,
    fetchImpl,
    allowLiveCli: options.allowLiveCli ?? false,
    ...(options.daemonTickIntervalMs !== undefined
      ? { tickIntervalMs: options.daemonTickIntervalMs }
      : {}),
    ...(options.metaLoopEveryNSessions !== undefined
      ? { metaLoopEveryNSessions: options.metaLoopEveryNSessions }
      : {}),
  });

  const eventPoller = createConnectorEventPoller({
    store,
    dataDir: options.dataDir,
    bus,
    daemon,
    secretVault,
    getState: () => state,
    fetchImpl,
    nowMs,
    allowLiveCli: options.allowLiveCli ?? false,
    ...(options.eventPollIntervalMs !== undefined
      ? { pollIntervalMs: options.eventPollIntervalMs }
      : {}),
  });

  const oauthManager = createOAuthManager({
    secretVault,
    getBaseUrl: () => publicUrlOverride || state.hostAppliance.tailscaleUrl || controlPlaneUrl,
    fetchImpl,
    nowMs,
  });

  const gmailPoller = createGmailEventPoller({
    store,
    oauthManager,
    bus,
    daemon,
    getState: () => state,
    fetchImpl,
    nowMs,
    allowLiveCli: options.allowLiveCli ?? false,
  });

  const activeRunsByCrew = new Map<string, Set<string>>();
  const sseClients = new Map<
    ServerResponse,
    { readonly rawToken: string | null; readonly fallbackSession: AuthenticatedSession | null }
  >();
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
    onAccessChanged: () => viewer.revalidate(),
    secretVault,
    adminToken,
    nowMs,
    getAdminSession: () => {
      const adminMember = state.orgMembers[0];
      return {
        userId: adminMember?.id ?? "usr_admin",
        name: orgMeta.adminName ?? adminMember?.name ?? "Org Admin",
        role: "admin",
        teams: orgMeta.teams,
        createdAtMs: 0,
      };
    },
  });
  const validSessionTokens = new Set<string>([adminToken]);
  const resolveCaller = (
    req: IncomingMessage,
    queryToken?: string | null,
  ): AuthenticatedSession | null => {
    const resolved = sessionStore.resolveRequest(req, queryToken);
    if (resolved) {
      return resolved;
    }
    // Backwards compatibility if a test manually inserted into validSessionTokens.
    if (isBearerAuthorized(req, validSessionTokens, queryToken)) {
      const adminMember = state.orgMembers[0];
      return {
        userId: adminMember?.id ?? "usr_admin",
        name: orgMeta.adminName ?? adminMember?.name ?? "Org Admin",
        role: "admin",
        teams: orgMeta.teams,
        createdAtMs: 0,
      };
    }
    return null;
  };
  let server: Server | null = null;

  bus.subscribe("*", (evt) => {
    const frame = `event: bus\ndata: ${JSON.stringify(evt)}\n\n`;
    for (const [res, client] of sseClients.entries()) {
      if (res.destroyed || res.writableEnded) {
        sseClients.delete(res);
        continue;
      }
      const liveSession = client.rawToken
        ? sessionStore.resolveToken(client.rawToken)
        : client.fallbackSession;
      if (client.rawToken && !liveSession && Boolean(options.requireAuth)) {
        // Session was revoked while SSE stream was open.
        try {
          res.end();
        } catch {
          // ignore
        }
        sseClients.delete(res);
        continue;
      }
      if (!isBusEventVisibleToCaller(evt, liveSession, Boolean(options.requireAuth))) {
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
    requireAuth: Boolean(options.requireAuth),
    nowMs,
    fetchImpl,
    skipCliProbes: options.skipCliProbes ?? false,
    allowLiveCli: options.allowLiveCli ?? false,
    autoStartDaemon: options.autoStartDaemon ?? false,
    bus,
    store,
    wiki,
    wikiLibrarian,
    proxy,
    daemon,
    eventPoller,
    oauthManager,
    gmailPoller,
    secretVault,
    sandboxRegistry,
    sandboxManager,
    activeRunsByCrew,
    pendingWrites,
    sessionStore,
    validSessionTokens,
    usedInvites,
    resolveCaller,
    readGitHubCliToken: options.readGitHubCliToken ?? readGitHubCliToken,
    getState: () => state,
    setState: (next) => {
      const changed = next.crews !== state.crews || next.sandboxPools !== state.sandboxPools;
      state = next;
      if (changed) viewer.revalidate();
    },
    getOrgMeta: () => orgMeta,
    setOrgMeta: (next) => {
      orgMeta = next;
    },
    getMcpServers: () => mcpServers,
    setMcpServers: (next) => {
      mcpServers = next;
    },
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
    getTeamConnectorAccounts: (teamIdOrSlug) => {
      const slug = teamSlug(teamIdOrSlug);
      return slug ? (teamConnectorAccounts[slug] ?? {}) : {};
    },
    setTeamConnectorAccount: (teamIdOrSlug, connector, account) => {
      const slug = teamSlug(teamIdOrSlug);
      if (!slug) {
        return;
      }
      const prev = teamConnectorAccounts[slug] ?? {};
      if (account) {
        teamConnectorAccounts = {
          ...teamConnectorAccounts,
          [slug]: { ...prev, [connector]: account },
        };
      } else {
        const { [connector]: _removed, ...rest } = prev;
        teamConnectorAccounts = { ...teamConnectorAccounts, [slug]: rest };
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
    getPublicUrl: () => publicUrlOverride || controlPlaneUrl,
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
    getRequireSignedWebhooks: () => requireSignedWebhooks,
    setRequireSignedWebhooks: (next) => {
      requireSignedWebhooks = next;
    },
    persist,
    signInvite: inviteSigner.sign,
    verifyInvite: inviteSigner.verify,
  };

  const viewer = createDesktopViewer(ctx);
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
          crews: state.crews.length,
          openInbox: state.inbox.filter((i) => i.status === "open").length,
          busSeq: bus.replay(1).length,
        });
        return;
      }

      if (await handleWebhookRoutes(ctx, req, res, method, path)) {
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
      const oauthScope = url.searchParams.get("scope");
      const isBootstrapPublic =
        path === "/api/org" ||
        path === "/api/org/setup" ||
        path === "/api/auth/join" ||
        path === "/api/doctor" ||
        path === "/api/sandboxes/providers" ||
        (method === "GET" &&
          path === "/api/oauth/providers" &&
          oauthScope !== "personal" &&
          oauthScope !== "team");
      if (options.requireAuth && !isBootstrapPublic && !caller) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }

      const desktop = /^\/api\/crews\/([^/]+)\/agents\/([^/]+)\/desktop$/.exec(path);
      if (method === "POST" && desktop?.[1] && desktop[2]) {
        await viewer.open(req, res, decodeURIComponent(desktop[1]), decodeURIComponent(desktop[2]));
        return;
      }

      if (method === "GET" && path === "/api/auth/me") {
        const effective = caller ?? {
          userId: state.orgMembers[0]?.id ?? "usr_admin",
          name: orgMeta.adminName ?? state.orgMembers[0]?.name ?? "Org Admin",
          role: "admin" as const,
          teams: orgMeta.teams,
          createdAtMs: 0,
        };
        sendJson(res, 200, { session: effective });
        return;
      }

      if (method === "POST" && path === "/api/auth/logout") {
        const rawTok = extractRequestToken(req);
        const revoked = rawTok ? sessionStore.revoke(rawTok) : false;
        // The installation admin token cannot be revoked by logout.
        if (rawTok && !revoked) viewer.revalidate(rawTok);
        sendJson(res, 200, { ok: true, revoked });
        return;
      }

      if (method === "GET" && path === "/api/state") {
        sendJson(res, 200, filterStateForCaller(state, caller));
        return;
      }
      if (method === "GET" && path === "/api/events") {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        res.write(": connected\n\n");
        const rawTok = extractRequestToken(req, queryToken);
        sseClients.set(res, { rawToken: rawTok, fallbackSession: caller });
        const dropClient = () => sseClients.delete(res);
        req.on("close", dropClient);
        res.on("error", dropClient);
        res.on("close", dropClient);
        return;
      }

      if (
        (await handleWebhookAdminRoutes(ctx, req, res, method, path)) ||
        (await handlePublicOAuthRoutes(ctx, req, res, method, path, url)) ||
        (await handlePublicSetupRoutes(ctx, req, res, method, path, url)) ||
        (await handlePublicCrewRoutes(ctx, req, res, method, path)) ||
        (await handlePublicOrgRoutes(ctx, req, res, method, path, url))
      ) {
        return;
      }

      if (
        (await handleChatRoutes(ctx, req, res, method, path)) ||
        (await handleMutatingOAuthRoutes(ctx, req, res, method, path)) ||
        (await handleMutatingSetupRoutes(ctx, req, res, method, path)) ||
        (await handleMutatingCrewRoutes(ctx, req, res, method, path)) ||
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
    store,
    wiki,
    wikiLibrarian,
    proxy,
    daemon,
    eventPoller,
    oauthManager,
    gmailPoller,
    secretVault,
    sessionStore,
    adminToken,
    getState: () => state,
    getOrgMeta: () => orgMeta,
    registerActiveRun(crewId, runId) {
      const set = activeRunsByCrew.get(crewId) ?? new Set<string>();
      set.add(runId);
      activeRunsByCrew.set(crewId, set);
    },
    async listen(port, host = "127.0.0.1") {
      server = createServer((req, res) => void handleRequest(req, res));
      viewer.attach(server);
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
      if (options.autoStartDaemon) {
        daemon.start();
        if (options.enableEventPoller !== false) {
          eventPoller.start();
          gmailPoller.start();
        }
      }
      if (orgMeta.initialized) {
        wikiLibrarian.syncMissingConnectors();
      }
      return controlPlaneUrl;
    },
    async close() {
      gmailPoller.stop();
      eventPoller.stop();
      daemon.stop();
      await daemon.waitForIdleMetaLoops();
      viewer.close();
      await sandboxManager.disposeAll();
      await codeModeBridge.close();
      for (const client of sseClients.keys()) {
        client.end();
      }
      sseClients.clear();
      await proxy.close();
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
