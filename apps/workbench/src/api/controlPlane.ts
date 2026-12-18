import type {
  AutonomyTier,
  Crew,
  CrewAccessConfig,
  CrewDevEnvironment,
  CrewModelTier,
  CrewPlan,
  CrewStatus,
  GlobalBusEvent,
  HarnessArtifact,
  HorizonWorkbenchState,
  InboxResolutionInput,
  OrgMember,
  RefiningScenario,
  Responsibility,
  SandboxPool,
  ScheduleTrigger,
  SessionRecord,
  SessionThread,
  ThreadMessage,
  ThreadScope,
  WorkItem,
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
  | "llm_unavailable"
  | "llm_error"
  | "empty_message"
  | "bad_request"
  | "server_error";

export type ApiResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: ApiError; readonly message?: string };

export interface CrewTimerEntry {
  readonly crewId: string;
  readonly workItemId?: string;
  readonly programId?: string;
  readonly triggerId: string;
  readonly trigger: ScheduleTrigger;
  readonly dueAt: number;
  readonly runCount?: number;
  readonly label?: string;
}

export interface CrewTasksResponse {
  readonly workItems: readonly WorkItem[];
  readonly timers: readonly CrewTimerEntry[];
}

export interface Health {
  readonly status: string;
  readonly crews: number;
  readonly openInbox: number;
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

export interface Org {
  readonly initialized: boolean;
  readonly orgName: string;
  readonly teams: readonly string[];
  readonly adminName?: string;
}

export interface OrgSetupInput {
  readonly orgName: string;
  readonly adminName: string;
  readonly adminEmail?: string;
  readonly teams: readonly string[];
  readonly loadSamples: boolean;
}

export type ModelProvider = "anthropic" | "openai" | "gemini" | "ollama" | "openrouter";
export type ModelMode = "cli" | "api_key" | "local";
export type ReasoningEffort = "low" | "medium" | "high" | "xhigh" | "max";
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

export type ConnectorScope = "service" | "team" | "personal";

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

export interface GmailPollerStatus {
  readonly running: boolean;
  readonly intervalMs: number;
  readonly lastPollAtMs: number | null;
  readonly lastHistoryId: string | null;
  readonly trackedAccounts: readonly string[];
  readonly pushActive: boolean;
}
export type McpToolPermission = "ask_inbox" | "allow" | "disabled";

export interface ConnectorStatusEntry {
  readonly connected: boolean;
  readonly account?: string;
}

export interface CrewPatch {
  readonly status?: CrewStatus;
  readonly autonomy?: AutonomyTier;
  readonly modelTier?: CrewModelTier;
  readonly guardrails?: readonly string[];
  readonly pausedGuardrails?: readonly string[];
  readonly nudges?: readonly string[];
  readonly dailyBudgetUsd?: number;
  readonly ownerId?: string;
  readonly collaboratorIds?: readonly string[];
  readonly channels?: readonly string[];
  readonly sharedTeams?: readonly string[];
  readonly personalToSharedPolicy?: CrewAccessConfig["personalToSharedPolicy"];
  readonly sandboxPoolId?: string;
  readonly responsibilities?: readonly Responsibility[];
  readonly devEnvironment?: CrewDevEnvironment;
  readonly archived?: boolean;
  readonly rollbackProposalId?: string;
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

export interface SlackDirectoryResponse {
  readonly connected: boolean;
  readonly members: readonly SlackDirectoryMember[];
  readonly channels: readonly SlackDirectoryChannel[];
  readonly warnings?: readonly string[];
}

export interface CrewChatResponse {
  readonly ok: true;
  readonly thread: SessionThread;
  readonly reply: ThreadMessage;
  readonly appliedNudge?: string;
  readonly liveRunActive: boolean;
  readonly source: "llm" | "fallback";
}

export type WorkspaceChatMode = "inspect" | "guide" | "configure";

export interface WorkspaceChatHistoryTurn {
  readonly role: "user" | "assistant";
  readonly content: string;
}

export interface WorkspaceChatAttachment {
  readonly name: string;
  readonly content: string;
}

export interface WorkspaceChatActionReceipt {
  readonly type: string;
  readonly label: string;
  readonly summary: string;
  readonly ok: boolean;
  readonly error?: string;
  readonly crewId?: string;
  readonly route?: string;
}

export interface WorkspaceChatReference {
  readonly label: string;
  readonly route: string;
}

export interface WorkspaceChatSnapshotSummary {
  readonly scope: "workspace" | "crew";
  readonly crewId: string | null;
  readonly crewName?: string;
  readonly crewsTotal: number;
  readonly runningCrews: number;
  readonly spentTodayUsd: number;
  readonly spentThisMonthUsd: number;
  readonly monthlyCapUsd: number;
  readonly openInboxCount: number;
  readonly pendingProposalsCount: number;
  readonly capturedAtMs: number;
}

export interface WorkspaceChatResponse {
  readonly ok: true;
  readonly reply: string;
  readonly mode: WorkspaceChatMode;
  readonly crewId: string | null;
  readonly model: string;
  readonly executedActions: readonly WorkspaceChatActionReceipt[];
  readonly references: readonly WorkspaceChatReference[];
  readonly snapshotSummary: WorkspaceChatSnapshotSummary;
  readonly updatedState?: HorizonWorkbenchState;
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
  readonly permission: McpToolPermission;
}

export interface ConnectedMcpServer {
  readonly id: string;
  readonly name: string;
  readonly logoId: ProviderLogoId;
  readonly url: string;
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
    readonly wikiModel?: ModelSelection;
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

export interface WebhookConfigResponse {
  readonly publicUrl: string;
  readonly urls: {
    readonly github: string;
    readonly slack: string;
    readonly event: string;
  };
  readonly secrets: {
    readonly github: boolean;
    readonly slack: boolean;
    readonly generic: boolean;
  };
  readonly requireSignedWebhooks: boolean;
  readonly poller: {
    readonly running: boolean;
    readonly intervalMs: number;
    readonly lastPollAtMs: number | null;
    readonly trackedRepos: readonly string[];
    readonly liveWebhookRepos: readonly string[];
  };
}

const KNOWN_ERRORS: readonly ApiError[] = [
  "invalid_invite",
  "invite_expired",
  "invite_used",
  "team_access_denied",
  "llm_unavailable",
  "llm_error",
  "empty_message",
];

export function createControlPlane(baseUrl: string = API_BASE, fetchImpl: typeof fetch = fetch) {
  let token: string | null = null;

  async function call<T>(path: string, init?: RequestInit): Promise<ApiResult<T>> {
    let res: Response;
    try {
      res = await fetchImpl(`${baseUrl}${path}`, {
        ...init,
        headers: {
          "content-type": "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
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
    return {
      ok: false,
      error: known ?? byStatus ?? (res.status < 500 ? "bad_request" : "server_error"),
      ...(message ? { message } : {}),
    };
  }

  const post = <T>(path: string, body: object) =>
    call<T>(path, { method: "POST", body: JSON.stringify(body) });
  const patch = <T>(path: string, body: object) =>
    call<T>(path, { method: "PATCH", body: JSON.stringify(body) });
  const crewPath = (crewId: string, action: string) =>
    `/api/crews/${encodeURIComponent(crewId)}/${action}`;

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
    async probe(timeoutMs = 1200): Promise<Health | null> {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const result = await call<Health>("/api/health", { signal: controller.signal });
      clearTimeout(timer);
      return result.ok ? result.data : null;
    },
    getState: () => call<HorizonWorkbenchState>("/api/state"),
    setStatus: (crewId: string, status: CrewStatus) => post(crewPath(crewId, "status"), { status }),
    patchCrew: (crewId: string, body: CrewPatch) =>
      patch<{ ok: true }>(`/api/crews/${encodeURIComponent(crewId)}`, body),
    runCrewNow: (crewId: string) =>
      post<{ ok: true; session?: unknown }>(crewPath(crewId, "tick"), {}),
    runMetaLoopNow: (crewId: string) => post<{ ok: true }>(crewPath(crewId, "meta-loop"), {}),
    listCrewSessions: (crewId: string) =>
      call<{ sessions: readonly SessionRecord[] }>(crewPath(crewId, "sessions")),
    listCrewTasks: (crewId: string) => call<CrewTasksResponse>(crewPath(crewId, "tasks")),
    nudge: (crewId: string, text: string) =>
      post<{ ok: true; text: string; liveApplied?: boolean }>(crewPath(crewId, "nudge"), { text }),
    clearNudge: (crewId: string, text: string) =>
      post<{ ok: true; text: string }>(crewPath(crewId, "nudge/clear"), { text }),
    createCrewThread: (
      crewId: string,
      input?: {
        readonly title?: string;
        readonly scope?: ThreadScope;
        readonly ownerId?: string;
      },
    ) => post<{ ok: true; thread: SessionThread }>(crewPath(crewId, "threads"), input ?? {}),
    sendCrewThreadMessage: (
      crewId: string,
      threadId: string,
      input: {
        readonly text: string;
        readonly authorId?: string;
        readonly steer?: boolean;
      },
    ) =>
      post<CrewChatResponse>(
        `${crewPath(crewId, "threads")}/${encodeURIComponent(threadId)}/messages`,
        input,
      ),
    chatWithCrew: (
      crewId: string,
      input: {
        readonly text: string;
        readonly threadId?: string;
        readonly ownerId?: string;
        readonly scope?: ThreadScope;
        readonly steer?: boolean;
      },
    ) => post<CrewChatResponse>(crewPath(crewId, "chat"), input),
    postWorkspaceChat: (input: {
      readonly message: string;
      readonly crewId?: string | null;
      readonly mode?: WorkspaceChatMode;
      readonly history?: readonly WorkspaceChatHistoryTurn[];
      readonly attachments?: readonly WorkspaceChatAttachment[];
    }) => post<WorkspaceChatResponse>("/api/chat", input),
    planCrew: (goal: string) =>
      post<{ plan: CrewPlan; source: "llm" | "fallback" }>("/api/crews/plan", {
        goal,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
      }),
    refineCrewPlan: (plan: CrewPlan, message: string, slackChannels?: readonly string[]) =>
      post<{ plan: CrewPlan; reply: string; source: "llm" | "fallback" }>(
        "/api/crews/plan/refine",
        {
          plan,
          message,
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
          ...(slackChannels ? { slackChannels } : {}),
        },
      ),
    createCrew: (
      crew: Crew,
      extras?: {
        readonly artifacts?: readonly HarnessArtifact[];
        readonly scenarios?: readonly RefiningScenario[];
      },
    ) => post<{ ok: true; crew: Crew }>("/api/crews", { crew, ...extras }),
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
    listMcpServers: () =>
      call<{
        presets: readonly McpPreset[];
        servers: readonly ConnectedMcpServer[];
      }>("/api/mcp/servers"),
    connectMcpServer: (input: {
      readonly presetId?: string;
      readonly name?: string;
      readonly url?: string;
      readonly token?: string;
    }) => post<{ ok: true; server: ConnectedMcpServer }>("/api/mcp/servers", input),
    setMcpToolPermission: (serverId: string, toolName: string, permission: McpToolPermission) =>
      post<{ ok: true }>(`/api/mcp/servers/${encodeURIComponent(serverId)}/permissions`, {
        toolName,
        permission,
      }),
    resolveInbox: ({ itemId, ...rest }: InboxResolutionInput) =>
      post<{
        readonly ok: true;
        readonly executedSummary?: string;
        readonly executedWrite?: {
          readonly tool: string;
          readonly result: unknown;
          readonly alreadyExecuted: boolean;
        };
      }>(`/api/inbox/${encodeURIComponent(itemId)}/resolve`, rest),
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
    listTeams: () => call<{ readonly teams: readonly string[] }>("/api/org/teams"),
    createTeam: (name: string) =>
      post<{ readonly ok: true; readonly teams: readonly string[] }>("/api/org/teams", { name }),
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
    async getDoctor(): Promise<ApiResult<Doctor>> {
      const result = await call<Partial<Doctor> & Omit<Doctor, "clis" | "ollamaModels">>(
        "/api/doctor",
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
    getWebhookConfig: () => call<WebhookConfigResponse>("/api/webhooks/config"),
    updateWebhookConfig: (input: {
      readonly publicUrl?: string;
      readonly requireSignedWebhooks?: boolean;
      readonly githubSecret?: string;
      readonly slackSecret?: string;
      readonly genericSecret?: string;
    }) => post<{ ok: true } & Omit<WebhookConfigResponse, "poller">>("/api/webhooks/config", input),
    triggerWebhookPoll: () =>
      post<{
        readonly ok: true;
        readonly polledRepos: readonly string[];
        readonly newEvents: number;
        readonly notModified: number;
        readonly poller: WebhookConfigResponse["poller"];
      }>("/api/webhooks/poll", {}),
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
      readonly wikiModel?: ModelSelection | null;
    }) => post<{ ok: true; orgModel: OrgModelStatus["orgModel"] }>("/api/models/config", input),
    getConnectorStatus: (opts?: { readonly scope?: ConnectorScope; readonly teamId?: string }) => {
      if (!opts?.scope || opts.scope === "service") {
        return call<{ readonly connected: Record<ConnectorId, ConnectorStatusEntry> }>(
          "/api/connectors/status",
        );
      }
      const qs = new URLSearchParams({
        scope: opts.scope,
        ...(opts.teamId ? { teamId: opts.teamId } : {}),
      });
      return call<{
        readonly scope?: ConnectorScope;
        readonly teamId?: string;
        readonly userId?: string;
        readonly connected: Record<ConnectorId, ConnectorStatusEntry>;
      }>(`/api/connectors/status?${qs.toString()}`);
    },
    connectGitHubCli: (opts?: { readonly scope?: ConnectorScope; readonly teamId?: string }) =>
      post<CheckResult>("/api/connectors/test", {
        connector: "github",
        mode: "cli",
        ...(opts?.scope && opts.scope !== "service" ? { scope: opts.scope } : {}),
        ...(opts?.teamId ? { teamId: opts.teamId } : {}),
      }),
    testConnector: (
      connector: ConnectorId,
      secret: string,
      opts?: { readonly scope?: ConnectorScope; readonly teamId?: string },
    ) =>
      post<CheckResult>("/api/connectors/test", {
        connector,
        token: secret,
        ...(opts?.scope && opts.scope !== "service" ? { scope: opts.scope } : {}),
        ...(opts?.teamId ? { teamId: opts.teamId } : {}),
      }),
    disconnectConnector: (
      connector: ConnectorId,
      opts?: { readonly scope?: ConnectorScope; readonly teamId?: string },
    ) =>
      post<{
        readonly ok: true;
        readonly disconnected: boolean;
        readonly connector: ConnectorId;
        readonly scope: ConnectorScope;
        readonly teamId?: string;
      }>("/api/connectors/disconnect", {
        connector,
        ...(opts?.scope && opts.scope !== "service" ? { scope: opts.scope } : {}),
        ...(opts?.teamId ? { teamId: opts.teamId } : {}),
      }),
    listOAuthProviders: (scope: ConnectorScope = "service", userId?: string, teamId?: string) => {
      const qs = new URLSearchParams({
        scope,
        ...(userId ? { userId } : {}),
        ...(teamId ? { teamId } : {}),
      });
      return call<{
        readonly providers: readonly OAuthProviderStatus[];
        readonly gmailPoller: GmailPollerStatus;
      }>(`/api/oauth/providers?${qs.toString()}`);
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
        readonly services?: readonly ConnectorId[];
        readonly scope?: ConnectorScope;
        readonly userId?: string;
        readonly teamId?: string;
        readonly label?: string;
      },
    ) =>
      post<{
        readonly ok: true;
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
        readonly teamId?: string;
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
        readonly teamId?: string;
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
        readonly teamId?: string;
        readonly accountId?: string;
      },
    ) =>
      post<{
        readonly ok: true;
        readonly disconnected: boolean;
        readonly removed: readonly ConnectorId[];
        readonly provider?: OAuthProviderStatus;
      }>(`/api/oauth/${encodeURIComponent(providerId)}/disconnect`, opts ?? {}),
    pollGmailNow: () =>
      post<{
        readonly ok: true;
        readonly connected: boolean;
        readonly polledAccounts: readonly string[];
        readonly newMessages: number;
        readonly historyId: string | null;
        readonly poller: GmailPollerStatus;
      }>("/api/oauth/gmail/poll", {}),
    listWikiPages: () =>
      call<{
        readonly pages: readonly WikiPageSummary[];
        readonly lint: WikiLintSummary;
        readonly log: readonly string[];
        readonly schema: string;
      }>("/api/wiki/pages"),
    searchWiki: (q: string) =>
      call<{ readonly hits: readonly WikiPageSummary[] }>(
        `/api/wiki/search?q=${encodeURIComponent(q)}`,
      ),
    getWikiPage: (path: string) =>
      call<{ readonly page: WikiPageDetail }>(`/api/wiki/page?path=${encodeURIComponent(path)}`),
    saveWikiPage: (input: {
      readonly path: string;
      readonly title: string;
      readonly body: string;
      readonly summary?: string;
    }) =>
      call<{ readonly ok: true; readonly page: WikiPageDetail }>("/api/wiki/page", {
        method: "PUT",
        body: JSON.stringify(input),
      }),
    bootstrapWiki: () =>
      post<{
        readonly ok: true;
        readonly archivedSources: readonly string[];
        readonly writtenPages: readonly string[];
        readonly detail: string;
      }>("/api/wiki/bootstrap", {}),
    ingestWiki: (input: {
      readonly title: string;
      readonly content: string;
      readonly namespaceHint?: string;
    }) =>
      post<{
        readonly ok: true;
        readonly skipped: boolean;
        readonly reason: string;
        readonly rawPath: string;
        readonly updatedPages: readonly string[];
      }>("/api/wiki/ingest", input),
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

export function mergeServerState(
  local: HorizonWorkbenchState,
  server: HorizonWorkbenchState,
): HorizonWorkbenchState {
  const localIds = new Set(local.crews.map((c) => c.id));
  const mergedCrews = local.crews.map((c) => {
    const remote = server.crews.find((s) => s.id === c.id);
    return remote
      ? {
          ...c,
          status: remote.status,
          modelTier: remote.modelTier ?? c.modelTier,
          responsibilities: remote.responsibilities,
          goal: remote.goal,
          evalPassRate: remote.evalPassRate,
          spentTodayUsd: remote.spentTodayUsd,
          ...(remote.spentDate !== undefined ? { spentDate: remote.spentDate } : {}),
          harnessVersion: remote.harnessVersion,
          codeShareHistory: remote.codeShareHistory,
          codeShareTimestamps: remote.codeShareTimestamps,
          fleet: remote.fleet ?? c.fleet,
          access: remote.access,
          ...(remote.ownerId !== undefined
            ? { ownerId: remote.ownerId }
            : c.ownerId !== undefined
              ? { ownerId: c.ownerId }
              : {}),
          ...(remote.collaboratorIds !== undefined
            ? { collaboratorIds: remote.collaboratorIds }
            : c.collaboratorIds !== undefined
              ? { collaboratorIds: c.collaboratorIds }
              : {}),
          ...(remote.channels !== undefined
            ? { channels: remote.channels }
            : c.channels !== undefined
              ? { channels: c.channels }
              : {}),
          ...(remote.devEnvironment !== undefined
            ? { devEnvironment: remote.devEnvironment }
            : c.devEnvironment !== undefined
              ? { devEnvironment: c.devEnvironment }
              : {}),
          ...(remote.nudges !== undefined ? { nudges: remote.nudges } : {}),
        }
      : c;
  });
  const addedCrews = server.crews.filter((s) => !localIds.has(s.id));
  const mergedThreads = server.threads.map((st) => {
    const lt = local.threads.find((t) => t.id === st.id);
    return lt && lt.messages.length > st.messages.length ? lt : st;
  });
  return {
    ...local,
    hostAppliance: server.hostAppliance,
    crews: [...mergedCrews, ...addedCrews],
    artifacts: server.artifacts,
    workingNow: server.workingNow,
    metaProposals: server.metaProposals,
    sandboxPools: server.sandboxPools,
    defaultSandboxPoolId: server.defaultSandboxPoolId,
    modelRoutes: server.modelRoutes,
    inbox: server.inbox,
    orgMembers: server.orgMembers,
    threads: mergedThreads,
    proceduralMemory: server.proceduralMemory,
    decisionLedger: server.decisionLedger,
  };
}

export function toBusEvent(evt: WireBusEvent): GlobalBusEvent {
  return {
    id: `bus_${evt.seq}`,
    timestamp: new Date(evt.timestampMs).toISOString().slice(11, 19),
    topic: evt.topic,
    sourcePrincipal: evt.sourcePrincipal,
    targetScope: evt.targetScope,
    boundaryStatus: "allowed",
    summary: `${evt.topic.replaceAll(".", " ")} · ${evt.targetScope}`,
    payloadPreview: JSON.stringify(evt.payload),
  };
}
