import { ExternalLink } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import type {
  ConnectedMcpServer,
  ConnectorScope,
  ControlPlane,
  McpPreset,
  McpTool,
} from "../../api/controlPlane";
import { ProviderLogo } from "../../components/ProviderLogo";
import { Switch } from "../../components/Switch";
import { Band, ConfirmRemoveButton, INPUT, Panel, Row, RowButton } from "./Rows";

const FALLBACK_PRESETS: readonly McpPreset[] = [
  ["linear", "Linear", "Issues, projects, and triage."],
  ["notion", "Notion", "Docs, wikis, and databases."],
  ["stripe", "Stripe", "Invoices and subscriptions."],
  ["sentry", "Sentry", "Exceptions and releases."],
  ["hubspot", "HubSpot", "Accounts, contacts, and deals."],
].map(([id = "", name = "", description = ""]) => ({
  id,
  name,
  logoId: id as McpPreset["logoId"],
  description,
  defaultUrl: "",
  authPlaceholder: "Access token",
}));

const EXECUTOR = "executor";
const CUSTOM = "custom";

const MCP_GUIDES: Readonly<
  Record<
    string,
    {
      readonly linkLabel?: string;
      readonly linkUrl?: string;
      readonly steps: readonly string[];
    }
  >
> = {
  executor: {
    steps: [
      "Enter your Executor URL ending in /org/<slug>/mcp and an access token.",
      "Turn on the read-only tools you want crews to use.",
    ],
  },
  linear: {
    linkLabel: "Open Linear API settings",
    linkUrl: "https://linear.app/settings/api",
    steps: [
      "Create a Personal API key in Linear Settings → Security & access.",
      "Paste the key below to connect issues, projects, and triage tools.",
    ],
  },
  notion: {
    linkLabel: "Open Notion integrations",
    linkUrl: "https://www.notion.so/profile/integrations",
    steps: [
      "Create an internal integration and copy its Internal Integration Secret (ntn_…).",
      "Share the target Notion pages with that integration, then paste the secret below.",
    ],
  },
  stripe: {
    linkLabel: "Open Stripe API keys",
    linkUrl: "https://dashboard.stripe.com/apikeys",
    steps: ["Create a read-only Restricted key in Stripe.", "Paste the rk_… key below."],
  },
  sentry: {
    linkLabel: "Open Sentry auth tokens",
    linkUrl: "https://sentry.io/settings/account/api/auth-tokens/",
    steps: [
      "Create a User Auth Token with event:read and project:read scopes.",
      "Paste the token below to connect Sentry tools.",
    ],
  },
  hubspot: {
    linkLabel: "Open HubSpot private apps",
    linkUrl: "https://app.hubspot.com/private-apps",
    steps: [
      "Create a Private App with CRM object scopes and copy its access token.",
      "Paste the token below.",
    ],
  },
  custom: {
    steps: [
      "Enter any Streamable HTTP MCP server endpoint (e.g. https://mcp.yourcompany.com/mcp).",
      "Add a Bearer token if the server requires authentication. Horizon auto-discovers its tools.",
    ],
  },
};

