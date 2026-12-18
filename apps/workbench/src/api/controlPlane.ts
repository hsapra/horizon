import type {
  CrewAudience,
  Goal,
  GoalAction,
  HorizonWorkbenchState,
  OrgMember,
  SandboxPool,
} from "@horizon/core";
import type { ProviderLogoId } from "../components/ProviderLogo";

export function resolveApiBase(envUrl: string | undefined, port: string): string {
  return envUrl ?? (port === "5173" ? "http://127.0.0.1:4310" : "");
}

export const API_BASE: string = resolveApiBase(
  import.meta.env.VITE_HORIZON_API_URL,
  typeof location === "undefined" ? "" : location.port,
);

export type ApiError =
  | "offline"
  | "unauthorized"
  | "forbidden"
  | "team_access_denied"
  | "not_found"
  | "conflict"
  | "invalid_invite"
  | "invite_expired"
  | "invite_used"
  | "bad_request"
  | "server_error";

export type ApiResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: ApiError; readonly message?: string };

export interface Health {
  readonly status: string;
  readonly busSeq: number;
}

export type InviteRole = "admin" | "builder" | "member";

export interface Invite {
  readonly token: string;
  readonly joinPath: string;
  readonly expiresAtMs: number;
}

export interface JoinSession {
  readonly userId: string;
  readonly name: string;
  readonly role: InviteRole;
  readonly team: string;
  readonly teams?: readonly string[];
}

export interface AuthenticatedSession {
  readonly userId: string;
  readonly name: string;
  readonly role: InviteRole;
  readonly teams: readonly string[];
  readonly createdAtMs: number;
}

export interface WikiPageSummary {
  readonly path: string;
  readonly title: string;
  readonly visibility: string;
  readonly snippet: string;
  readonly summary?: string;
  readonly tags?: readonly string[];
  readonly sources?: readonly string[];
  readonly ownerCrew?: string;
  readonly updatedAt?: string;
  readonly backlinkCount?: number;
  readonly score?: number;
}

export interface WikiPageDetail extends WikiPageSummary {
  readonly body: string;
  readonly status?: "active" | "needs_review" | "superseded";
  readonly links: readonly string[];
  readonly backlinks: readonly string[];
}

export interface WikiLintSummary {
  readonly totalPages: number;
  readonly orphanPages: readonly string[];
  readonly thinPages: readonly string[];
  readonly brokenLinks: readonly { readonly from: string; readonly target: string }[];
  readonly contradictions: readonly { readonly path: string; readonly title: string }[];
}

export interface WireBusEvent {
  readonly seq: number;
  readonly timestampMs: number;
  readonly topic: string;
  readonly sourcePrincipal: string;
  readonly targetScope: string;
  readonly payload: Record<string, unknown>;
}

export interface SlackManagedTeam {
  readonly id: string;
  readonly name: string;
  readonly handle?: string;
}

export interface Org {
  readonly initialized: boolean;
  readonly orgName: string;
  readonly teams: readonly string[];
  readonly slackTeams?: readonly SlackManagedTeam[];
  readonly adminName?: string;
}

export interface OrgSetupInput {
  readonly orgName: string;
  readonly adminName: string;
  readonly adminEmail?: string;
  readonly teams: readonly string[];
}

export type ModelProvider = "anthropic" | "openai" | "gemini" | "ollama" | "openrouter";
export type ModelMode = "cli" | "api_key" | "local";
export type ReasoningEffort = "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | "persistent";
export type SpeedMode = "standard" | "fast";
type CliProvider = "anthropic" | "openai" | "gemini";

export interface CliCheck {
  readonly id: CliProvider;
  readonly binary: "claude" | "codex" | "agy" | "gemini";
  readonly installed: boolean;
  readonly authenticated: boolean;
  readonly loginCommand: string;
  readonly models?: readonly CliModel[];
}

export interface CliModel {
  readonly id: string;
  readonly label: string;
  readonly efforts: readonly { readonly effort: ReasoningEffort; readonly modelId: string }[];
}

export interface Doctor {
  readonly nodeVersion: string;
  readonly nodeOk: boolean;
  readonly sandbox: { readonly kind: string; readonly binary: string } | null;
  readonly ollamaReachable: boolean;
  readonly ollamaModels: readonly string[];
  readonly proxyActive: boolean;
  readonly clis: readonly CliCheck[];
  readonly githubCli?: {
    readonly installed: boolean;
    readonly authenticated: boolean;
    readonly login?: string;
  };
}

