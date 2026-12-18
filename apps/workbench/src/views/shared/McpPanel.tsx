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
import { Band, INPUT, Panel, Row, RowButton } from "./Rows";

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
    steps: [
      "Create a Restricted key with only the read/write scopes you want crews to use.",
      "Paste the rk_… key below.",
    ],
  },
  sentry: {
    linkLabel: "Open Sentry auth tokens",
    linkUrl: "https://sentry.io/settings/account/api/auth-tokens/",
    steps: [
      "Create a User Auth Token with event:read and project:read scopes.",
      "Paste the token below so crews can inspect stack traces and releases.",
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

function isExecutorUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      /^\/org\/[^/]+\/mcp\/?$/.test(parsed.pathname)
    );
  } catch {
    return false;
  }
}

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
  const [picked, setPicked] = useState<string | null>(null);
  const [autoOpenId, setAutoOpenId] = useState<string | null>(null);

  useEffect(() => {
    setPicked(null);
    setAutoOpenId(null);
    if (offline) {
      return;
    }
    let cancelled = false;
    void api.listMcpServers(scope).then((r) => {
      if (cancelled) {
        return;
      }
      if (r.ok) {
        setPresets(r.data.presets);
        setServers(r.data.servers);
      } else {
        setServers([]);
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

  function updated(server: ConnectedMcpServer) {
    setServers((prev) => prev.map((s) => (s.id === server.id ? server : s)));
  }

  function removed(serverId: string) {
    setServers((prev) => prev.filter((s) => s.id !== serverId));
  }

  const hasExecutor = servers.some((s) => s.kind === "executor");
  const available = presets.filter((p) => !servers.some((s) => s.id === p.id));
  const preset = presets.find((p) => p.id === picked);

  return (
    <Band title="MCP tools">
      {servers.length === 0 && readOnly ? (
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
          onUpdated={updated}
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
    if (isExecutor && !isExecutorUrl(trimmedUrl)) {
      setError("URL must end in /org/<slug>/mcp.");
      return;
    }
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
  onUpdated,
  onRemoved,
}: {
  readonly server: ConnectedMcpServer;
  readonly api: ControlPlane;
  readonly offline: boolean;
  readonly readOnly: boolean;
  readonly defaultOpen: boolean;
  readonly onUpdated: (server: ConnectedMcpServer) => void;
  readonly onRemoved: (serverId: string) => void;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [busyTool, setBusyTool] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isExecutor = server.kind === "executor";
  const tools = server.tools;
  const enabledCount = tools.filter((t) => t.enabled).length;
  const toolCountLabel = `${tools.length} ${tools.length === 1 ? "tool" : "tools"}`;

  async function toggleTool(tool: McpTool) {
    if (readOnly || offline || !isExecutor || tool.effect !== "read") {
      return;
    }
    setBusyTool(tool.name);
    setError(null);
    const res = await api.setMcpToolEnabled(server.id, tool.name, !tool.enabled, server.scope);
    setBusyTool(null);
    if (res.ok) {
      onUpdated(res.data.server);
    } else {
      setError(res.message ?? "Could not update tool.");
    }
  }

  async function handleRemove() {
    if (readOnly || offline) {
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
          <div className="flex shrink-0 items-center gap-2">
            <RowButton aria-expanded={open} onClick={() => setOpen((v) => !v)}>
              {open ? "Done" : "Tools"}
            </RowButton>
            {!readOnly && !offline ? (
              <button
                type="button"
                disabled={removing}
                onClick={() => void handleRemove()}
                className="text-[12px] text-[var(--muted)] hover:text-[var(--danger)] hover:underline disabled:opacity-50"
              >
                {removing ? "Removing…" : "Remove"}
              </button>
            ) : null}
          </div>
        }
      />
      {error && !open ? (
        <Panel>
          <p role="alert" className="text-[12.5px] text-[var(--danger)]">
            {error}
          </p>
        </Panel>
      ) : null}
      {open ? (
        <Panel>
          {!isExecutor ? (
            <p className="text-[12px] text-[var(--muted)]">Not used by crews yet.</p>
          ) : null}
          {error ? (
            <p role="alert" className="text-[12.5px] text-[var(--danger)]">
              {error}
            </p>
          ) : null}
          {tools.length === 0 ? (
            <p className="text-[12.5px] text-[var(--muted)]">No tools found.</p>
          ) : (
            <ul className="divide-y divide-[var(--border)] border-y border-[var(--border)]">
              {tools.map((tool) => (
                <li
                  key={tool.name}
                  className="flex min-h-10 flex-wrap items-center gap-x-3 gap-y-1.5 py-2"
                >
                  <div className="min-w-0 flex-1 basis-44 text-[13px]">
                    <span className="font-mono-code break-all text-[12.5px] text-[var(--ink)]">
                      {tool.name}
                    </span>
                    {!isExecutor ? (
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
                        Not available (write)
                      </span>
                    ) : (
                      <Switch
                        checked={tool.enabled}
                        label={`${tool.enabled ? "Disable" : "Enable"} ${tool.name}`}
                        disabled={offline || readOnly || busyTool === tool.name}
                        onChange={() => void toggleTool(tool)}
                      />
                    )
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </Panel>
      ) : null}
    </div>
  );
}