export function McpPanel({
  api,
  offline,
  scope = "personal",
  readOnly = false,
}: {
  readonly api: ControlPlane;
  readonly offline: boolean;
  readonly scope?: ConnectorScope;
  readonly readOnly?: boolean;
}) {
  const [presets, setPresets] = useState<readonly McpPreset[]>(FALLBACK_PRESETS);
  const [servers, setServers] = useState<readonly ConnectedMcpServer[]>([]);
  const [loading, setLoading] = useState(!offline);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [autoOpenId, setAutoOpenId] = useState<string | null>(null);

  useEffect(() => {
    setPicked(null);
    setAutoOpenId(null);
    setServers([]);
    setLoadError(null);
    if (offline) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    void api.listMcpServers(scope).then((r) => {
      if (cancelled) {
        return;
      }
      setLoading(false);
      if (r.ok) {
        setPresets(r.data.presets);
        setServers(r.data.servers);
      } else {
        setLoadError(r.message ?? "Could not load MCP servers.");
      }
    });
    return () => {
      cancelled = true;
    };
  }, [api, offline, scope]);

  function connected(server: ConnectedMcpServer) {
    setServers((prev) => [...prev.filter((s) => s.id !== server.id), server]);
    setPicked(null);
    setAutoOpenId(server.kind === "executor" ? server.id : null);
  }

  function toolUpdated(serverId: string, tool: McpTool) {
    setServers((prev) =>
      prev.map((s) =>
        s.id === serverId
          ? { ...s, tools: s.tools.map((t) => (t.name === tool.name ? tool : t)) }
          : s,
      ),
    );
  }

  function removed(serverId: string) {
    setServers((prev) => prev.filter((s) => s.id !== serverId));
  }

  const hasExecutor = servers.some((s) => s.kind === "executor");
  const available = presets.filter((p) => !servers.some((s) => s.id === p.id));
  const preset = presets.find((p) => p.id === picked);

  return (
    <Band title="MCP tools">
      {loadError ? (
        <p role="alert" className="py-2.5 text-[12.5px] text-[var(--danger)]">
          {loadError}
        </p>
      ) : null}
      {!loading && !loadError && servers.length === 0 && readOnly ? (
        <p className="py-2.5 text-[12.5px] text-[var(--muted)]">None connected.</p>
      ) : null}
      {servers.map((server) => (
        <ServerRow
          key={`${server.scope}:${server.id}`}
          server={server}
          api={api}
          offline={offline}
          readOnly={readOnly}
          defaultOpen={autoOpenId === server.id}
          onToolUpdated={toolUpdated}
          onRemoved={removed}
        />
      ))}
      {!readOnly ? (
        <>
          <div className="flex flex-wrap gap-1.5 py-2">
            {!hasExecutor ? (
              <PresetButton
                label="Executor"
                logo={<ProviderLogo id="mcp" selected={picked === EXECUTOR} />}
                pressed={picked === EXECUTOR}
                onClick={() => setPicked(picked === EXECUTOR ? null : EXECUTOR)}
              />
            ) : null}
            {available.map((p) => (
              <PresetButton
                key={p.id}
                label={p.name}
                logo={<ProviderLogo id={p.logoId} selected={picked === p.id} />}
                pressed={picked === p.id}
                onClick={() => setPicked(picked === p.id ? null : p.id)}
              />
            ))}
            <PresetButton
              label="Custom MCP URL"
              logo={<ProviderLogo id="mcp" selected={picked === CUSTOM} />}
              pressed={picked === CUSTOM}
              onClick={() => setPicked(picked === CUSTOM ? null : CUSTOM)}
            />
          </div>
          {picked ? (
            <ConnectForm
              key={`${scope}:${picked}`}
              picked={picked}
              preset={preset ?? null}
              scope={scope}
              api={api}
              offline={offline}
              onConnected={connected}
            />
          ) : null}
        </>
      ) : null}
    </Band>
  );
}

function PresetButton({
  label,
  logo,
  pressed,
  onClick,
}: {
  readonly label: string;
  readonly logo: ReactNode;
  readonly pressed: boolean;
  readonly onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={onClick}
      className="pressable flex items-center gap-2 rounded-[10px] py-1 pr-3 pl-1 text-[13px] text-[var(--ink)] transition-colors duration-150 hover:bg-[var(--surface-hover)]"
    >
      {logo}
      {label}
    </button>
  );
}