const DEFAULT_CLIS: readonly CliCheck[] = [
  {
    id: "anthropic",
    binary: "claude",
    installed: false,
    authenticated: false,
    loginCommand: "claude auth login",
  },
  {
    id: "openai",
    binary: "codex",
    installed: false,
    authenticated: false,
    loginCommand: "codex login",
  },
  {
    id: "gemini",
    binary: "agy",
    installed: false,
    authenticated: false,
    loginCommand: "agy login",
  },
];

export interface ConfigField {
  readonly key: string;
  readonly label: string;
  readonly type: "string" | "secret" | "url" | "number";
  readonly required: boolean;
  readonly placeholder?: string;
}

export interface SandboxProviderManifest {
  readonly id: string;
  readonly displayName: string;
  readonly description: string;
  readonly logoId: ProviderLogoId;
  readonly isolation: "microvm" | "oci-container" | "remote-host";
  readonly outboundOnly: boolean;
  readonly supportsPauseResume: boolean;
  readonly configFields: readonly ConfigField[];
}

export type ConnectorId =
  | "slack"
  | "github"
  | "gmail"
  | "gcal"
  | "gdrive"
  | "teams"
  | "sentry"
  | "datadog"
  | "posthog"
  | "notion"
  | "airtable"
  | "hubspot"
  | "stripe"
  | "resend";

export type ConnectorScope = "service" | "personal";

export interface OAuthConnectedAccount {
  readonly id: string;
  readonly email: string;
  readonly label?: string;
  readonly scope: ConnectorScope;
  readonly ownerUserId?: string;
  readonly teamId?: string;
  readonly services: readonly ConnectorId[];
  readonly isDefault: boolean;
  readonly hasRefreshToken: boolean;
}

export interface OAuthProviderStatus {
  readonly id: string;
  readonly displayName: string;
  readonly description: string;
  readonly logoId: ProviderLogoId;
  readonly scope: ConnectorScope;
  readonly ownerUserId?: string;
  readonly teamId?: string;
  readonly services: readonly {
    readonly connectorId: ConnectorId;
    readonly label: string;
    readonly detail: string;
    readonly scopes: readonly string[];
    readonly enableApiUrl?: string;
    readonly connected: boolean;
  }[];
  readonly accounts: readonly OAuthConnectedAccount[];
  readonly redirectUri: string;
  readonly javascriptOrigin: string;
  readonly consoleLinks: readonly { readonly label: string; readonly url: string }[];
  readonly setupNote: string;
  readonly clientConfigured: boolean;
  readonly clientIdPreview?: string;
  readonly connected: boolean;
  readonly connectedConnectors: readonly ConnectorId[];
  readonly account?: string;
  readonly hasRefreshToken: boolean;
}

export type McpServerKind = "mcp" | "executor";

export interface ConnectorStatusEntry {
  readonly connected: boolean;
  readonly account?: string;
}

export interface SlackDirectoryMember {
  readonly slackUserId: string;
  readonly name: string;
  readonly email?: string;
  readonly title?: string;
}

export interface SlackDirectoryChannel {
  readonly id: string;
  readonly name: string;
  readonly isPrivate: boolean;
}

export interface SlackDirectoryUserGroup {
  readonly id: string;
  readonly name: string;
  readonly handle: string;
  readonly userIds: readonly string[];
}

export interface SlackDirectoryResponse {
  readonly connected: boolean;
  readonly members: readonly SlackDirectoryMember[];
  readonly channels: readonly SlackDirectoryChannel[];
  readonly userGroups?: readonly SlackDirectoryUserGroup[];
  readonly warnings?: readonly string[];
}

export interface McpPreset {
  readonly id: string;
  readonly name: string;
  readonly logoId: ProviderLogoId;
  readonly description: string;
  readonly defaultUrl: string;
  readonly authPlaceholder: string;
}

export interface McpTool {
  readonly name: string;
  readonly description: string;
  readonly effect: "read" | "write";
  readonly enabled: boolean;
  readonly inputSchema?: string;
}

export interface ConnectedMcpServer {
  readonly id: string;
  readonly name: string;
  readonly kind: McpServerKind;
  readonly scope: ConnectorScope;
  readonly ownerUserId?: string;
  readonly logoId: ProviderLogoId;
  readonly url: string;
  readonly hasToken?: boolean;
  readonly status: "connected" | "error";
  readonly tools: readonly McpTool[];
}

