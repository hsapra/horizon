import { ExternalLink } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ConnectorId,
  ConnectorScope,
  ControlPlane,
  OAuthProviderStatus,
} from "../../api/controlPlane";
import { CopyField } from "../../components/CopyField";
import { ProviderLogo } from "../../components/ProviderLogo";
import { Band, ConfirmRemoveButton, INPUT, Panel, Ready, Row, RowButton } from "./Rows";

interface OAuthConnectorsBandProps {
  readonly api: ControlPlane;
  readonly offline: boolean;
  readonly scope?: ConnectorScope;
  readonly readOnly?: boolean;
  readonly canManageOrgConfig?: boolean;
  readonly defaultOpen?: boolean;
  readonly onConnected?: (connectorIds: readonly ConnectorId[], account?: string) => void;
}

export function OAuthConnectorsBand({
  api,
  offline,
  scope = "personal",
  readOnly = false,
  canManageOrgConfig = true,
  defaultOpen = false,
  onConnected,
}: OAuthConnectorsBandProps) {
  const [providers, setProviders] = useState<readonly OAuthProviderStatus[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const reqRef = useRef(0);

  const refresh = useCallback(async () => {
    if (offline) {
      return;
    }
    const reqId = ++reqRef.current;
    setLoadError(null);
    const res = await api.listOAuthProviders(scope);
    if (reqId !== reqRef.current) {
      return;
    }
    if (res.ok) {
      setProviders(res.data.providers);
    } else {
      setProviders([]);
      setLoadError(res.message ?? "Could not load Google connections.");
    }
  }, [api, offline, scope]);

  useEffect(() => {
    void refresh();
    return () => {
      reqRef.current += 1;
    };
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
      {loadError ? (
        <p role="alert" className="py-2.5 text-[12.5px] text-[var(--danger)]">
          {loadError}
        </p>
      ) : null}
      {providers.map((provider) => (
        <OAuthProviderRow
          key={`${scope}:${provider.id}`}
          provider={provider}
          api={api}
          offline={offline}
          scope={scope}
          readOnly={readOnly}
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
  provider,
  api,
  offline,
  scope,
  readOnly,
  canManageOrgConfig,
  defaultOpen,
  onRefresh,
  onConnected,
}: {
  readonly provider: OAuthProviderStatus;
  readonly api: ControlPlane;
  readonly offline: boolean;
  readonly scope: ConnectorScope;
  readonly readOnly: boolean;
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
      ? `${accounts.length} connected`
      : "Gmail, Google Calendar, and Google Drive";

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
      scope,
      services: selectedServices,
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
      setNote("Popup was blocked by your browser. Open the sign-in link below.");
    } else {
      setNote("Choose the Google account to connect; Horizon will update automatically.");
    }
  }

  async function makeDefault(accountId: string) {
    setBusy(true);
    setError(null);
    const res = await api.setDefaultOAuthAccount(provider.id, {
      accountId,
      scope,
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
      scope,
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

  useEffect(() => {
    if (provider.connected && onConnected) {
      onConnected(provider.connectedConnectors, provider.account);
    }
  }, [provider.connected, provider.connectedConnectors, provider.account, onConnected]);

  const canEdit = !readOnly && !offline;
  const toggleLabel = open
    ? "Close"
    : readOnly
      ? "View"
      : accounts.length > 0
        ? "Manage accounts"
        : "Set up";

  return (
    <div>
      <Row
        icon={<ProviderLogo id={provider.logoId} />}
        name={provider.displayName}
        detail={detailText}
        trailing={
          readOnly && accounts.length === 0 ? (
            <span className="shrink-0 text-[12.5px] text-[var(--muted)]">Not connected</span>
          ) : (
            <div className="flex shrink-0 items-center gap-2">
              {accounts.length > 0 ? <Ready /> : null}
              <RowButton
                aria-expanded={open}
                disabled={!readOnly && offline}
                onClick={() => setOpen((v) => !v)}
              >
                {toggleLabel}
              </RowButton>
            </div>
          )
        }
      />
      {open ? (
        <Panel>
          <div className="space-y-4">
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
                          <span className="text-[12px] text-[var(--muted)]">· {acct.label}</span>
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
                    {canEdit ? (
                      <div className="flex items-center gap-2">
                        {!acct.isDefault ? (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void makeDefault(acct.id)}
                            className="text-[12px] text-[var(--ink)] hover:underline disabled:text-[var(--muted)]"
                          >
                            Set default
                          </button>
                        ) : null}
                        <ConfirmRemoveButton
                          label={`Remove ${acct.email}`}
                          disabled={busy}
                          onConfirm={() => void removeAccount(acct.id)}
                        />
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : null}

            {!readOnly ? (
              <>
                {provider.clientConfigured && canManageOrgConfig ? (
                  <div className="flex justify-end">
                    <button
                      type="button"
                      onClick={() => setShowAppSetup((v) => !v)}
                      className="text-[12px] text-[var(--muted)] hover:text-[var(--ink)] hover:underline"
                    >
                      {showAppSetup ? "Hide Google Cloud app setup" : "Google Cloud app settings"}
                    </button>
                  </div>
                ) : null}

                {showAppSetup && canManageOrgConfig ? (
                  <div className="space-y-4 border-b border-[var(--border)] pb-4">
                    <div className="space-y-2">
                      <div className="text-[12.5px] font-medium text-[var(--ink)]">
                        Enable Google APIs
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
                          Allowlist URLs for your Google Web OAuth client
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
                        Google OAuth Client ID and Client Secret
                      </div>
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        <div>
                          <label
                            htmlFor={`oauth-cid-${provider.id}-${scope}`}
                            className="block text-[12px] text-[var(--muted)]"
                          >
                            OAuth Client ID
                          </label>
                          <input
                            id={`oauth-cid-${provider.id}-${scope}`}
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
                            htmlFor={`oauth-csec-${provider.id}-${scope}`}
                            className="block text-[12px] text-[var(--muted)]"
                          >
                            OAuth Client Secret
                          </label>
                          <input
                            id={`oauth-csec-${provider.id}-${scope}`}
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
                    Ask an admin to configure the Google OAuth app first.
                  </p>
                ) : null}

                {provider.clientConfigured || canManageOrgConfig ? (
                  <div className="space-y-2.5">
                    <div className="text-[12.5px] font-medium text-[var(--ink)]">
                      {accounts.length > 0
                        ? "Add another Google account"
                        : "Connect a Google account"}
                    </div>
                    <div className="flex flex-wrap items-center gap-4">
                      {provider.services.map((svc) => (
                        <label
                          key={svc.connectorId}
                          htmlFor={`oauth-svc-${svc.connectorId}-${scope}`}
                          className="inline-flex cursor-pointer items-center gap-1.5 text-[12.5px] text-[var(--ink)]"
                        >
                          <input
                            id={`oauth-svc-${svc.connectorId}-${scope}`}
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
                          scope === "service"
                            ? "Label (optional)"
                            : "Label (optional, e.g. work, personal)"
                        }
                        className={`${INPUT} w-full sm:w-64`}
                      />
                      <RowButton disabled={offline || busy} onClick={() => void addAccount()}>
                        {busy
                          ? "Opening…"
                          : accounts.length > 0
                            ? "+ Add Google account"
                            : "Sign in with Google"}
                      </RowButton>
                    </div>
                  </div>
                ) : null}
              </>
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