function ConnectForm({
  picked,
  preset,
  scope,
  api,
  offline,
  onConnected,
}: {
  readonly picked: string;
  readonly preset: McpPreset | null;
  readonly scope: ConnectorScope;
  readonly api: ControlPlane;
  readonly offline: boolean;
  readonly onConnected: (server: ConnectedMcpServer) => void;
}) {
  const isExecutor = picked === EXECUTOR;
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ready = isExecutor
    ? url.trim().length > 0 && token.trim().length > 0
    : preset
      ? token.trim().length > 0
      : URL.canParse(url.trim());

  async function connect() {
    const trimmedUrl = url.trim();
    const trimmedToken = token.trim();
    setBusy(true);
    setError(null);
    const result = await api.connectMcpServer(
      isExecutor
        ? { kind: "executor", scope, url: trimmedUrl, token: trimmedToken }
        : preset
          ? { presetId: preset.id, token: trimmedToken, scope, kind: "mcp" }
          : {
              url: trimmedUrl,
              ...(trimmedToken ? { token: trimmedToken } : {}),
              scope,
              kind: "mcp",
            },
    );
    setBusy(false);
    if (result.ok) {
      onConnected(result.data.server);
    } else {
      setError(
        result.error === "offline"
          ? "Start the control plane to connect."
          : (result.message ??
              (isExecutor
                ? "Could not reach Executor. Check the URL and token."
                : "Could not reach that MCP server. Check the URL and token.")),
      );
    }
  }

  const guide = MCP_GUIDES[isExecutor ? EXECUTOR : preset ? preset.id : CUSTOM];

  return (
    <div className="space-y-2.5 pb-3">
      {guide ? (
        <div className="space-y-2">
          {guide.linkUrl ? (
            <a
              href={guide.linkUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-7 items-center gap-1.5 rounded-[7px] bg-[var(--primary)] px-2.5 text-[12px] font-medium text-[var(--on-primary)] transition-opacity duration-150 hover:opacity-90"
            >
              {guide.linkLabel}
              <ExternalLink aria-hidden="true" className="h-3 w-3" />
            </a>
          ) : null}
          <ol className="list-decimal space-y-0.5 pl-4 text-[12px] leading-relaxed text-[var(--muted)]">
            {guide.steps.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ol>
        </div>
      ) : null}
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void connect();
        }}
      >
        {preset ? null : (
          <input
            aria-label={isExecutor ? "Executor URL" : "MCP server URL"}
            placeholder={
              isExecutor ? "https://executor.example.com/org/acme/mcp" : "https://example.com/mcp"
            }
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            className={`${INPUT} min-w-0 flex-1 basis-48`}
          />
        )}
        <input
          type="password"
          autoComplete="off"
          aria-label={
            isExecutor ? "Executor token" : preset ? `${preset.name} token` : "Token (optional)"
          }
          placeholder={
            isExecutor ? "Access token" : preset ? preset.authPlaceholder : "Token (optional)"
          }
          value={token}
          onChange={(e) => setToken(e.target.value)}
          className={`${INPUT} min-w-0 flex-1 basis-48`}
        />
        <RowButton type="submit" disabled={offline || !ready || busy}>
          {busy
            ? "Connecting…"
            : isExecutor
              ? "Connect Executor"
              : `Connect${preset ? ` ${preset.name}` : ""}`}
        </RowButton>
      </form>
      {error ? (
        <p role="alert" className="text-[12.5px] text-[var(--danger)]">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function ServerRow({
  server,
  api,
  offline,
  readOnly,
  defaultOpen,
  onToolUpdated,
  onRemoved,
}: {
  readonly server: ConnectedMcpServer;
  readonly api: ControlPlane;
  readonly offline: boolean;
  readonly readOnly: boolean;
  readonly defaultOpen: boolean;
  readonly onToolUpdated: (serverId: string, tool: McpTool) => void;
  readonly onRemoved: (serverId: string) => void;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [busyTools, setBusyTools] = useState<ReadonlySet<string>>(() => new Set());
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const canEdit = !readOnly && !offline;
  const isExecutor = server.kind === "executor";
  const tools = server.tools;
  const enabledCount = tools.filter((t) => t.enabled).length;
  const toolCountLabel = `${tools.length} ${tools.length === 1 ? "tool" : "tools"}`;

  async function toggleTool(tool: McpTool) {
    if (!canEdit || !isExecutor || tool.effect !== "read" || busyTools.has(tool.name) || removing) {
      return;
    }
    setBusyTools((prev) => new Set(prev).add(tool.name));
    setError(null);
    const res = await api.setMcpToolEnabled(server.id, tool.name, !tool.enabled, server.scope);
    setBusyTools((prev) => {
      const next = new Set(prev);
      next.delete(tool.name);
      return next;
    });
    if (res.ok) {
      const updatedTool = res.data.server.tools.find((t) => t.name === tool.name) ?? {
        ...tool,
        enabled: !tool.enabled,
      };
      onToolUpdated(server.id, updatedTool);
    } else {
      setError(res.message ?? "Could not update tool.");
    }
  }

  async function handleRemove() {
    if (!canEdit || removing) {
      return;
    }
    setRemoving(true);
    setError(null);
    const res = await api.removeMcpServer(server.id, server.scope);
    setRemoving(false);
    if (res.ok) {
      onRemoved(server.id);
    } else {
      setError(res.message ?? "Could not remove server.");
    }
  }

  return (
    <div>
      <Row
        icon={<ProviderLogo id={server.logoId} />}
        name={server.name}
        detail={
          <span className="tabular-nums">
            {server.status === "error"
              ? "Unreachable"
              : isExecutor && enabledCount > 0
                ? `${toolCountLabel} · ${enabledCount} on`
                : toolCountLabel}
          </span>
        }
        trailing={
          <div className="flex shrink-0 items-center gap-1.5">
            <RowButton aria-expanded={open} onClick={() => setOpen((v) => !v)}>
              {open ? "Done" : "Tools"}
            </RowButton>
            {canEdit ? (
              <ConfirmRemoveButton
                label={`Remove ${server.name}`}
                disabled={removing}
                onConfirm={() => void handleRemove()}
              />
            ) : null}
          </div>
        }
      />
      {open || error ? (
        <Panel>
          {error ? (
            <p role="alert" className="text-[12.5px] text-[var(--danger)]">
              {error}
            </p>
          ) : null}
          {open ? (
            <>
              {!isExecutor ? (
                <p className="text-[12px] text-[var(--muted)]">Not used by crews yet.</p>
              ) : null}
              {tools.length === 0 ? (
                <p className="text-[12.5px] text-[var(--muted)]">No tools found.</p>
              ) : (
                <ul className="divide-y divide-[var(--border)] border-y border-[var(--border)]">
                  {tools.map((tool) => (
                    <li
                      key={tool.name}
                      className="flex min-h-10 items-center justify-between gap-3 py-2"
                    >
                      <div className="min-w-0 flex-1 text-[13px]">
                        <span className="font-mono-code break-all text-[12.5px] text-[var(--ink)]">
                          {tool.name}
                        </span>
                        {!isExecutor || tool.effect === "write" ? (
                          <span className="text-[var(--muted)]">
                            {" "}
                            · {tool.effect === "write" ? "Write" : "Read only"}
                          </span>
                        ) : null}
                        {tool.description ? (
                          <div className="mt-0.5 text-[12px] text-[var(--muted)]">
                            {tool.description}
                          </div>
                        ) : null}
                      </div>
                      {isExecutor ? (
                        tool.effect === "write" ? (
                          <span className="shrink-0 text-[12px] text-[var(--muted)]">
                            Not available
                          </span>
                        ) : readOnly ? (
                          <span className="shrink-0 text-[12px] text-[var(--muted)]">
                            {tool.enabled ? "On" : "Off"}
                          </span>
                        ) : (
                          <Switch
                            checked={tool.enabled}
                            label={`${tool.enabled ? "Disable" : "Enable"} ${tool.name}`}
                            disabled={!canEdit || removing || busyTools.has(tool.name)}
                            onChange={() => void toggleTool(tool)}
                          />
                        )
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
            </>
          ) : null}
        </Panel>
      ) : null}
    </div>
  );
}
