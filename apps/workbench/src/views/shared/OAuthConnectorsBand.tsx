import { ExternalLink } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type {
  ConnectorId,
  ControlPlane,
  GmailPollerStatus,
  OAuthProviderStatus,
} from "../../api/controlPlane";
import { CopyField } from "../../components/CopyField";
import { ProviderLogo } from "../../components/ProviderLogo";
import { Band, INPUT, Panel, Ready, Row, RowButton } from "./Rows";

interface OAuthConnectorsBandProps {
  readonly api: ControlPlane;
  readonly offline: boolean;
  readonly onConnected?: (connectorIds: readonly ConnectorId[], account?: string) => void;
}

export function OAuthConnectorsBand({ api, offline, onConnected }: OAuthConnectorsBandProps) {
  const [providers, setProviders] = useState<readonly OAuthProviderStatus[]>([]);
  const [gmailPoller, setGmailPoller] = useState<GmailPollerStatus | null>(null);

  const refresh = useCallback(async () => {
    if (offline) {
      return;
    }
    const res = await api.listOAuthProviders("service");
    if (res.ok) {
      setProviders(res.data.providers);
      setGmailPoller(res.data.gmailPoller);
    }
  }, [api, offline]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const onMessage = (evt: MessageEvent) => {
      const payload = evt.data as
        | { type?: string; ok?: boolean; providerId?: string; account?: string }
        | undefined;
      if (payload?.type === "horizon-oauth-complete") {
        void refresh();
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [refresh]);

  if (providers.length === 0 && offline) {
    return null;
  }

  return (
    <Band title="Email & calendar">
      {providers.map((provider) => (
        <OAuthProviderRow
          key={provider.id}
          provider={provider}
          gmailPoller={provider.id === "google" ? gmailPoller : null}
          api={api}
          offline={offline}
          onRefresh={refresh}
          onConnected={onConnected}
        />
      ))}
    </Band>
  );
}

function OAuthProviderRow({
  provider,
  gmailPoller,
  api,
  offline,
  onRefresh,
  onConnected,
}: {
  readonly provider: OAuthProviderStatus;
  readonly gmailPoller: GmailPollerStatus | null;
  readonly api: ControlPlane;
  readonly offline: boolean;
  readonly onRefresh: () => Promise<void>;
  readonly onConnected?: (connectorIds: readonly ConnectorId[], account?: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [selectedServices, setSelectedServices] = useState<readonly ConnectorId[]>(() =>
    provider.services.map((s) => s.connectorId),
  );
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [polling, setPolling] = useState(false);
  const [manualAuthUrl, setManualAuthUrl] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const activeServiceLabels = provider.services
    .filter((s) => s.connected)
    .map((s) => s.label)
    .join(", ");
  const detailText = provider.connected
    ? [
        provider.account ? `Connected as ${provider.account}` : "Connected",
        activeServiceLabels || null,
      ]
        .filter(Boolean)
        .join(" · ")
    : provider.description;

  function toggleService(id: ConnectorId) {
    setSelectedServices((prev) => {
      if (prev.includes(id)) {
        return prev.length > 1 ? prev.filter((x) => x !== id) : prev;
      }
      return [...prev, id];
    });
  }

  async function saveClientOnly(): Promise<boolean> {
    setError(null);
    setNote(null);
    const idTrim = clientId.trim();
    const secTrim = clientSecret.trim();
    if (!idTrim && provider.clientConfigured) {
      return true;
    }
    if (!idTrim) {
      setError("Paste your OAuth Client ID first.");
      return false;
    }
    if (!secTrim && !provider.clientConfigured) {
      setError("Paste your OAuth Client Secret first.");
      return false;
    }
    setBusy(true);
    const res = await api.saveOAuthConfig(provider.id, idTrim, secTrim);
    setBusy(false);
    if (!res.ok) {
      setError(res.message ?? "Could not save OAuth client credentials.");
      return false;
    }
    setClientId("");
    setClientSecret("");
    setNote("Client credentials saved in host vault.");
    await onRefresh();
    return true;
  }

  async function startSignIn() {
    setError(null);
    setNote(null);
    setManualAuthUrl(null);
    if (clientId.trim() || clientSecret.trim() || !provider.clientConfigured) {
      const saved = await saveClientOnly();
      if (!saved) {
        return;
      }
    }
    setBusy(true);
    const res = await api.startOAuth(provider.id, {
      services: selectedServices,
      scope: "service",
    });
    setBusy(false);
    if (!res.ok) {
      setError(res.message ?? "Could not start Google OAuth flow.");
      return;
    }
    const popup = window.open(
      res.data.authorizeUrl,
      `horizon-oauth-${provider.id}`,
      "width=540,height=700,noopener=no",
    );
    if (!popup) {
      setManualAuthUrl(res.data.authorizeUrl);
      setNote("Popup was blocked by your browser — open the sign-in link below.");
    } else {
      setNote("Complete sign-in in the Google window; Horizon will update automatically.");
    }
  }

  async function disconnect() {
    setBusy(true);
    setError(null);
    setNote(null);
    const res = await api.disconnectOAuth(provider.id, { scope: "service" });
    setBusy(false);
    if (res.ok) {
      setNote("Disconnected.");
      await onRefresh();
    } else {
      setError(res.message ?? "Could not disconnect.");
    }
  }

  async function pollGmail() {
    setPolling(true);
    setError(null);
    const res = await api.pollGmailNow();
    setPolling(false);
    if (res.ok) {
      setNote(
        res.data.newMessages > 0
          ? `Synced ${res.data.newMessages} new Gmail thread(s) to the Event Bus.`
          : "Inbox up to date (0 new inbound threads).",
      );
      await onRefresh();
    } else {
      setError(res.message ?? "Could not sync Gmail.");
    }
  }

  useEffect(() => {
    if (provider.connected && onConnected) {
      onConnected(provider.connectedConnectors, provider.account);
    }
  }, [provider.connected, provider.connectedConnectors, provider.account, onConnected]);

  return (
    <div>
      <Row
        icon={<ProviderLogo id={provider.logoId} />}
        name={provider.displayName}
        detail={detailText}
        trailing={
          <div className="flex items-center gap-2">
            {provider.connected ? <Ready /> : null}
            <RowButton aria-expanded={open} disabled={offline} onClick={() => setOpen((v) => !v)}>
              {open ? "Close" : provider.connected ? "Manage" : "Set up"}
            </RowButton>
          </div>
        }
      />
      {open ? (
        <Panel>
          <div className="space-y-4">
            <div className="space-y-2">
              <div className="text-[12.5px] font-medium text-[var(--ink)]">
                1. Choose services and enable their APIs in Google Cloud
              </div>
              <div className="divide-y divide-[var(--border)] border-y border-[var(--border)]">
                {provider.services.map((svc) => {
                  const checked = selectedServices.includes(svc.connectorId);
                  return (
                    <div key={svc.connectorId} className="flex items-center gap-3 py-2">
                      <input
                        id={`oauth-svc-${svc.connectorId}`}
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleService(svc.connectorId)}
                        className="h-3.5 w-3.5 accent-[var(--accent)]"
                      />
                      <ProviderLogo id={svc.connectorId} />
                      <label
                        htmlFor={`oauth-svc-${svc.connectorId}`}
                        className="min-w-0 flex-1 cursor-pointer text-[12.5px]"
                      >
                        <span className="font-medium text-[var(--ink)]">{svc.label}</span>
                        {svc.connected ? (
                          <span className="ml-1.5 text-[12px] text-[var(--ink-secondary)]">
                            · Connected
                          </span>
                        ) : null}
                        <span className="block text-[12px] text-[var(--muted)]">{svc.detail}</span>
                      </label>
                      {svc.enableApiUrl ? (
                        <a
                          href={svc.enableApiUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex shrink-0 items-center gap-1 text-[12px] text-[var(--ink)] hover:underline"
                        >
                          Enable API
                          <ExternalLink aria-hidden="true" className="h-3 w-3" />
                        </a>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[12.5px] font-medium text-[var(--ink)]">
                  2. Add these allowlist URLs to your Google Web OAuth client
                </span>
                <div className="flex flex-wrap items-center gap-3">
                  {provider.consoleLinks
                    .filter((l) => !l.label.startsWith("Enable "))
                    .map((link) => (
                      <a
                        key={link.url}
                        href={link.url}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 text-[12px] text-[var(--ink)] hover:underline"
                      >
                        {link.label}
                        <ExternalLink aria-hidden="true" className="h-3 w-3" />
                      </a>
                    ))}
                </div>
              </div>
              <p className="text-[12px] leading-relaxed text-[var(--muted)]">
                {provider.setupNote}
              </p>
              <div className="grid grid-cols-1 gap-2">
                <div>
                  <div className="mb-1 text-[12px] text-[var(--muted)]">
                    Authorized JavaScript origin
                  </div>
                  <CopyField
                    value={provider.javascriptOrigin}
                    label="Authorized JavaScript origin"
                  />
                </div>
                <div>
                  <div className="mb-1 text-[12px] text-[var(--muted)]">
                    Authorized redirect URI
                  </div>
                  <CopyField value={provider.redirectUri} label="Authorized redirect URI" />
                </div>
              </div>
            </div>

            <div className="space-y-2">
              <div className="text-[12.5px] font-medium text-[var(--ink)]">
                3. Paste Client ID and Client Secret, then sign in
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <div>
                  <label
                    htmlFor={`oauth-cid-${provider.id}`}
                    className="block text-[12px] text-[var(--muted)]"
                  >
                    OAuth Client ID
                  </label>
                  <input
                    id={`oauth-cid-${provider.id}`}
                    type="text"
                    value={clientId}
                    onChange={(e) => setClientId(e.target.value)}
                    placeholder={
                      provider.clientIdPreview
                        ? `Saved (${provider.clientIdPreview})`
                        : "123456-abc.apps.googleusercontent.com"
                    }
                    className={`${INPUT} mt-1 w-full`}
                  />
                </div>
                <div>
                  <label
                    htmlFor={`oauth-csec-${provider.id}`}
                    className="block text-[12px] text-[var(--muted)]"
                  >
                    OAuth Client Secret
                  </label>
                  <input
                    id={`oauth-csec-${provider.id}`}
                    type="password"
                    value={clientSecret}
                    onChange={(e) => setClientSecret(e.target.value)}
                    placeholder={
                      provider.clientConfigured ? "Saved in vault (blank to keep)" : "GOCSPX-..."
                    }
                    className={`${INPUT} mt-1 w-full`}
                  />
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <RowButton disabled={offline || busy} onClick={() => void startSignIn()}>
                  {busy
                    ? "Opening…"
                    : provider.connected
                      ? "Re-authorize Google"
                      : "Sign in with Google"}
                </RowButton>
                {clientId.trim() || clientSecret.trim() ? (
                  <RowButton disabled={offline || busy} onClick={() => void saveClientOnly()}>
                    Save credentials only
                  </RowButton>
                ) : null}
                {provider.connected && provider.connectedConnectors.includes("gmail") ? (
                  <RowButton disabled={offline || polling} onClick={() => void pollGmail()}>
                    {polling ? "Syncing…" : "Sync Gmail now"}
                  </RowButton>
                ) : null}
                {provider.connected ? (
                  <RowButton disabled={offline || busy} onClick={() => void disconnect()}>
                    Disconnect
                  </RowButton>
                ) : null}
              </div>
            </div>

            {gmailPoller && provider.connected && provider.connectedConnectors.includes("gmail") ? (
              <p className="text-[12px] text-[var(--muted)]">
                Inbound Gmail sync:{" "}
                {gmailPoller.pushActive
                  ? "Live Pub/Sub push active (/api/webhooks/gmail)"
                  : `Automatic historyId poll every ${Math.round(gmailPoller.intervalMs / 1000)}s ($0 LLM)`}
                .
              </p>
            ) : null}

            {manualAuthUrl ? (
              <p className="text-[12.5px]">
                <a
                  href={manualAuthUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 font-medium text-[var(--ink)] underline"
                >
                  Open Google sign-in page
                  <ExternalLink aria-hidden="true" className="h-3.5 w-3.5" />
                </a>
              </p>
            ) : null}
            {note ? <p className="text-[12.5px] text-[var(--ink-secondary)]">{note}</p> : null}
            {error ? <p className="text-[12.5px] text-[var(--danger)]">{error}</p> : null}
          </div>
        </Panel>
      ) : null}
    </div>
  );
}
