import { Globe, UserPlus } from "lucide-react";
import { useEffect, useReducer, useState } from "react";
import type { ControlPlane, InviteRole } from "../../api/controlPlane";
import { CopyField } from "../../components/CopyField";
import { ROLE_LABEL, inviteReducer, joinErrorCopy } from "../onboarding/setupFlow";
import { INPUT, Panel, Ready, Row, RowButton } from "./Rows";

function isLocalOnlyUrl(url: string): boolean {
  return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(url.trim());
}

function inviteUrlFor(baseUrl: string, token: string): string {
  const clean = baseUrl.trim().replace(/\/+$/, "");
  if (clean) {
    return `${clean}/#join/${token}`;
  }
  return `${location.origin}${location.pathname}#join/${token}`;
}

export function InviteRow({
  api,
  offline,
  team,
  orgUrl,
}: {
  readonly api: ControlPlane;
  readonly offline: boolean;
  readonly team: string;
  readonly orgUrl?: string;
}) {
  const [role, setRole] = useState<InviteRole>("member");
  const [invite, dispatch] = useReducer(inviteReducer, { kind: "idle" });
  const effectiveBase = orgUrl?.trim() || `${location.origin}${location.pathname}`;
  const localOnly = isLocalOnlyUrl(effectiveBase);

  async function create() {
    dispatch({ type: "create" });
    const result = await api.invite(role, team);
    dispatch(
      result.ok
        ? { type: "created", invite: result.data }
        : { type: "failed", error: result.error },
    );
  }

  return (
    <div>
      <Row
        icon={<UserPlus className="h-4 w-4" />}
        name="Invite a teammate"
        detail={
          localOnly
            ? "Single-use link (set a Tailscale or Cloudflare URL above for remote teammates)"
            : "Creates a single-use link for teammates to join in their browser"
        }
        trailing={
          <span className="flex shrink-0 items-center gap-2">
            <select
              aria-label="Role"
              value={role}
              onChange={(e) => {
                setRole(e.target.value as InviteRole);
                dispatch({ type: "reset" });
              }}
              className={`${INPUT} pr-1`}
            >
              {(Object.keys(ROLE_LABEL) as InviteRole[]).map((r) => (
                <option key={r} value={r}>
                  {ROLE_LABEL[r]}
                </option>
              ))}
            </select>
            <RowButton
              disabled={offline || invite.kind === "creating"}
              onClick={() => void create()}
            >
              Generate invite link
            </RowButton>
          </span>
        }
      />
      {invite.kind === "ready" ? (
        <Panel>
          <CopyField value={inviteUrlFor(effectiveBase, invite.invite.token)} label="invite link" />
          <p className="tabular-nums text-[12px] text-[var(--muted)]">
            Single use · {ROLE_LABEL[role]} · expires{" "}
            {new Date(invite.invite.expiresAtMs).toLocaleString()}
          </p>
          <p className="text-[12px] text-[var(--muted)]">
            {localOnly
              ? "This link points to 127.0.0.1 (this machine only). Set a Tailscale or Cloudflare URL in Org URL above so teammates on other laptops can open it."
              : "Send this link to your teammate. Opening it in their browser creates their own scoped session."}
          </p>
        </Panel>
      ) : null}
      {invite.kind === "error" ? (
        <Panel>
          <p className="text-[12.5px] text-[var(--danger)]">{joinErrorCopy(invite.error)}</p>
        </Panel>
      ) : null}
    </div>
  );
}

const INGRESS = [
  {
    id: "tailscale",
    name: "Tailscale Serve",
    detail: "Private HTTPS inside your team's tailnet (recommended)",
    command: "tailscale serve --bg 4310",
    steps: [
      "Install and sign in to Tailscale on this machine and on teammates' devices.",
      "Run this command in Terminal to expose Horizon privately over HTTPS:",
      "Copy the https://<machine>.<tailnet>.ts.net URL it prints and paste it into Org URL below.",
    ],
  },
  {
    id: "cloudflare",
    name: "Cloudflare Tunnel",
    detail: "Quick public HTTPS URL for webhooks or external teammates",
    command: "cloudflared tunnel --url http://127.0.0.1:4310",
    steps: [
      "Install cloudflared (brew install cloudflared) if you don't have it yet.",
      "Run this command in Terminal (keep it running while sharing):",
      "Copy the https://….trycloudflare.com URL it prints and paste it into Org URL below.",
    ],
  },
] as const;

