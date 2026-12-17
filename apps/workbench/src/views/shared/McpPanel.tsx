import { ExternalLink } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import type {
  ConnectedMcpServer,
  ControlPlane,
  McpPreset,
  McpToolPermission,
} from "../../api/controlPlane";
import { ProviderLogo } from "../../components/ProviderLogo";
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

const PERMISSION_LABEL: Record<McpToolPermission, string> = {
  ask_inbox: "Ask Inbox",
  allow: "Always allow",
  disabled: "Off",
};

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
      "Paste the rk_… key below (write tools default to Ask Inbox).",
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
      "Paste the token below (write tools default to Ask Inbox).",
    ],
  },
  custom: {
    steps: [
      "Enter any Streamable HTTP MCP server endpoint (e.g. https://mcp.yourcompany.com/mcp).",
      "Add a Bearer token if the server requires authentication. Horizon auto-discovers its tools and defaults writes to Ask Inbox.",
    ],
  },
};

export function McpPanel({
  api,
  offline,
}: { readonly api: ControlPlane; readonly offline: boolean }) {
  const [presets, setPresets] = useState<readonly McpPreset[]>(FALLBACK_PRESETS);
  const [servers, setServers] = useState<readonly ConnectedMcpServer[]>([]);
  const [picked, setPicked] = useState<string | null>(null);

  useEffect(() => {
    if (!offline) {
      void api.listMcpServers().then((r) => {
        if (r.ok) {
          setPresets(r.data.presets);
          setServers(r.data.servers);
        }
      });
    }
  }, [api, offline]);

  function connected(server: ConnectedMcpServer) {
    setServers((prev) => [...prev.filter((s) => s.id !== server.id), server]);
    setPicked(null);
  }

  const available = presets.filter((p) => !servers.some((s) => s.id === p.id));
  const preset = presets.find((p) => p.id === picked);

  return (
    <Band title="MCP tools">
      <p className="pt-2 text-[12px] text-[var(--muted)]">
        Pick a service to connect its tools. Every write tool defaults to Ask Inbox until you allow
        it.
      </p>
      {servers.map((server) => (
        <ServerRow key={server.id} server={server} api={api} offline={offline} />
      ))}
      <div className="flex flex-wrap gap-1.5 py-2">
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
          key={picked}
          preset={preset ?? null}
          api={api}
          offline={offline}
          onConnected={connected}
        />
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
  preset,
  api,
  offline,
  onConnected,
}: {
  readonly preset: McpPreset | null;
  readonly api: ControlPlane;
  readonly offline: boolean;
  readonly onConnected: (server: ConnectedMcpServer) => void;
}) {
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ready = preset ? token.trim().length > 0 : URL.canParse(url.trim());

  async function connect() {
    setBusy(true);
    setError(null);
    const result = await api.connectMcpServer(
      preset
        ? { presetId: preset.id, token: token.trim() }
        : { url: url.trim(), ...(token.trim() ? { token: token.trim() } : {}) },
    );
    setBusy(false);
    if (result.ok) {
      onConnected(result.data.server);
    } else {
      setError(
        result.error === "offline"
          ? "Start the control plane to connect MCP servers."
          : "Couldn't reach that MCP server. Check the URL and token.",
      );
    }
  }

  const guide = MCP_GUIDES[preset ? preset.id : CUSTOM];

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
            aria-label="MCP server URL"
            placeholder="https://example.com/mcp"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            className={`${INPUT} min-w-0 flex-1 basis-48`}
          />
        )}
        <input
          type="password"
          autoComplete="off"
          aria-label={preset ? `${preset.name} token` : "Token (optional)"}
          placeholder={preset ? preset.authPlaceholder : "Token (optional)"}
          value={token}
          onChange={(e) => setToken(e.target.value)}
          className={`${INPUT} min-w-0 flex-1 basis-48`}
        />
        <RowButton type="submit" disabled={offline || !ready || busy}>
          {busy ? "Connecting…" : `Connect${preset ? ` ${preset.name}` : ""}`}
        </RowButton>
      </form>
      {error ? <p className="text-[12.5px] text-[var(--danger)]">{error}</p> : null}
    </div>
  );
}

function ServerRow({
  server,
  api,
  offline,
}: {
  readonly server: ConnectedMcpServer;
  readonly api: ControlPlane;
  readonly offline: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [tools, setTools] = useState(server.tools);

  useEffect(() => {
    setTools(server.tools);
  }, [server.tools]);

  function setPermission(toolName: string, permission: McpToolPermission) {
    setTools((prev) => prev.map((t) => (t.name === toolName ? { ...t, permission } : t)));
    void api.setMcpToolPermission(server.id, toolName, permission);
  }

  return (
    <div>
      <Row
        icon={<ProviderLogo id={server.logoId} />}
        name={server.name}
        detail={
          <span className="tabular-nums">
            {server.status === "error" ? "Unreachable" : `${tools.length} tools`}
          </span>
        }
        trailing={
          <RowButton aria-expanded={open} onClick={() => setOpen((v) => !v)}>
            {open ? "Done" : "Permissions"}
          </RowButton>
        }
      />
      {open ? (
        <Panel>
          <ul className="divide-y divide-[var(--border)] border-y border-[var(--border)]">
            {tools.map((tool) => (
              <li
                key={tool.name}
                className="flex min-h-10 flex-wrap items-center gap-x-3 gap-y-1.5 py-1.5"
              >
                <span className="min-w-0 flex-1 text-[13px]">
                  <span className="font-mono-code break-all text-[12.5px] text-[var(--ink)]">
                    {tool.name}
                  </span>
                  <span className="text-[var(--muted)]">
                    {" "}
                    · {tool.effect === "write" ? "Makes changes" : "Reads only"}
                  </span>
                </span>
                <select
                  aria-label={`Permission for ${tool.name}`}
                  value={tool.permission}
                  disabled={offline}
                  onChange={(e) => setPermission(tool.name, e.target.value as McpToolPermission)}
                  className={`${INPUT} pr-1`}
                >
                  {(Object.keys(PERMISSION_LABEL) as McpToolPermission[]).map((p) => (
                    <option key={p} value={p}>
                      {PERMISSION_LABEL[p]}
                    </option>
                  ))}
                </select>
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}
    </div>
  );
}
