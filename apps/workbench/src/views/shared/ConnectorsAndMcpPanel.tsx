import { Check, Copy, ExternalLink } from "lucide-react";
import { useEffect, useState } from "react";
import type {
  ConnectorId,
  ConnectorStatusEntry,
  ControlPlane,
  Doctor,
  InviteRole,
} from "../../api/controlPlane";
import { ProviderLogo } from "../../components/ProviderLogo";
import { CheckLine, useCheck } from "./CheckLine";
import { McpPanel } from "./McpPanel";
import { OAuthConnectorsBand } from "./OAuthConnectorsBand";
import { Band, INPUT, Panel, Ready, Row, RowButton } from "./Rows";

const SURFACES: readonly {
  readonly id: ConnectorId;
  readonly name: string;
  readonly detail: string;
  readonly placeholder: string;
}[] = [
  { id: "slack", name: "Slack", detail: "Approvals and updates", placeholder: "xoxb-…" },
  { id: "github", name: "GitHub", detail: "Repos and pull requests", placeholder: "ghp_…" },
  {
    id: "teams",
    name: "Microsoft Teams",
    detail: "Approvals in channels",
    placeholder: "https://… webhook URL or bot token",
  },
];

const OBSERVABILITY: readonly {
  readonly id: ConnectorId;
  readonly name: string;
  readonly detail: string;
  readonly placeholder: string;
}[] = [
  {
    id: "sentry",
    name: "Sentry",
    detail: "Exceptions, stack traces, and releases",
    placeholder: "sntrys_…",
  },
  {
    id: "datadog",
    name: "Datadog",
    detail: "Logs, metrics, and alert monitors",
    placeholder: "apiKey:appKey (optional @us5.datadoghq.com)",
  },
  {
    id: "posthog",
    name: "PostHog",
    detail: "HogQL analytics, funnels, and feature flags",
    placeholder: "phx_… (optional #projectId@https://eu.posthog.com)",
  },
];

const BUSINESS: readonly {
  readonly id: ConnectorId;
  readonly name: string;
  readonly detail: string;
  readonly placeholder: string;
}[] = [
  { id: "notion", name: "Notion", detail: "Docs, wikis, and team databases", placeholder: "ntn_…" },
  {
    id: "airtable",
    name: "Airtable",
    detail: "Bases, trackers, and ops tables",
    placeholder: "pat…",
  },
  {
    id: "hubspot",
    name: "HubSpot",
    detail: "CRM contacts, deals, and notes",
    placeholder: "pat-na1-…",
  },
  {
    id: "stripe",
    name: "Stripe",
    detail: "Customers, invoices, and subscriptions",
    placeholder: "rk_live_… or sk_…",
  },
  { id: "resend", name: "Resend", detail: "Outbound email and digests", placeholder: "re_…" },
];

const SURFACE_GUIDES: Partial<
  Record<
    ConnectorId,
    {
      readonly linkLabel?: string;
      readonly linkUrl?: string;
      readonly steps: readonly string[];
    }
  >
