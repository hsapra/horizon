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
  readonly activeUserId?: string;
  readonly activeUserName?: string;
  readonly canManageOrgConfig?: boolean;
  readonly defaultOpen?: boolean;
  readonly onConnected?: (connectorIds: readonly ConnectorId[], account?: string) => void;
}

/**
 * Personal OAuth connectors band (strictly `scope: "personal"`).
 * Manages Google Workspace personal accounts (Gmail, Google Calendar, Google Drive)
 * with multi-account support scoped privately to the active person's sub-session.
 */
export function OAuthConnectorsBand({
  api,
  offline,
  activeUserId,
  activeUserName,
  canManageOrgConfig = true,
  defaultOpen = false,
  onConnected,
}: OAuthConnectorsBandProps) {
  const [providers, setProviders] = useState<readonly OAuthProviderStatus[]>([]);
  const [gmailPoller, setGmailPoller] = useState<GmailPollerStatus | null>(null);
  const resolvedUserId = activeUserId ?? "usr_admin";

  const refresh = useCallback(async () => {
    if (offline) {
      return;
    }
    const personalRes = await api.listOAuthProviders("personal", resolvedUserId);
    if (personalRes.ok) {
      setProviders(personalRes.data.providers);
      setGmailPoller(personalRes.data.gmailPoller);
    }
  }, [api, offline, resolvedUserId]);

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
    <Band title="Google">
      {providers.map((provider) => (
        <PersonalOAuthProviderRow
          key={`${resolvedUserId}:${provider.id}`}
          provider={provider}
          gmailPoller={provider.id === "google" ? gmailPoller : null}
          api={api}
          offline={offline}
          activeUserId={resolvedUserId}
          activeUserName={activeUserName}
          canManageOrgConfig={canManageOrgConfig}
          defaultOpen={defaultOpen}
          onRefresh={refresh}
          onConnected={onConnected}
        />
      ))}
    </Band>
  );
}

