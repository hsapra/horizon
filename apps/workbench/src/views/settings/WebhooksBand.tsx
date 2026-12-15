import { KeyRound, RefreshCw, ShieldCheck } from "lucide-react";
import { useEffect, useState } from "react";
import type { ControlPlane, WebhookConfigResponse } from "../../api/controlPlane";
import { CopyField } from "../../components/CopyField";
import { Switch } from "../../components/Switch";
import { Band, Panel, Row, RowButton } from "../shared/Rows";

interface WebhooksBandProps {
  readonly api: ControlPlane;
  readonly offline: boolean;
  readonly orgUrl: string;
}

export function WebhooksBand({ api, offline, orgUrl }: WebhooksBandProps) {
  const [data, setData] = useState<WebhookConfigResponse | null>(null);
  const [openSecrets, setOpenSecrets] = useState(false);
  const [githubSecret, setGithubSecret] = useState("");
  const [slackSecret, setSlackSecret] = useState("");
  const [genericSecret, setGenericSecret] = useState("");
  const [saving, setSaving] = useState(false);
  const [polling, setPolling] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    if (offline) {
      return;
    }
    let cancelled = false;
    void api.getWebhookConfig().then((res) => {
      if (!cancelled && res.ok) {
        setData(res.data);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [api, offline]);

  const base = (orgUrl || data?.publicUrl || "http://127.0.0.1:4310").replace(/\/$/, "");
  const urls = {
    github: `${base}/api/webhooks/github`,
    slack: `${base}/api/webhooks/slack`,
    event: `${base}/api/webhooks/event`,
  };
  const secrets = data?.secrets ?? { github: false, slack: false, generic: false };
  const requireSigned = data?.requireSignedWebhooks ?? false;
  const poller = data?.poller;

  async function saveSecrets() {
    setSaving(true);
    setNote(null);
    const res = await api.updateWebhookConfig({
      ...(githubSecret.trim() ? { githubSecret: githubSecret.trim() } : {}),
      ...(slackSecret.trim() ? { slackSecret: slackSecret.trim() } : {}),
      ...(genericSecret.trim() ? { genericSecret: genericSecret.trim() } : {}),
    });
    setSaving(false);
    if (res.ok) {
      setData((prev) => ({
        ...res.data,
        poller: prev?.poller ?? {
          running: false,
          intervalMs: 60_000,
          lastPollAtMs: null,
          trackedRepos: [],
          liveWebhookRepos: [],
        },
      }));
      setGithubSecret("");
      setSlackSecret("");
      setGenericSecret("");
      setNote("Signing secrets saved in host vault.");
    } else {
      setNote(res.message ?? "Couldn't save webhook settings.");
    }
  }

  async function toggleRequireSigned(next: boolean) {
    setNote(null);
    const res = await api.updateWebhookConfig({ requireSignedWebhooks: next });
    if (res.ok) {
      setData((prev) => (prev ? { ...prev, requireSignedWebhooks: next } : prev));
    }
  }

  async function syncNow() {
    setPolling(true);
    setNote(null);
    const res = await api.triggerWebhookPoll();
    setPolling(false);
    if (res.ok) {
      setData((prev) => (prev ? { ...prev, poller: res.data.poller } : prev));
      setNote(
        res.data.polledRepos.length === 0
          ? "No connected GitHub repos to poll yet."
          : `Checked ${res.data.polledRepos.length} repo(s) · ${res.data.newEvents} new event(s), ${res.data.notModified} unchanged.`,
      );
    } else {
      setNote(res.message ?? "Couldn't poll GitHub events.");
    }
  }

  return (
    <Band title="Webhooks & live events">
      <div className="space-y-3 py-3.5">
        <p className="text-[12.5px] text-[var(--muted)]">
          Point GitHub, Slack, or custom webhooks at these endpoints when deployed on AWS or behind
          HTTPS. On localhost, Horizon's GitHub ETag poller streams PR merges, reviews, and pushes
          automatically with zero tunnel setup.
        </p>
        <div className="grid grid-cols-1 gap-2.5">
          <div>
            <div className="mb-1 text-[12px] text-[var(--muted)]">GitHub webhook URL</div>
            <CopyField value={urls.github} label="GitHub webhook URL" />
          </div>
          <div>
            <div className="mb-1 text-[12px] text-[var(--muted)]">Slack Events API URL</div>
            <CopyField value={urls.slack} label="Slack webhook URL" />
          </div>
          <div>
            <div className="mb-1 text-[12px] text-[var(--muted)]">
              Generic event webhook (Linear, Sentry, PostHog, custom)
            </div>
            <CopyField value={urls.event} label="Generic webhook URL" />
          </div>
        </div>
      </div>

      <Row
        icon={<ShieldCheck aria-hidden="true" className="h-4 w-4" />}
        name="Require HMAC webhook signatures"
        detail="Reject unsigned webhook POSTs with HTTP 401 when no signing secret is configured."
        trailing={
          <Switch
            checked={requireSigned}
            label="Require HMAC webhook signatures"
            onChange={() => {
              if (!offline) {
                void toggleRequireSigned(!requireSigned);
              }
            }}
          />
        }
      />

      <div>
        <Row
          icon={<KeyRound aria-hidden="true" className="h-4 w-4" />}
          name="Webhook signing secrets"
          detail={`GitHub: ${secrets.github ? "Configured" : "Not set"} · Slack: ${secrets.slack ? "Configured" : "Not set"} · Generic: ${secrets.generic ? "Configured" : "Not set"}`}
          trailing={
            <RowButton
              aria-expanded={openSecrets}
              disabled={offline}
              onClick={() => setOpenSecrets((v) => !v)}
            >
              {openSecrets ? "Close" : "Configure"}
            </RowButton>
          }
        />
        {openSecrets ? (
          <Panel>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              <div>
                <label htmlFor="wh-gh-secret" className="block text-[12px] text-[var(--muted)]">
                  GitHub secret
                </label>
                <input
                  id="wh-gh-secret"
                  type="password"
                  value={githubSecret}
                  onChange={(e) => setGithubSecret(e.target.value)}
                  placeholder={secrets.github ? "Saved (enter to rotate)" : "whsec_..."}
                  className="mt-1 h-8 w-full rounded-[6px] border border-[var(--border)] bg-[var(--bg)] px-2.5 text-[13px] text-[var(--ink)] outline-none focus:border-[var(--accent)]"
                />
              </div>
              <div>
                <label htmlFor="wh-slack-secret" className="block text-[12px] text-[var(--muted)]">
                  Slack signing secret
                </label>
                <input
                  id="wh-slack-secret"
                  type="password"
                  value={slackSecret}
                  onChange={(e) => setSlackSecret(e.target.value)}
                  placeholder={secrets.slack ? "Saved (enter to rotate)" : "Signing secret"}
                  className="mt-1 h-8 w-full rounded-[6px] border border-[var(--border)] bg-[var(--bg)] px-2.5 text-[13px] text-[var(--ink)] outline-none focus:border-[var(--accent)]"
                />
              </div>
              <div>
                <label
                  htmlFor="wh-generic-secret"
                  className="block text-[12px] text-[var(--muted)]"
                >
                  Generic event secret
                </label>
                <input
                  id="wh-generic-secret"
                  type="password"
                  value={genericSecret}
                  onChange={(e) => setGenericSecret(e.target.value)}
                  placeholder={secrets.generic ? "Saved (enter to rotate)" : "Shared secret"}
                  className="mt-1 h-8 w-full rounded-[6px] border border-[var(--border)] bg-[var(--bg)] px-2.5 text-[13px] text-[var(--ink)] outline-none focus:border-[var(--accent)]"
                />
              </div>
            </div>
            <div className="flex items-center gap-2">
              <RowButton
                disabled={
                  offline ||
                  saving ||
                  (!githubSecret.trim() && !slackSecret.trim() && !genericSecret.trim())
                }
                onClick={() => void saveSecrets()}
              >
                {saving ? "Saving…" : "Save secrets"}
              </RowButton>
            </div>
          </Panel>
        ) : null}
      </div>

      <Row
        icon={<RefreshCw aria-hidden="true" className="h-4 w-4" />}
        name="Local GitHub ETag poller"
        detail={
          poller && poller.trackedRepos.length > 0
            ? `Watching ${poller.trackedRepos.join(", ")} every ${Math.round(poller.intervalMs / 1000)}s ($0 LLM, zero rate limit on 304)`
            : "Watches connected GitHub repos every 60s when live push webhooks aren't configured."
        }
        trailing={
          <RowButton disabled={offline || polling} onClick={() => void syncNow()}>
            {polling ? "Checking…" : "Poll now"}
          </RowButton>
        }
      />

      {note ? <p className="py-2 text-[12.5px] text-[var(--ink-secondary)]">{note}</p> : null}
    </Band>
  );
}
