import { ExternalLink } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type {
  ConnectorId,
  ConnectorScope,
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
  readonly scope?: ConnectorScope;
  readonly teamId?: string;
  readonly canManageOrgConfig?: boolean;
  readonly defaultOpen?: boolean;
  readonly onConnected?: (connectorIds: readonly ConnectorId[], account?: string) => void;
}

export function OAuthConnectorsBand({
  api,
  offline,
  activeUserId,
  activeUserName,
  scope,
  teamId,
  canManageOrgConfig = true,
  defaultOpen = false,
  onConnected,
}: OAuthConnectorsBandProps) {
  const [orgProviders, setOrgProviders] = useState<readonly OAuthProviderStatus[]>([]);
  const [teamProviders, setTeamProviders] = useState<readonly OAuthProviderStatus[]>([]);
  const [personalProviders, setPersonalProviders] = useState<readonly OAuthProviderStatus[]>([]);
  const [gmailPoller, setGmailPoller] = useState<GmailPollerStatus | null>(null);

  const refresh = useCallback(async () => {
    if (offline) {
      return;
    }
    const [orgRes, teamRes, personalRes] = await Promise.all([
      api.listOAuthProviders("service"),
      teamId ? api.listOAuthProviders("team", undefined, teamId) : Promise.resolve(null),
      activeUserId ? api.listOAuthProviders("personal", activeUserId) : Promise.resolve(null),
    ]);
    if (orgRes.ok) {
      setOrgProviders(orgRes.data.providers);
      setGmailPoller(orgRes.data.gmailPoller);
    }
    if (teamRes?.ok) {
      setTeamProviders(teamRes.data.providers);
    } else if (!teamId) {
      setTeamProviders([]);
    }
    if (personalRes?.ok) {
      setPersonalProviders(personalRes.data.providers);
    } else if (!activeUserId) {
      setPersonalProviders([]);
    }
  }, [api, offline, activeUserId, teamId]);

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

  if (orgProviders.length === 0 && offline) {
    return null;
  }

  return (
    <Band title="Email & calendar">
      {orgProviders.map((orgProvider) => (
        <OAuthProviderRow
          key={orgProvider.id}
          orgProvider={orgProvider}
          teamProvider={teamProviders.find((p) => p.id === orgProvider.id)}
          personalProvider={personalProviders.find((p) => p.id === orgProvider.id)}
          gmailPoller={orgProvider.id === "google" ? gmailPoller : null}
          api={api}
          offline={offline}
          activeUserId={activeUserId}
          activeUserName={activeUserName}
          controlledScope={scope}
          teamId={teamId}
          canManageOrgConfig={canManageOrgConfig}
          defaultOpen={defaultOpen}
          onRefresh={refresh}
          onConnected={onConnected}
        />
      ))}
    </Band>
  );
}