> = {
  github: {
    linkLabel: "Create GitHub token",
    linkUrl: "https://github.com/settings/tokens/new?scopes=repo,read:user&description=Horizon",
    steps: [
      "Click “Create GitHub token” (scopes repo and read:user are pre-selected) and generate it.",
      "Paste the ghp_… token above and click Connect & test.",
    ],
  },
  teams: {
    steps: [
      "In Microsoft Teams, open the target channel → click “…” → Workflows.",
      "Choose “Post to a channel when a webhook request is received” and copy the generated https://… URL.",
      "Paste the webhook URL above and click Connect & test.",
    ],
  },
  sentry: {
    linkLabel: "Create Sentry token",
    linkUrl: "https://sentry.io/settings/account/api/auth-tokens/",
    steps: [
      "Click “Create Sentry token” with event:read, project:read, and event:write scopes.",
      "Paste the sntrys_… token above and click Connect & test.",
    ],
  },
  datadog: {
    linkLabel: "Open Datadog API keys",
    linkUrl: "https://app.datadoghq.com/organization-settings/api-keys",
    steps: [
      "Copy an API Key and an Application Key from Organization Settings.",
      "Paste them as apiKey:appKey above (add @datadoghq.eu or @us5.datadoghq.com if not on US1) and click Connect & test.",
    ],
  },
  posthog: {
    linkLabel: "Create PostHog API key",
    linkUrl: "https://us.posthog.com/settings/user-api-keys",
    steps: [
      "Create a Personal API Key with Query, Insight, and Feature Flag read scopes.",
      "Paste the phx_… key above (append @https://eu.posthog.com for EU cloud) and click Connect & test.",
    ],
  },
  notion: {
    linkLabel: "Create Notion integration",
    linkUrl: "https://www.notion.so/profile/integrations",
    steps: [
      "Create an internal integration and share target pages/databases with it in Notion.",
      "Copy the ntn_… Internal Integration Secret, paste it above, and click Connect & test.",
    ],
  },
  airtable: {
    linkLabel: "Create Airtable token",
    linkUrl: "https://airtable.com/create/tokens",
    steps: [
      "Create a Personal Access Token with schema.bases:read, data.records:read, and data.records:write.",
      "Paste the pat… token above and click Connect & test.",
    ],
  },
  hubspot: {
    linkLabel: "Open HubSpot private apps",
    linkUrl: "https://app.hubspot.com/private-apps",
    steps: [
      "Create a Private App with CRM contacts, deals, and notes scopes.",
      "Paste the pat-… access token above and click Connect & test.",
    ],
  },
  stripe: {
    linkLabel: "Create Stripe restricted key",
    linkUrl: "https://dashboard.stripe.com/apikeys/create",
    steps: [
      "Create a Restricted Key with read access to Customers, Invoices, and Subscriptions.",
      "Paste the rk_live_… (or rk_test_…) key above and click Connect & test.",
    ],
  },
  resend: {
    linkLabel: "Create Resend API key",
    linkUrl: "https://resend.com/api-keys",
    steps: [
      "Create an API key on a verified sending domain.",
      "Paste the re_… key above and click Connect & test.",
    ],
  },
};

function slackAppManifest(controlPlaneUrl: string | undefined): string {
  const base = (
    controlPlaneUrl?.trim() ||
    (typeof location !== "undefined" ? location.origin : "http://127.0.0.1:4310")
  ).replace(/\/+$/, "");
  const isPublicHttps = /^https:\/\/(?!localhost\b|127\.0\.0\.1\b)/i.test(base);
  const webhook = `${base}/api/webhooks/slack`;
  return [
    "display_information:",
    "  name: Horizon",
    "  description: Persistent crew approvals and updates",
    "features:",
    "  bot_user:",
    "    display_name: Horizon",
    "    always_online: true",
    "oauth_config:",
    "  scopes:",
    "    bot:",
    "      - app_mentions:read",
    "      - channels:read",
    "      - channels:history",
    "      - groups:read",
    "      - chat:write",
    "      - users:read",
    "      - users:read.email",
    "      - im:write",
    "      - im:history",
    "settings:",
    ...(isPublicHttps
      ? [
          "  event_subscriptions:",
          `    request_url: ${webhook}`,
          "    bot_events:",
          "      - app_mention",
          "      - message.channels",
          "      - message.im",
          "  interactivity:",
          "    is_enabled: true",
          `    request_url: ${webhook}`,
        ]
      : []),
    "  org_deploy_enabled: false",
    "  socket_mode_enabled: false",
  ].join("\n");
}

function slackCreateAppUrl(manifestYaml: string): string {
  return `https://api.slack.com/apps?new_app=1&manifest_yaml=${encodeURIComponent(manifestYaml)}`;
}

const ORG_SCOPE_OPTS = { scope: "service" as const };

/**
 * Cleanly separates workspace connectors into two non-overlapping groups:
 * 1. Organization connectors (`scope: "service"`): GitHub, Slack, Teams, observability,
 *    business/knowledge apps, and custom MCP servers.
 * 2. Personal connectors (`scope: "personal"`): Google Workspace accounts (Gmail, Calendar,
 *    Drive) scoped strictly to the active user's private sub-session.
 */