export function OrgAccessRows({
  orgUrl,
  api,
  offline = false,
  onOrgUrlChange,
}: {
  readonly orgUrl: string;
  readonly api?: ControlPlane;
  readonly offline?: boolean;
  readonly onOrgUrlChange?: (url: string) => void;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const [draftUrl, setDraftUrl] = useState(orgUrl);
  const [saving, setSaving] = useState(false);
  const [saveNote, setSaveNote] = useState<{ readonly ok: boolean; readonly text: string } | null>(
    null,
  );

  useEffect(() => {
    setDraftUrl(orgUrl);
  }, [orgUrl]);

  const localOnly = isLocalOnlyUrl(orgUrl);
  const dirty = draftUrl.trim().replace(/\/+$/, "") !== orgUrl.trim().replace(/\/+$/, "");

  async function saveUrl() {
    const trimmed = draftUrl.trim().replace(/\/+$/, "");
    if (!trimmed) {
      return;
    }
    if (!/^https?:\/\/.+/i.test(trimmed)) {
      setSaveNote({ ok: false, text: "Enter a full http:// or https:// URL." });
      return;
    }
    setSaving(true);
    setSaveNote(null);
    if (api && !offline) {
      const res = await api.setOrgUrl(trimmed);
      setSaving(false);
      if (!res.ok) {
        setSaveNote({ ok: false, text: "Could not save Org URL." });
        return;
      }
      onOrgUrlChange?.(res.data.url);
      setSaveNote({ ok: true, text: "Saved. Invite links and Slack webhooks now use this URL." });
      return;
    }
    setSaving(false);
    onOrgUrlChange?.(trimmed);
    setSaveNote({ ok: true, text: "Saved locally." });
  }

  return (
    <>
      {INGRESS.map((ingress) => (
        <div key={ingress.id}>
          <Row
            icon={<Globe className="h-4 w-4" />}
            name={ingress.name}
            detail={ingress.detail}
            trailing={
              <RowButton
                aria-expanded={open === ingress.id}
                onClick={() => setOpen(open === ingress.id ? null : ingress.id)}
              >
                {open === ingress.id ? "Hide guide" : "Set up"}
              </RowButton>
            }
          />
          {open === ingress.id ? (
            <Panel>
              <ol className="list-decimal space-y-1.5 pl-4 text-[12px] leading-relaxed text-[var(--muted)]">
                <li>{ingress.steps[0]}</li>
                <li>{ingress.steps[1]}</li>
              </ol>
              <CopyField value={ingress.command} label={`${ingress.name} command`} />
              <p className="text-[12px] text-[var(--muted)]">3. {ingress.steps[2]}</p>
            </Panel>
          ) : null}
        </div>
      ))}
      <div>
        <Row
          icon={<Globe className="h-4 w-4" />}
          name="Org URL"
          detail={
            localOnly
              ? "Local only — paste a Tailscale or Cloudflare HTTPS URL to share with teammates"
              : "Shared HTTPS URL used for teammate invites and webhooks"
          }
          trailing={!localOnly ? <Ready /> : undefined}
        />
        <Panel>
          <form
            className="flex flex-wrap items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void saveUrl();
            }}
          >
            <input
              type="url"
              aria-label="Org URL"
              value={draftUrl}
              onChange={(e) => {
                setDraftUrl(e.target.value);
                setSaveNote(null);
              }}
              placeholder="https://horizon.your-tailnet.ts.net"
              className={`${INPUT} font-mono-code min-w-[220px] flex-1 text-[12.5px]`}
            />
            <RowButton type="submit" disabled={saving || !dirty}>
              {saving ? "Saving…" : "Save URL"}
            </RowButton>
          </form>
          {saveNote ? (
            <p
              className={`text-[12px] ${saveNote.ok ? "text-[var(--ink-secondary)]" : "text-[var(--danger)]"}`}
            >
              {saveNote.text}
            </p>
          ) : null}
        </Panel>
      </div>
    </>
  );
}