function PersonalOAuthProviderRow({
  provider,
  gmailPoller,
  api,
  offline,
  activeUserId,
  activeUserName,
  canManageOrgConfig,
  defaultOpen,
  onRefresh,
  onConnected,
}: {
  readonly provider: OAuthProviderStatus;
  readonly gmailPoller: GmailPollerStatus | null;
  readonly api: ControlPlane;
  readonly offline: boolean;
  readonly activeUserId: string;
  readonly activeUserName?: string;
  readonly canManageOrgConfig: boolean;
  readonly defaultOpen: boolean;
  readonly onRefresh: () => Promise<void>;
  readonly onConnected?: (connectorIds: readonly ConnectorId[], account?: string) => void;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [showAppSetup, setShowAppSetup] = useState(!provider.clientConfigured);
  const [selectedServices, setSelectedServices] = useState<readonly ConnectorId[]>(() =>
    provider.services.map((s) => s.connectorId),
  );
  const [accountLabel, setAccountLabel] = useState("");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [polling, setPolling] = useState(false);
  const [manualAuthUrl, setManualAuthUrl] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!provider.clientConfigured) {
      setShowAppSetup(true);
    }
  }, [provider.clientConfigured]);

  const accounts = provider.accounts;
  const detailText =
    accounts.length > 0
      ? `${accounts.length} personal ${accounts.length === 1 ? "account" : "accounts"} for ${activeUserName ?? "you"}`
      : "Gmail, Google Calendar, and Google Drive";

  const scopeTargetParams = () => ({
    scope: "personal" as const,
    userId: activeUserId,
  });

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
    setShowAppSetup(false);
    setNote("Google Cloud OAuth app credentials saved in host vault.");
    await onRefresh();
    return true;
  }

  async function addAccount() {
    setError(null);
    setNote(null);
    setManualAuthUrl(null);
    if (clientId.trim() || clientSecret.trim() || !provider.clientConfigured) {
      if (!canManageOrgConfig && !provider.clientConfigured) {
        setError("Ask an org admin to configure the Google OAuth app credentials first.");
        return;
      }
      const saved = await saveClientOnly();
      if (!saved) {
        return;
      }
    }
    setBusy(true);
    const res = await api.startOAuth(provider.id, {
      services: selectedServices,
      ...scopeTargetParams(),
      ...(accountLabel.trim() ? { label: accountLabel.trim() } : {}),
    });
    setBusy(false);
    if (!res.ok) {
      setError(res.message ?? "Could not start Google OAuth flow.");
      return;
    }
    setAccountLabel("");
    const popup = window.open(
      res.data.authorizeUrl,
      `horizon-oauth-${provider.id}`,
      "width=540,height=700,noopener=no",
    );
    if (!popup) {
      setManualAuthUrl(res.data.authorizeUrl);
      setNote("Popup was blocked by your browser — open the sign-in link below.");
    } else {
      setNote("Choose the Google account to connect; Horizon will update automatically.");
    }
  }

  async function makeDefault(accountId: string) {
    setBusy(true);
    setError(null);
    const res = await api.setDefaultOAuthAccount(provider.id, {
      accountId,
      ...scopeTargetParams(),
    });
    setBusy(false);
    if (res.ok) {
      await onRefresh();
    } else {
      setError(res.message ?? "Could not update default account.");
    }
  }

  async function removeAccount(accountId: string) {
    setBusy(true);
    setError(null);
    setNote(null);
    const res = await api.disconnectOAuth(provider.id, {
      ...scopeTargetParams(),
      accountId,
    });
    setBusy(false);
    if (res.ok) {
      setNote("Account removed.");
      await onRefresh();
    } else {
      setError(res.message ?? "Could not remove account.");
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
          ? `Synced ${res.data.newMessages} new thread(s) across ${res.data.polledAccounts.length} inbox(es).`
          : `Checked ${res.data.polledAccounts.length} inbox(es) — all up to date.`,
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
            {accounts.length > 0 ? <Ready /> : null}
            <RowButton aria-expanded={open} disabled={offline} onClick={() => setOpen((v) => !v)}>
              {open ? "Close" : accounts.length > 0 ? "Manage accounts" : "Set up"}
            </RowButton>
          </div>
        }
      />
      {open ? (
        <Panel>
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] pb-3">
              <span className="tabular-nums text-[12px] font-medium text-[var(--ink-secondary)]">
                Personal · {activeUserName ?? "You"} ({accounts.length})
              </span>
              {provider.clientConfigured && canManageOrgConfig ? (
                <button
                  type="button"
                  onClick={() => setShowAppSetup((v) => !v)}
                  className="text-[12px] text-[var(--muted)] hover:text-[var(--ink)] hover:underline"
                >
                  {showAppSetup ? "Hide Google Cloud app setup" : "Google Cloud app settings"}
                </button>
              ) : null}
            </div>

            <p className="text-[12px] text-[var(--muted)]">
              Private to {activeUserName ?? "your"} scoped sub-sessions. Add one or more personal or
              work Google accounts for Gmail, Calendar, and Drive.
            </p>

            {accounts.length > 0 ? (
              <ul className="divide-y divide-[var(--border)] border-y border-[var(--border)]">
                {accounts.map((acct) => (
                  <li
                    key={acct.id}
                    className="flex flex-wrap items-center gap-3 py-2.5 text-[12.5px]"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-[var(--ink)]">{acct.email}</span>
                        {acct.label ? (
                          <span className="rounded-[5px] border border-[var(--border)] px-1.5 py-0.5 text-[11px] text-[var(--ink-secondary)]">
                            {acct.label}
                          </span>
                        ) : null}
                        {acct.isDefault ? (
                          <span className="text-[11.5px] text-[var(--muted)]">· default</span>
                        ) : null}
                      </div>
                      <div className="mt-0.5 text-[12px] text-[var(--muted)]">
                        {acct.services
                          .map(
                            (s) => provider.services.find((x) => x.connectorId === s)?.label ?? s,
                          )
                          .join(", ")}
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      {!acct.isDefault ? (
                        <button
                          type="button"
                          disabled={offline || busy}
                          onClick={() => void makeDefault(acct.id)}
                          className="text-[12px] text-[var(--ink)] hover:underline disabled:text-[var(--muted)]"
                        >
                          Set default
                        </button>
                      ) : null}
                      <button
                        type="button"
                        disabled={offline || busy}
                        onClick={() => void removeAccount(acct.id)}
                        className="text-[12px] text-[var(--muted)] hover:text-[var(--danger)] hover:underline disabled:opacity-50"
                      >
                        Remove
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            ) : null}

            {showAppSetup && canManageOrgConfig ? (
              <div className="space-y-4 border-b border-[var(--border)] pb-4">
                <div className="space-y-2">
                  <div className="text-[12.5px] font-medium text-[var(--ink)]">
                    1. Enable Google APIs you want to connect
                  </div>
                  <div className="flex flex-wrap items-center gap-3">
                    {provider.services.map((svc) =>
                      svc.enableApiUrl ? (
                        <a
                          key={svc.connectorId}
                          href={svc.enableApiUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 text-[12px] text-[var(--ink)] hover:underline"
                        >
                          Enable {svc.label} API
                          <ExternalLink aria-hidden="true" className="h-3 w-3" />
                        </a>
                      ) : null,
                    )}
                  </div>
                </div>

                <div className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[12.5px] font-medium text-[var(--ink)]">
                      2. Paste these allowlist URLs into your Google Web OAuth client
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
                    3. Save your Google OAuth Client ID and Client Secret (one time)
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
                          provider.clientConfigured
                            ? "Saved in vault (blank to keep)"
                            : "GOCSPX-..."
                        }
                        className={`${INPUT} mt-1 w-full`}
                      />
                    </div>
                  </div>
                  {clientId.trim() || clientSecret.trim() ? (
                    <RowButton disabled={offline || busy} onClick={() => void saveClientOnly()}>
                      Save app credentials
                    </RowButton>
                  ) : null}
                </div>
              </div>
            ) : !provider.clientConfigured ? (
              <p className="border-b border-[var(--border)] pb-3 text-[12px] text-[var(--muted)]">
                Google Workspace OAuth has not been configured by an org admin yet. Ask an admin to
                add the org Google OAuth client in Workspace settings.
              </p>
            ) : null}

            <div className="space-y-2.5">
              <div className="text-[12.5px] font-medium text-[var(--ink)]">
                {accounts.length > 0
                  ? "Add another personal Google account"
                  : "Connect your first personal Google account"}
              </div>
              <div className="flex flex-wrap items-center gap-4">
                {provider.services.map((svc) => (
                  <label
                    key={svc.connectorId}
                    htmlFor={`oauth-svc-${svc.connectorId}-personal`}
                    className="inline-flex cursor-pointer items-center gap-1.5 text-[12.5px] text-[var(--ink)]"
                  >
                    <input
                      id={`oauth-svc-${svc.connectorId}-personal`}
                      type="checkbox"
                      checked={selectedServices.includes(svc.connectorId)}
                      onChange={() => toggleService(svc.connectorId)}
                      className="h-3.5 w-3.5 accent-[var(--accent)]"
                    />
                    <ProviderLogo id={svc.connectorId} />
                    <span>{svc.label}</span>
                  </label>
                ))}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  value={accountLabel}
                  onChange={(e) => setAccountLabel(e.target.value)}
                  aria-label="Account label"
                  placeholder="Label (optional, e.g. work, personal)"
                  className={`${INPUT} w-64`}
                />
                <RowButton
                  disabled={offline || busy || (!provider.clientConfigured && !canManageOrgConfig)}
                  onClick={() => void addAccount()}
                >
                  {busy
                    ? "Opening…"
                    : accounts.length > 0
                      ? "+ Add Google account"
                      : "Sign in with Google"}
                </RowButton>
                {accounts.length > 0 ? (
                  <RowButton disabled={offline || polling} onClick={() => void pollGmail()}>
                    {polling ? "Syncing…" : "Sync inboxes now"}
                  </RowButton>
                ) : null}
              </div>
            </div>

            {gmailPoller && gmailPoller.trackedAccounts.length > 0 ? (
              <p className="tabular-nums text-[12px] text-[var(--muted)]">
                Inbound Gmail sync ({gmailPoller.trackedAccounts.length}{" "}
                {gmailPoller.trackedAccounts.length === 1 ? "inbox" : "inboxes"}):{" "}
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