export function ConnectorsAndMcpPanel({
  api,
  offline,
  doctor,
  controlPlaneUrl,
  activeUserId,
  activeUserName,
  activeUserRole = "admin",
  hideOrgScope = false,
  hideMcp = false,
  onConnectorChanged,
}: {
  readonly api: ControlPlane;
  readonly offline: boolean;
  readonly doctor?: Doctor | null;
  readonly controlPlaneUrl?: string;
  readonly activeUserId?: string;
  readonly activeUserName?: string;
  readonly activeUserRole?: InviteRole;
  readonly hideOrgScope?: boolean;
  readonly hideMcp?: boolean;
  readonly onConnectorChanged?: (id: ConnectorId, connected: boolean) => void;
}) {
  const isAdmin = activeUserRole === "admin";
  const [orgStatus, setOrgStatus] = useState<Partial<Record<ConnectorId, ConnectorStatusEntry>>>(
    {},
  );
  const [statusError, setStatusError] = useState<string | null>(null);

  useEffect(() => {
    if (offline || hideOrgScope) {
      return;
    }
    let cancelled = false;
    setStatusError(null);
    void api.getConnectorStatus(ORG_SCOPE_OPTS).then((result) => {
      if (cancelled) {
        return;
      }
      if (result.ok) {
        setOrgStatus(result.data.connected);
      } else {
        setOrgStatus({});
        setStatusError(result.message ?? null);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [api, offline, hideOrgScope]);

  async function handleOrgDisconnect(id: ConnectorId) {
    const res = await api.disconnectConnector(id, ORG_SCOPE_OPTS);
    if (res.ok) {
      setOrgStatus((prev) => ({ ...prev, [id]: { connected: false } }));
      onConnectorChanged?.(id, false);
    }
  }

  const orgOffline = offline || !isAdmin;

  return (
    <div className="space-y-8">
      {!hideOrgScope ? (
        <section aria-labelledby="org-connectors-heading">
          <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-[var(--border)] pb-3">
            <div>
              <h2
                id="org-connectors-heading"
                className="text-[14.5px] font-semibold text-[var(--ink)]"
              >
                Organization connectors
              </h2>
              <p className="mt-0.5 text-[12.5px] text-[var(--muted)]">
                {isAdmin
                  ? "Shared service accounts and MCP tools available across org crews."
                  : "Org-wide service accounts managed by workspace admins."}
              </p>
            </div>
          </div>

          {statusError ? (
            <p
              role="alert"
              className="border-b border-[var(--border)] py-2.5 text-[12.5px] text-[var(--danger)]"
            >
              {statusError}
            </p>
          ) : null}

          <Band title="Surfaces">
            {SURFACES.map((s) => (
              <SurfaceRow
                key={`service:${s.id}`}
                surface={s}
                api={api}
                offline={orgOffline}
                doctor={doctor}
                controlPlaneUrl={controlPlaneUrl}
                entry={orgStatus[s.id]}
                onDisconnect={() => void handleOrgDisconnect(s.id)}
                onConnected={(account) => {
                  setOrgStatus((prev) => ({
                    ...prev,
                    [s.id]: account ? { connected: true, account } : { connected: true },
                  }));
                  onConnectorChanged?.(s.id, true);
                }}
              />
            ))}
          </Band>
          <Band title="Observability">
            {OBSERVABILITY.map((s) => (
              <SurfaceRow
                key={`service:${s.id}`}
                surface={s}
                api={api}
                offline={orgOffline}
                doctor={doctor}
                controlPlaneUrl={controlPlaneUrl}
                entry={orgStatus[s.id]}
                onDisconnect={() => void handleOrgDisconnect(s.id)}
                onConnected={(account) => {
                  setOrgStatus((prev) => ({
                    ...prev,
                    [s.id]: account ? { connected: true, account } : { connected: true },
                  }));
                  onConnectorChanged?.(s.id, true);
                }}
              />
            ))}
          </Band>
          <Band title="Business">
            {BUSINESS.map((s) => (
              <SurfaceRow
                key={`service:${s.id}`}
                surface={s}
                api={api}
                offline={orgOffline}
                doctor={doctor}
                controlPlaneUrl={controlPlaneUrl}
                entry={orgStatus[s.id]}
                onDisconnect={() => void handleOrgDisconnect(s.id)}
                onConnected={(account) => {
                  setOrgStatus((prev) => ({
                    ...prev,
                    [s.id]: account ? { connected: true, account } : { connected: true },
                  }));
                  onConnectorChanged?.(s.id, true);
                }}
              />
            ))}
          </Band>
          {!hideMcp ? <McpPanel api={api} offline={orgOffline} /> : null}
        </section>
      ) : null}

      <section aria-labelledby="personal-connectors-heading">
        <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-[var(--border)] pb-3">
          <div>
            <h2
              id="personal-connectors-heading"
              className="text-[14.5px] font-semibold text-[var(--ink)]"
            >
              Personal connectors{activeUserName ? ` · ${activeUserName}` : ""}
            </h2>
            <p className="mt-0.5 text-[12.5px] text-[var(--muted)]">
              Private Google Workspace accounts (Gmail, Calendar, Drive) scoped strictly to{" "}
              {activeUserName ? `${activeUserName}'s` : "your"} sub-session.
            </p>
          </div>
        </div>

        <OAuthConnectorsBand
          api={api}
          offline={offline}
          activeUserId={activeUserId}
          activeUserName={activeUserName}
          canManageOrgConfig={isAdmin}
        />
      </section>
    </div>
  );
}

function SurfaceRow({
  surface,
  api,
  offline,
  doctor,
  controlPlaneUrl,
  entry,
  onConnected,
  onDisconnect,
}: {
  readonly surface: (typeof SURFACES)[number];
  readonly api: ControlPlane;
  readonly offline: boolean;
  readonly doctor?: Doctor | null | undefined;
  readonly controlPlaneUrl?: string | undefined;
  readonly entry?: ConnectorStatusEntry | undefined;
  readonly onConnected: (account?: string) => void;
  readonly onDisconnect: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [secret, setSecret] = useState("");
  const [copiedManifest, setCopiedManifest] = useState(false);
  const [check, runCheck] = useCheck(offline);
  const connected = Boolean(entry?.connected) || check.kind === "ok";
  const account = entry?.account;
  const ghCli =
    surface.id === "github" && doctor?.githubCli?.authenticated ? doctor.githubCli : null;
  const ghLogin = ghCli?.login ? `@${ghCli.login.replace(/^@/, "")}` : undefined;
  const manifest = surface.id === "slack" ? slackAppManifest(controlPlaneUrl) : null;

  return (
    <div>
      <Row
        icon={<ProviderLogo id={surface.id} />}
        name={surface.name}
        detail={surface.detail}
        trailing={
          connected ? (
            <span className="inline-flex shrink-0 items-center gap-2 text-[12.5px] text-[var(--ink-secondary)]">
              {account ? <span>{account}</span> : null}
              <Ready />
              {!offline ? (
                <button
                  type="button"
                  onClick={onDisconnect}
                  className="text-[12px] text-[var(--muted)] hover:text-[var(--danger)] hover:underline"
                >
                  Disconnect
                </button>
              ) : null}
            </span>
          ) : (
            <div className="flex shrink-0 items-center gap-1.5">
              {ghCli ? (
                <RowButton
                  disabled={offline || check.kind === "running"}
                  onClick={() =>
                    runCheck(async () => {
                      const result = await api.connectGitHubCli(ORG_SCOPE_OPTS);
                      if (result.ok && result.data.healthy) {
                        onConnected(result.data.account ?? ghLogin);
                      }
                      return result;
                    })
                  }
                >
                  {ghLogin ? `Use gh CLI (${ghLogin})` : "Use gh CLI"}
                </RowButton>
              ) : null}
              <RowButton disabled={offline} aria-expanded={open} onClick={() => setOpen((v) => !v)}>
                Connect
              </RowButton>
            </div>
          )
        }
      />
      {!connected && (open || check.kind !== "idle") ? (
        <Panel>
          {open ? (
            <form
              className="flex items-center gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                runCheck(async () => {
                  const result = await api.testConnector(surface.id, secret, ORG_SCOPE_OPTS);
                  if (result.ok && result.data.healthy) {
                    setSecret("");
                    setOpen(false);
                    onConnected(result.data.account);
                  }
                  return result;
                });
              }}
            >
              <input
                type="password"
                autoComplete="off"
                aria-label={`${surface.name} token`}
                placeholder={surface.placeholder}
                value={secret}
                onChange={(e) => setSecret(e.target.value)}
                className={`${INPUT} flex-1`}
              />
              <RowButton type="submit" disabled={!secret.trim() || check.kind === "running"}>
                Connect & test
              </RowButton>
            </form>
          ) : null}
          {open && manifest ? (
            <div className="space-y-2.5 pt-2">
              <div className="flex flex-wrap items-center gap-2">
                <a
                  href={slackCreateAppUrl(manifest)}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex h-7 items-center gap-1.5 rounded-[7px] bg-[var(--primary)] px-2.5 text-[12px] font-medium text-[var(--on-primary)] transition-opacity duration-150 hover:opacity-90"
                >
                  Create Slack app
                  <ExternalLink aria-hidden="true" className="h-3 w-3" />
                </a>
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard?.writeText(manifest);
                    setCopiedManifest(true);
                    window.setTimeout(() => setCopiedManifest(false), 1800);
                  }}
                  className="inline-flex h-7 items-center gap-1.5 rounded-[7px] border border-[var(--border)] px-2.5 text-[12px] text-[var(--ink-secondary)] transition-colors duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
                >
                  {copiedManifest ? (
                    <>
                      <Check aria-hidden="true" className="h-3 w-3" /> Copied YAML
                    </>
                  ) : (
                    <>
                      <Copy aria-hidden="true" className="h-3 w-3" /> Copy manifest YAML
                    </>
                  )}
                </button>
              </div>
              <ol className="list-decimal space-y-0.5 pl-4 text-[12px] leading-relaxed text-[var(--muted)]">
                <li>
                  Click “Create Slack app” (manifest is pre-filled), pick your workspace, and click
                  Create.
                </li>
                <li>Open “OAuth & Permissions” → click “Install to Workspace”.</li>
                <li>
                  Copy the Bot User OAuth Token (starts with{" "}
                  <code className="font-mono-code">xoxb-</code>) and paste it above.
                </li>
              </ol>
              <details>
                <summary className="cursor-pointer text-[12px] text-[var(--muted)] hover:text-[var(--ink)]">
                  Preview manifest YAML
                </summary>
                <pre className="font-mono-code mt-1.5 overflow-x-auto rounded-[8px] border border-[var(--border)] p-2.5 text-[11.5px] leading-relaxed text-[var(--ink-secondary)]">
                  {manifest}
                </pre>
              </details>
            </div>
          ) : null}
          {open && !manifest && SURFACE_GUIDES[surface.id] ? (
            <div className="space-y-2 pt-2">
              {SURFACE_GUIDES[surface.id]?.linkUrl ? (
                <a
                  href={SURFACE_GUIDES[surface.id]?.linkUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex h-7 items-center gap-1.5 rounded-[7px] bg-[var(--primary)] px-2.5 text-[12px] font-medium text-[var(--on-primary)] transition-opacity duration-150 hover:opacity-90"
                >
                  {SURFACE_GUIDES[surface.id]?.linkLabel}
                  <ExternalLink aria-hidden="true" className="h-3 w-3" />
                </a>
              ) : null}
              <ol className="list-decimal space-y-0.5 pl-4 text-[12px] leading-relaxed text-[var(--muted)]">
                {SURFACE_GUIDES[surface.id]?.steps.map((s) => (
                  <li key={s}>{s}</li>
                ))}
              </ol>
            </div>
          ) : null}
          <CheckLine check={check} />
        </Panel>
      ) : null}
    </div>
  );
}