export interface ModelSelection {
  readonly provider: ModelProvider;
  readonly mode: ModelMode;
  readonly model?: string;
  readonly reasoningEffort?: ReasoningEffort;
  readonly speedMode?: SpeedMode;
}

export interface OrgModelStatus {
  readonly orgModel: ModelSelection & {
    readonly monthlyCapUsd: number;
  };
  readonly savedApiKeys: Readonly<Record<Exclude<ModelProvider, "ollama">, boolean>>;
}

export interface CheckResult {
  readonly healthy: boolean;
  readonly detail: string;
  readonly latencyMs?: number;
  readonly models?: readonly string[];
  readonly account?: string;
}

export interface SandboxPoolConfigResponse {
  readonly poolId: string;
  readonly providerId: string;
  readonly config: Record<string, string>;
  readonly savedSecrets: Record<string, boolean>;
}

const KNOWN_ERRORS: readonly ApiError[] = [
  "invalid_invite",
  "invite_expired",
  "invite_used",
  "team_access_denied",
];

export function createControlPlane(baseUrl: string = API_BASE, fetchImpl: typeof fetch = fetch) {
  let token: string | null = null;
  let onUnauthorized: (() => void) | null = null;

  async function call<T>(path: string, init?: RequestInit): Promise<ApiResult<T>> {
    const sentToken = token;
    let res: Response;
    try {
      res = await fetchImpl(`${baseUrl}${path}`, {
        ...init,
        headers: {
          "content-type": "application/json",
          ...(sentToken ? { authorization: `Bearer ${sentToken}` } : {}),
          ...init?.headers,
        },
      });
    } catch {
      return { ok: false, error: "offline" };
    }
    const body: unknown = await res.json().catch(() => null);
    if (res.ok) {
      return { ok: true, data: body as T };
    }
    const errBody = body as { error?: string; message?: string; detail?: string } | null;
    const code = errBody?.error;
    const rawMsg =
      typeof errBody?.message === "string" && errBody.message.trim()
        ? errBody.message.trim()
        : typeof errBody?.detail === "string" && errBody.detail.trim()
          ? errBody.detail.trim()
          : undefined;
    const message = rawMsg;
    const known = KNOWN_ERRORS.find((e) => e === code);
    const byStatus =
      ({ 401: "unauthorized", 403: "forbidden", 404: "not_found", 409: "conflict" } as const)[
        res.status as 401 | 403 | 404 | 409
      ] ?? null;
    const error = known ?? byStatus ?? (res.status < 500 ? "bad_request" : "server_error");
    if (error === "unauthorized" && token === sentToken) {
      token = null;
      onUnauthorized?.();
    }
    return {
      ok: false,
      error,
      ...(message ? { message } : {}),
    };
  }

  const post = <T>(path: string, body: object) =>
    call<T>(path, { method: "POST", body: JSON.stringify(body) });
  const patch = <T>(path: string, body: object) =>
    call<T>(path, { method: "PATCH", body: JSON.stringify(body) });
  function keepToken<T extends { readonly sessionToken?: string }>(
    result: ApiResult<T>,
  ): ApiResult<T> {
    if (result.ok && result.data.sessionToken) {
      token = result.data.sessionToken;
    }
    return result;
  }

  return {
    setToken(next: string | null) {
      token = next;
    },
    getToken: () => token,
    setOnUnauthorized(handler: (() => void) | null) {
      onUnauthorized = handler;
    },
    async probe(timeoutMs = 1200): Promise<Health | null> {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const result = await call<Health>("/api/health", { signal: controller.signal });
      clearTimeout(timer);
      return result.ok ? result.data : null;
    },
    getState: () => call<HorizonWorkbenchState>("/api/state"),
    listGoals: () => call<readonly Goal[]>("/api/goals"),
    createGoal: (
      objective: string,
      access?: { readonly viewers?: CrewAudience; readonly editors?: CrewAudience },
    ) =>
      post<Goal>("/api/goals", {
        objective,
        ...(access?.viewers ? { viewers: access.viewers } : {}),
        ...(access?.editors ? { editors: access.editors } : {}),
      }),
    updateGoalAccess: (
      id: string,
      access: { readonly viewers?: CrewAudience | null; readonly editors?: CrewAudience | null },
    ) => patch<Goal>(`/api/goals/${encodeURIComponent(id)}/access`, access),
    shareGoalCopy: (
      id: string,
      access: { readonly viewers?: CrewAudience; readonly editors?: CrewAudience },
    ) =>
      post<Goal>(`/api/goals/${encodeURIComponent(id)}/share-copy`, {
        ...(access.viewers ? { viewers: access.viewers } : {}),
        ...(access.editors ? { editors: access.editors } : {}),
      }),
    reviewLesson: (
      { id, revision }: Pick<Goal, "id" | "revision">,
      lesson: number,
      action: "share" | "withdraw",
    ) => post<Goal>(`/api/goals/${encodeURIComponent(id)}/${action}`, { revision, lesson }),
    updateGoal: (
      { id, revision }: Pick<Goal, "id" | "revision">,
      action: GoalAction,
      feedback?: string,
      budgetMicroUsd?: number,
    ) =>
      post<Goal>(`/api/goals/${encodeURIComponent(id)}/${action}`, {
        revision,
        feedback,
        budgetMicroUsd,
      }),
    setDefaultSandbox: (poolId: string) =>
      post<{ ok: true; defaultSandboxPoolId: string }>("/api/settings/default-sandbox", { poolId }),
    setOrgUrl: (url: string) => post<{ ok: true; url: string }>("/api/settings/org-url", { url }),
    addSandboxPool: (input: {
      readonly providerId: string;
      readonly name: string;
      readonly config: Record<string, string>;
      readonly maxMachines?: number;
    }) => post<{ ok: true; pool: SandboxPool }>("/api/sandboxes/pools", input),
    getSandboxPoolConfig: (poolId: string) =>
      call<SandboxPoolConfigResponse>(`/api/sandboxes/pools/${encodeURIComponent(poolId)}/config`),
    updateSandboxPool: (
      poolId: string,
      input: { readonly name?: string; readonly config: Record<string, string> },
    ) =>
      patch<{ ok: true; pool: SandboxPool; config: Record<string, string> }>(
        `/api/sandboxes/pools/${encodeURIComponent(poolId)}`,
        input,
      ),
    listMcpServers: (scope?: ConnectorScope) => {
      const qs = scope ? `?${new URLSearchParams({ scope }).toString()}` : "";
      return call<{
        presets: readonly McpPreset[];
        servers: readonly ConnectedMcpServer[];
      }>(`/api/mcp/servers${qs}`);
    },
    connectMcpServer: (input: {
      readonly presetId?: string;
      readonly id?: string;
      readonly name?: string;
      readonly url?: string;
      readonly token?: string;
      readonly scope?: ConnectorScope;
      readonly kind?: McpServerKind;
    }) => post<{ ok: true; server: ConnectedMcpServer }>("/api/mcp/servers", input),
    setMcpToolEnabled: (
      serverId: string,
      toolName: string,
      enabled: boolean,
      scope?: ConnectorScope,
    ) =>
      patch<{ ok: true; server: ConnectedMcpServer }>(
        `/api/mcp/servers/${encodeURIComponent(serverId)}/tools`,
        {
          toolName,
          enabled,
          ...(scope ? { scope } : {}),
        },
      ),
    removeMcpServer: (serverId: string, scope?: ConnectorScope) => {
      const qs = scope ? `?${new URLSearchParams({ scope }).toString()}` : "";
      return call<{
        readonly ok: true;
        readonly removed: true;
        readonly id: string;
        readonly scope: ConnectorScope;
      }>(`/api/mcp/servers/${encodeURIComponent(serverId)}${qs}`, { method: "DELETE" });
    },
    getSlackDirectory: () => call<SlackDirectoryResponse>("/api/connectors/slack/directory"),
    importSlackMembers: (
      members: readonly {
        readonly slackUserId: string;
        readonly name: string;
        readonly email?: string;
        readonly role: InviteRole;
        readonly team: string;
      }[],
    ) =>
      post<{
        readonly ok: true;
        readonly imported: readonly OrgMember[];
        readonly members: readonly OrgMember[];
        readonly teams: readonly string[];
      }>("/api/org/members/import-slack", { members }),
    getMe: () => call<{ readonly session: AuthenticatedSession }>("/api/auth/me"),
    listTeams: () =>
      call<{
        readonly teams: readonly string[];
        readonly slackTeams?: readonly SlackManagedTeam[];
      }>("/api/org/teams"),
    createTeam: (name: string) =>
      post<{ readonly ok: true; readonly teams: readonly string[] }>("/api/org/teams", { name }),
    importSlackTeams: (groupIds?: readonly string[]) =>
      post<{
        readonly ok: true;
        readonly teams: readonly string[];
        readonly slackTeams: readonly SlackManagedTeam[];
        readonly members: readonly OrgMember[];
        readonly syncedGroups: readonly SlackManagedTeam[];
        readonly skippedGroups?: readonly { readonly id: string; readonly name: string }[];
        readonly changedMemberIds: readonly string[];
      }>("/api/org/teams/import-slack", groupIds?.length ? { groupIds } : {}),
    addMember: (input: {
      readonly name: string;
      readonly role: InviteRole;
      readonly team: string;
      readonly teams?: readonly string[];
      readonly ttlMs?: number;
    }) =>
      post<{
        readonly ok: true;
        readonly member: OrgMember;
        readonly teams: readonly string[];
        readonly invite: Invite;
      }>("/api/org/members", input),
    updateMember: (
      memberId: string,
      input: {
        readonly team?: string;
        readonly teams?: readonly string[];
        readonly role?: InviteRole;
        readonly name?: string;
      },
    ) =>
      patch<{
        readonly ok: true;
        readonly member: OrgMember;
        readonly teams: readonly string[];
      }>(`/api/org/members/${encodeURIComponent(memberId)}`, input),
    removeMember: (memberId: string) =>
      call<{ readonly ok: true; readonly removedId: string }>(
        `/api/org/members/${encodeURIComponent(memberId)}`,
        { method: "DELETE" },
      ),
    invite: (role: InviteRole, team: string, ttlMs = 86_400_000) =>
      post<Invite>("/api/auth/invite", { role, team, ttlMs }),
    async join(invite: string, name: string): Promise<ApiResult<JoinSession>> {
      const result = keepToken(
        await post<{ session: JoinSession; sessionToken?: string }>("/api/auth/join", {
          token: invite,
          name,
        }),
      );
      return result.ok ? { ok: true, data: result.data.session } : result;
    },
    getOrg: () => call<Org>("/api/org"),
    setupOrg: async (input: OrgSetupInput) =>
      keepToken(
        await post<{ ok: true; orgName: string; sessionToken: string }>("/api/org/setup", input),
      ),
    async getDoctor(refresh = false): Promise<ApiResult<Doctor>> {
      const result = await call<Partial<Doctor> & Omit<Doctor, "clis" | "ollamaModels">>(
        refresh ? "/api/doctor?refresh=1" : "/api/doctor",
      );
      return result.ok
        ? {
            ok: true,
            data: {
              ...result.data,
              clis: result.data.clis ?? DEFAULT_CLIS,
              ollamaModels: result.data.ollamaModels ?? [],
            },
          }
        : result;
    },
    listSandboxProviders: () =>
      call<{ providers: readonly SandboxProviderManifest[] }>("/api/sandboxes/providers"),
    testSandboxProvider: (providerId: string, config: Record<string, string>, poolId?: string) =>
      post<CheckResult>("/api/sandboxes/test", {
        providerId,
        config,
        ...(poolId ? { poolId } : {}),
      }),
    createRunnerPairing: (controlPlaneUrl: string) =>
      post<{ pairingToken: string; command: string }>("/api/sandboxes/pairing", {
        controlPlaneUrl,
      }),
    testModelProvider: (input: {
      provider: ModelProvider;
      mode: ModelMode;
      apiKey?: string;
      baseUrl?: string;
    }) => post<CheckResult>("/api/models/test", input),
    getModelStatus: () => call<OrgModelStatus>("/api/models/status"),
    setModelConfig: (input: {
      readonly provider?: ModelProvider;
      readonly mode?: ModelMode;
      readonly model?: string;
      readonly reasoningEffort?: ReasoningEffort;
      readonly speedMode?: SpeedMode;
      readonly monthlyCapUsd?: number;
    }) => post<{ ok: true; orgModel: OrgModelStatus["orgModel"] }>("/api/models/config", input),
    getConnectorStatus: (scope?: ConnectorScope) => {
      const qs = scope ? `?${new URLSearchParams({ scope }).toString()}` : "";
      return call<{
        readonly userId?: string;
        readonly scope?: ConnectorScope;
        readonly connected: Record<ConnectorId, ConnectorStatusEntry>;
        readonly service?: Record<ConnectorId, ConnectorStatusEntry>;
      }>(`/api/connectors/status${qs}`);
    },
    connectGitHubCli: (scope?: ConnectorScope) =>
      post<CheckResult & { readonly scope?: ConnectorScope }>("/api/connectors/test", {
        connector: "github",
        mode: "cli",
        ...(scope ? { scope } : {}),
      }),
    testConnector: (connector: ConnectorId, secret: string, scope?: ConnectorScope) =>
      post<CheckResult & { readonly scope?: ConnectorScope }>("/api/connectors/test", {
        connector,
        token: secret,
        ...(scope ? { scope } : {}),
      }),
    disconnectConnector: (connector: ConnectorId, scope?: ConnectorScope) =>
      post<{
        readonly ok: true;
        readonly disconnected: boolean;
        readonly connector: ConnectorId;
        readonly scope: ConnectorScope;
      }>("/api/connectors/disconnect", {
        connector,
        ...(scope ? { scope } : {}),
      }),
    listOAuthProviders: (scope?: ConnectorScope) => {
      const qs = scope ? `?${new URLSearchParams({ scope }).toString()}` : "";
      return call<{
        readonly scope?: ConnectorScope;
        readonly providers: readonly OAuthProviderStatus[];
      }>(`/api/oauth/providers${qs}`);
    },
    saveOAuthConfig: (providerId: string, clientId: string, clientSecret: string) =>
      post<{ readonly ok: true; readonly provider?: OAuthProviderStatus }>("/api/oauth/config", {
        providerId,
        clientId,
        clientSecret,
      }),
    startOAuth: (
      providerId: string,
      opts?: {
        readonly scope?: ConnectorScope;
        readonly services?: readonly ConnectorId[];
        readonly userId?: string;
        readonly label?: string;
      },
    ) =>
      post<{
        readonly ok: true;
        readonly scope?: ConnectorScope;
        readonly authorizeUrl: string;
        readonly redirectUri: string;
        readonly state: string;
        readonly services: readonly ConnectorId[];
      }>("/api/oauth/start", { providerId, ...opts }),
    setDefaultOAuthAccount: (
      providerId: string,
      input: {
        readonly accountId: string;
        readonly scope?: ConnectorScope;
        readonly userId?: string;
      },
    ) =>
      post<{ readonly ok: true; readonly provider?: OAuthProviderStatus }>(
        `/api/oauth/${encodeURIComponent(providerId)}/default`,
        input,
      ),
    updateOAuthAccountLabel: (
      providerId: string,
      input: {
        readonly accountId: string;
        readonly label: string;
        readonly scope?: ConnectorScope;
        readonly userId?: string;
      },
    ) =>
      patch<{ readonly ok: true; readonly provider?: OAuthProviderStatus }>(
        `/api/oauth/${encodeURIComponent(providerId)}/account`,
        input,
      ),
    disconnectOAuth: (
      providerId: string,
      opts?: {
        readonly scope?: ConnectorScope;
        readonly userId?: string;
        readonly accountId?: string;
      },
    ) =>
      post<{
        readonly ok: true;
        readonly disconnected: boolean;
        readonly removed: readonly ConnectorId[];
        readonly provider?: OAuthProviderStatus;
      }>(`/api/oauth/${encodeURIComponent(providerId)}/disconnect`, opts ?? {}),
    listWikiPages: () =>
      call<{
        readonly pages: readonly WikiPageSummary[];
        readonly lint: WikiLintSummary;
        readonly schema: string;
      }>("/api/wiki/pages"),
    searchWiki: (q: string) =>
      call<{ readonly hits: readonly WikiPageSummary[] }>(
        `/api/wiki/search?q=${encodeURIComponent(q)}`,
      ),
    getWikiPage: (path: string) =>
      call<{ readonly page: WikiPageDetail }>(`/api/wiki/page?path=${encodeURIComponent(path)}`),
    saveWikiPage: (input: {
      readonly visibility: WikiPageDetail["visibility"];
      readonly path: string;
      readonly title: string;
      readonly body: string;
      readonly summary?: string;
    }) =>
      call<{ readonly ok: true; readonly page: WikiPageDetail }>("/api/wiki/page", {
        method: "PUT",
        body: JSON.stringify(input),
      }),
    lintWiki: () =>
      post<{
        readonly ok: true;
        readonly report: WikiLintSummary;
        readonly updatedPages: readonly string[];
      }>("/api/wiki/lint", {}),
    subscribe(onEvent: (event: WireBusEvent) => void): () => void {
      const qs = token ? `?token=${encodeURIComponent(token)}` : "";
      const source = new EventSource(`${baseUrl}/api/events${qs}`);
      source.addEventListener("bus", (e) => onEvent(JSON.parse((e as MessageEvent<string>).data)));
      return () => source.close();
    },
  };
}

export type ControlPlane = ReturnType<typeof createControlPlane>;