function OAuthProviderRow({
  orgProvider,
  teamProvider,
  personalProvider,
  gmailPoller,
  api,
  offline,
  activeUserId,
  activeUserName,
  controlledScope,
  teamId,
  canManageOrgConfig,
  defaultOpen,
  onRefresh,
  onConnected,
}: {
  readonly orgProvider: OAuthProviderStatus;
  readonly teamProvider?: OAuthProviderStatus;
  readonly personalProvider?: OAuthProviderStatus;
  readonly gmailPoller: GmailPollerStatus | null;
  readonly api: ControlPlane;
  readonly offline: boolean;
  readonly activeUserId?: string;
  readonly activeUserName?: string;
  readonly controlledScope?: ConnectorScope;
  readonly teamId?: string;
  readonly canManageOrgConfig: boolean;
  readonly defaultOpen: boolean;
  readonly onRefresh: () => Promise<void>;
  readonly onConnected?: (connectorIds: readonly ConnectorId[], account?: string) => void;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [localScope, setLocalScope] = useState<ConnectorScope>(
    controlledScope ?? (activeUserId ? "personal" : "service"),
  );
  const [showAppSetup, setShowAppSetup] = useState(!orgProvider.clientConfigured);
  const [selectedServices, setSelectedServices] = useState<readonly ConnectorId[]>(() =>
    orgProvider.services.map((s) => s.connectorId),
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
    if (!orgProvider.clientConfigured) {
      setShowAppSetup(true);
    }
  }, [orgProvider.clientConfigured]);

  const requestedScope = controlledScope ?? localScope;
  const effectiveScope: ConnectorScope =
    requestedScope === "personal" && activeUserId
      ? "personal"
      : requestedScope === "team" && teamId
        ? "team"
        : "service";
  const current =
    effectiveScope === "personal"
      ? (personalProvider ?? orgProvider)
      : effectiveScope === "team"
        ? (teamProvider ?? orgProvider)
        : orgProvider;
  const currentAccounts =
    effectiveScope === "personal"
      ? (personalProvider?.accounts ?? [])
      : effectiveScope === "team"
        ? (teamProvider?.accounts ?? [])
        : orgProvider.accounts;
  const totalConnected =
    orgProvider.accounts.length +
    (teamProvider?.accounts.length ?? 0) +
    (personalProvider?.accounts.length ?? 0);

  const detailText =
    totalConnected > 0
      ? [
          orgProvider.accounts.length > 0 ? `${orgProvider.accounts.length} org shared` : null,
          teamProvider && teamProvider.accounts.length > 0 && teamId
            ? `${teamProvider.accounts.length} ${teamId}`
            : null,
          personalProvider && personalProvider.accounts.length > 0
            ? `${personalProvider.accounts.length} personal (${activeUserName ?? "you"})`
            : null,
        ]
          .filter(Boolean)
          .join(" · ")
      : orgProvider.description;

  const scopeTargetParams = () => ({
    scope: effectiveScope,
    ...(effectiveScope === "personal" && activeUserId ? { userId: activeUserId } : {}),
    ...(effectiveScope === "team" && teamId ? { teamId } : {}),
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
    if (!idTrim && orgProvider.clientConfigured) {
      return true;
    }
    if (!idTrim) {
      setError("Paste your OAuth Client ID first.");
      return false;
    }
    if (!secTrim && !orgProvider.clientConfigured) {
      setError("Paste your OAuth Client Secret first.");
      return false;
    }
    setBusy(true);
    const res = await api.saveOAuthConfig(orgProvider.id, idTrim, secTrim);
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
    if (clientId.trim() || clientSecret.trim() || !orgProvider.clientConfigured) {
      if (!canManageOrgConfig && !orgProvider.clientConfigured) {
        setError("Ask an org admin to configure the Google OAuth app credentials first.");
        return;
      }
      const saved = await saveClientOnly();
      if (!saved) {
        return;
      }
    }
    setBusy(true);
    const res = await api.startOAuth(orgProvider.id, {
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
      `horizon-oauth-${orgProvider.id}`,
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
    const res = await api.setDefaultOAuthAccount(orgProvider.id, {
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
    const res = await api.disconnectOAuth(orgProvider.id, {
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
    if (current.connected && onConnected) {
      onConnected(current.connectedConnectors, current.account);
    }
  }, [current.connected, current.connectedConnectors, current.account, onConnected]);

  const scopeDescription =
    effectiveScope === "personal"
      ? `Private to ${activeUserName ?? "this user"}'s scoped sub-sessions. Add work or personal Google accounts here.`
      : effectiveScope === "team" && teamId
        ? `Shared only with members of ${teamId} and crews assigned to ${teamId}.`
        : "Shared across org crews (e.g. support@, sales@, ops@). Crews can target any connected account by email or label.";

  return (
    <div>
      <Row
        icon={<ProviderLogo id={orgProvider.logoId} />}
        name={orgProvider.displayName}
        detail={detailText}
        trailing={
          <div className="flex items-center gap-2">
            {currentAccounts.length > 0 ? <Ready /> : null}
            <RowButton aria-expanded={open} disabled={offline} onClick={() => setOpen((v) => !v)}>
              {open ? "Close" : currentAccounts.length > 0 ? "Manage accounts" : "Set up"}
            </RowButton>
          </div>
        }
      />
      {open ? (
        <Panel>
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] pb-3">
              {!controlledScope ? (
                <div className="inline-flex rounded-[7px] border border-[var(--border)] p-0.5 text-[12px]">
                  {activeUserId ? (
                    <button
                      type="button"
                      onClick={() => setLocalScope("personal")}
                      className={`rounded-[5px] px-2.5 py-1 transition-colors duration-150 ${
                        effectiveScope === "personal"
                          ? "bg-[var(--accent-soft)] font-medium text-[var(--ink)]"
                          : "text-[var(--muted)] hover:text-[var(--ink)]"
                      }`}
                    >
                      Personal · {activeUserName ?? "You"} ({personalProvider?.accounts.length ?? 0}
                      )
                    </button>
                  ) : null}
                  {teamId ? (
                    <button
                      type="button"
                      onClick={() => setLocalScope("team")}
                      className={`rounded-[5px] px-2.5 py-1 transition-colors duration-150 ${
                        effectiveScope === "team"
                          ? "bg-[var(--accent-soft)] font-medium text-[var(--ink)]"
                          : "text-[var(--muted)] hover:text-[var(--ink)]"
                      }`}
                    >
                      Team · {teamId} ({teamProvider?.accounts.length ?? 0})
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => setLocalScope("service")}
                    className={`rounded-[5px] px-2.5 py-1 transition-colors duration-150 ${
                      effectiveScope === "service"
                        ? "bg-[var(--accent-soft)] font-medium text-[var(--ink)]"
                        : "text-[var(--muted)] hover:text-[var(--ink)]"
                    }`}
                  >
                    Org shared ({orgProvider.accounts.length})
                  </button>
                </div>
              ) : (
                <span className="text-[12px] font-medium text-[var(--ink-secondary)]">
                  {effectiveScope === "personal"
                    ? `Personal · ${activeUserName ?? "You"} (${personalProvider?.accounts.length ?? 0})`
                    : effectiveScope === "team" && teamId
                      ? `Team · ${teamId} (${teamProvider?.accounts.length ?? 0})`
                      : `Org shared (${orgProvider.accounts.length})`}
                </span>
              )}
              {orgProvider.clientConfigured && canManageOrgConfig ? (
                <button
                  type="button"
                  onClick={() => setShowAppSetup((v) => !v)}
                  className="text-[12px] text-[var(--muted)] hover:text-[var(--ink)] hover:underline"
                >
                  {showAppSetup ? "Hide Google Cloud app setup" : "Google Cloud app settings"}
                </button>
              ) : null}
            </div>

            <p className="text-[12px] text-[var(--muted)]">{scopeDescription}</p>

            {currentAccounts.length > 0 ? (
              <ul className="divide-y divide-[var(--border)] border-y border-[var(--border)]">
                {currentAccounts.map((acct) => (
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
                          .map((s) => current.services.find((x) => x.connectorId === s)?.label ?? s)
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
                    1. Enable Google APIs you want crews to use
                  </div>
                  <div className="flex flex-wrap items-center gap-3">
                    {orgProvider.services.map((svc) =>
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
                      {orgProvider.consoleLinks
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
                    {orgProvider.setupNote}
                  </p>
                  <div className="grid grid-cols-1 gap-2">
                    <div>
                      <div className="mb-1 text-[12px] text-[var(--muted)]">
                        Authorized JavaScript origin
                      </div>
                      <CopyField
                        value={orgProvider.javascriptOrigin}
                        label="Authorized JavaScript origin"
                      />
                    </div>
                    <div>
                      <div className="mb-1 text-[12px] text-[var(--muted)]">
                        Authorized redirect URI
                      </div>
                      <CopyField value={orgProvider.redirectUri} label="Authorized redirect URI" />
                    </div>
                  </div>
                </div>

                <div className="space-y-2">
                  <div className="text-[12.5px] font-medium text-[var(--ink)]">
                    3. Save your org Google OAuth Client ID and Client Secret (one time)
                  </div>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <div>
                      <label
                        htmlFor={`oauth-cid-${orgProvider.id}`}
                        className="block text-[12px] text-[var(--muted)]"
                      >
                        OAuth Client ID
                      </label>
                      <input
                        id={`oauth-cid-${orgProvider.id}`}
                        type="text"
                        value={clientId}
                        onChange={(e) => setClientId(e.target.value)}
                        placeholder={
                          orgProvider.clientIdPreview
                            ? `Saved (${orgProvider.clientIdPreview})`
                            : "123456-abc.apps.googleusercontent.com"
                        }
                        className={`${INPUT} mt-1 w-full`}
                      />
                    </div>
                    <div>
                      <label
                        htmlFor={`oauth-csec-${orgProvider.id}`}
                        className="block text-[12px] text-[var(--muted)]"
                      >
                        OAuth Client Secret
                      </label>
                      <input
                        id={`oauth-csec-${orgProvider.id}`}
                        type="password"
                        value={clientSecret}
                        onChange={(e) => setClientSecret(e.target.value)}
                        placeholder={
                          orgProvider.clientConfigured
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
            ) : !orgProvider.clientConfigured ? (
              <p className="border-b border-[var(--border)] pb-3 text-[12px] text-[var(--muted)]">
                Google Workspace OAuth has not been configured by an org admin yet. Ask an admin to
                add the org Google OAuth client in Workspace settings.
              </p>
            ) : null}

            <div className="space-y-2.5">
              <div className="text-[12.5px] font-medium text-[var(--ink)]">
                {currentAccounts.length > 0
                  ? `Add another ${
                      effectiveScope === "personal"
                        ? "personal"
                        : effectiveScope === "team" && teamId
                          ? `${teamId} team`
                          : "shared org"
                    } Google account`
                  : `Connect ${
                      effectiveScope === "personal"
                        ? "your first personal"
                        : effectiveScope === "team" && teamId
                          ? `a ${teamId} team`
                          : "a shared org"
                    } Google account`}
              </div>
              <div className="flex flex-wrap items-center gap-4">
                {orgProvider.services.map((svc) => (
                  <label
                    key={svc.connectorId}
                    htmlFor={`oauth-svc-${svc.connectorId}-${effectiveScope}`}
                    className="inline-flex cursor-pointer items-center gap-1.5 text-[12.5px] text-[var(--ink)]"
                  >
                    <input
                      id={`oauth-svc-${svc.connectorId}-${effectiveScope}`}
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
                  placeholder={
                    effectiveScope === "personal"
                      ? "Label (optional, e.g. work, personal)"
                      : effectiveScope === "team"
                        ? "Label (optional, e.g. team-inbox)"
                        : "Label (optional, e.g. support, sales)"
                  }
                  className={`${INPUT} w-64`}
                />
                <RowButton
                  disabled={
                    offline || busy || (!orgProvider.clientConfigured && !canManageOrgConfig)
                  }
                  onClick={() => void addAccount()}
                >
                  {busy
                    ? "Opening…"
                    : currentAccounts.length > 0
                      ? "+ Add Google account"
                      : "Sign in with Google"}
                </RowButton>
                {totalConnected > 0 ? (
                  <RowButton disabled={offline || polling} onClick={() => void pollGmail()}>
                    {polling ? "Syncing…" : "Sync inboxes now"}
                  </RowButton>
                ) : null}
              </div>
            </div>

            {gmailPoller && gmailPoller.trackedAccounts.length > 0 ? (
              <p className="text-[12px] text-[var(--muted)]">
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
