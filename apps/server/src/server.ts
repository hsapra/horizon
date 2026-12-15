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
import type { PendingToolWrite } from "./crew-runner.js";
import { type CrewDaemon, createCrewDaemon } from "./daemon.js";
import { readGitHubCliToken } from "./doctor.js";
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
import {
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
import { createSandboxManager } from "./sandbox-manager.js";
import { type EncryptedHostVault, createEncryptedHostVault } from "./vault.js";
import { type WikiLibrarian, createWikiLibrarian } from "./wiki-librarian.js";

export interface ControlPlaneOptions {
  readonly dataDir: string;
  readonly nowMs?: () => number;
  readonly fetchImpl?: typeof fetch;
  readonly staticDir?: string;
  readonly allowedOrigins?: readonly string[];
  readonly requireAuth?: boolean;
  readonly adminToken?: string;
  readonly skipCliProbes?: boolean;
  readonly autoStartDaemon?: boolean;
  readonly daemonTickIntervalMs?: number;
  readonly metaLoopEveryNSessions?: number;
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
  readonly oauthManager: OAuthManager;
  readonly gmailPoller: GmailEventPoller;
  readonly secretVault: EncryptedHostVault;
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
  let controlPlaneUrl = "http://127.0.0.1:4310";
  const persist = () => {
    try {
      savePersistedData(options.dataDir, {
        org: orgMeta,
        state,
        mcpServers,
        orgModel,
        connectorAccounts,
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code ?? "ERR";
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[horizon-server] Failed to persist state (${code}): ${msg}\n`);
    }
  };

  const secretVault = createEncryptedHostVault(options.dataDir);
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
  const sandboxManager = createSandboxManager({
    dataDir: options.dataDir,
    secretVault,
    sandboxRegistry,
    getPools: () => state.sandboxPools,
    getControlPlaneUrl: () => controlPlaneUrl,
    skipContainerProbes: options.skipCliProbes ?? false,
  });
  const pendingWrites = new Map<string, PendingToolWrite>();
  const proxy = createHorizonProxyServer({
    credentials: {
      getServiceSecret: (c) => secretVault.getNamed(c) ?? secretVault.getById(c),
      getPersonalSecret: () => undefined,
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
      state = next;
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

  const oauthManager = createOAuthManager({
    secretVault,
    getBaseUrl: () => state.hostAppliance.tailscaleUrl || controlPlaneUrl,
    fetchImpl,
    nowMs,
  });

  const gmailPoller = createGmailEventPoller({
    oauthManager,
    bus,
    daemon,
    getState: () => state,
    fetchImpl,
    nowMs,
    allowLiveCli: options.allowLiveCli ?? false,
  });

  const activeRunsByCrew = new Map<string, Set<string>>();
  const sseClients = new Set<ServerResponse>();
  const inviteSigner = createInviteSigner(randomBytes(32));
  const usedInvites = new Set<string>();
  const adminToken = options.adminToken ?? `hrz_adm_${randomBytes(16).toString("hex")}`;
  const validSessionTokens = new Set<string>([adminToken]);
  let server: Server | null = null;

  bus.subscribe("*", (evt) => {
    const frame = `event: bus\ndata: ${JSON.stringify(evt)}\n\n`;
    for (const res of sseClients) {
      if (res.destroyed || res.writableEnded) {
        sseClients.delete(res);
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
    autoStartDaemon: options.autoStartDaemon ?? false,
    bus,
    store,
    wiki,
    wikiLibrarian,
    proxy,
    daemon,
    oauthManager,
    gmailPoller,
    secretVault,
    sandboxRegistry,
    sandboxManager,
    activeRunsByCrew,
    pendingWrites,
    validSessionTokens,
    usedInvites,
    readGitHubCliToken: options.readGitHubCliToken ?? readGitHubCliToken,
    getState: () => state,
    setState: (next) => {
      state = next;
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
      connectorAccounts = account
        ? { ...connectorAccounts, [connector]: account }
        : { ...connectorAccounts };
    },
    getControlPlaneUrl: () => controlPlaneUrl,
    persist,
    signInvite: inviteSigner.sign,
    verifyInvite: inviteSigner.verify,
  };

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
      if (method === "GET" && path === "/api/state") {
        sendJson(res, 200, state);
        return;
      }
      if (method === "GET" && path === "/api/events") {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        res.write(": connected\n\n");
        sseClients.add(res);
        const dropClient = () => sseClients.delete(res);
        req.on("close", dropClient);
        res.on("error", dropClient);
        res.on("close", dropClient);
        return;
      }

      if (
        (await handleWebhookRoutes(ctx, req, res, method, path)) ||
        (await handlePublicOAuthRoutes(ctx, req, res, method, path, url)) ||
        (await handlePublicSetupRoutes(ctx, req, res, method, path)) ||
        (await handlePublicCrewRoutes(ctx, req, res, method, path)) ||
        (await handlePublicOrgRoutes(ctx, req, res, method, path, url))
      ) {
        return;
      }

      if (
        (method === "POST" || method === "PATCH") &&
        options.requireAuth &&
        !isBearerAuthorized(req, validSessionTokens)
      ) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }

      if (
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
    oauthManager,
    gmailPoller,
    secretVault,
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
      await new Promise<void>((resolve, reject) => {
        server?.once("error", reject);
        server?.listen(port, host, () => resolve());
      });
      const addr = server.address() as AddressInfo;
      controlPlaneUrl = `http://${host}:${addr.port}`;
      if (!persisted && !orgMeta.initialized) {
        state = {
          ...state,
          hostAppliance: { ...state.hostAppliance, tailscaleUrl: controlPlaneUrl },
        };
      }
      if (options.autoStartDaemon) {
        daemon.start();
        gmailPoller.start();
      }
      if (orgMeta.initialized) {
        wikiLibrarian.syncMissingConnectors();
      }
      return controlPlaneUrl;
    },
    async close() {
      gmailPoller.stop();
      daemon.stop();
      await sandboxManager.disposeAll();
      for (const client of sseClients) {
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
