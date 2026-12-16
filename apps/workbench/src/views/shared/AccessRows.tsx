import type { OrgMember } from "@horizon/core";
import { Globe, Plus, UserPlus } from "lucide-react";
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
  teams,
  orgUrl,
  onTeamAdded,
  onMemberAdded,
}: {
  readonly api: ControlPlane;
  readonly offline: boolean;
  readonly team: string;
  readonly teams?: readonly string[];
  readonly orgUrl?: string;
  readonly onTeamAdded?: (teams: readonly string[]) => void;
  readonly onMemberAdded?: (member: OrgMember, teams: readonly string[]) => void;
}) {
  const teamOptions = teams && teams.length > 0 ? teams : [team];
  const [selectedTeam, setSelectedTeam] = useState(teamOptions[0] ?? team);
  const [role, setRole] = useState<InviteRole>("member");
  const [memberName, setMemberName] = useState("");
  const [addingTeam, setAddingTeam] = useState(false);
  const [newTeamName, setNewTeamName] = useState("");
  const [teamBusy, setTeamBusy] = useState(false);
  const [teamError, setTeamError] = useState<string | null>(null);
  const [addedMemberName, setAddedMemberName] = useState<string | null>(null);
  const [invite, dispatch] = useReducer(inviteReducer, { kind: "idle" });
  const effectiveBase = orgUrl?.trim() || `${location.origin}${location.pathname}`;
  const localOnly = isLocalOnlyUrl(effectiveBase);

  useEffect(() => {
    if (teamOptions.length > 0 && !teamOptions.includes(selectedTeam)) {
      setSelectedTeam(teamOptions[0] ?? team);
    }
  }, [teamOptions, selectedTeam, team]);

  async function handleCreateTeam() {
    const clean = newTeamName.trim();
    if (!clean) {
      return;
    }
    setTeamBusy(true);
    setTeamError(null);
    const res = await api.createTeam(clean);
    setTeamBusy(false);
    if (res.ok) {
      onTeamAdded?.(res.data.teams);
      setSelectedTeam(clean);
      setNewTeamName("");
      setAddingTeam(false);
    } else {
      setTeamError(res.message ?? "Could not add team.");
    }
  }

  async function create() {
    dispatch({ type: "create" });
    setAddedMemberName(null);
    const cleanName = memberName.trim();
    if (cleanName) {
      const result = await api.addMember({
        name: cleanName,
        role,
        team: selectedTeam,
      });
      if (result.ok) {
        onMemberAdded?.(result.data.member, result.data.teams);
        setAddedMemberName(result.data.member.name);
        setMemberName("");
        dispatch({ type: "created", invite: result.data.invite });
      } else {
        dispatch({ type: "failed", error: result.error });
      }
      return;
    }
    const result = await api.invite(role, selectedTeam);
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
        name="Add or invite a teammate"
        detail={
          localOnly
            ? "Assign a team and role (set a Tailscale or Cloudflare URL above for remote invite links)"
            : "Add someone directly to a team or generate a single-use browser invite link"
        }
      />
      <Panel>
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void create();
          }}
        >
          <input
            type="text"
            aria-label="Teammate name (optional)"
            value={memberName}
            onChange={(e) => {
              setMemberName(e.target.value);
              dispatch({ type: "reset" });
            }}
            placeholder="Name (optional — adds teammate right away)"
            className={`${INPUT} min-w-[220px] flex-1`}
          />
          <select
            aria-label="Team"
            value={selectedTeam}
            onChange={(e) => {
              setSelectedTeam(e.target.value);
              dispatch({ type: "reset" });
            }}
            className={`${INPUT} pr-1`}
          >
            {teamOptions.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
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
          <RowButton type="submit" disabled={offline || invite.kind === "creating"}>
            {memberName.trim() ? "Add & create link" : "Generate invite link"}
          </RowButton>
          {!offline ? (
            <button
              type="button"
              onClick={() => {
                setAddingTeam((v) => !v);
                setTeamError(null);
              }}
              className="inline-flex h-8 items-center gap-1 rounded-[7px] px-2 text-[12px] text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
            >
              <Plus aria-hidden="true" className="h-3.5 w-3.5" />
              New team
            </button>
          ) : null}
        </form>

        {addingTeam ? (
          <div className="flex flex-wrap items-center gap-2 pt-2">
            <input
              type="text"
              aria-label="New team name"
              value={newTeamName}
              onChange={(e) => setNewTeamName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void handleCreateTeam();
                }
              }}
              placeholder="Team name (e.g. Support, Design)"
              className={`${INPUT} w-60`}
            />
            <RowButton
              disabled={offline || teamBusy || !newTeamName.trim()}
              onClick={() => void handleCreateTeam()}
            >
              {teamBusy ? "Adding…" : "Add team"}
            </RowButton>
            {teamError ? (
              <span className="text-[12px] text-[var(--danger)]">{teamError}</span>
            ) : null}
          </div>
        ) : null}

        {invite.kind === "ready" ? (
          <div className="space-y-2 border-t border-[var(--border)] pt-3">
            {addedMemberName ? (
              <p className="text-[12.5px] font-medium text-[var(--ink)]">
                Added {addedMemberName} to {selectedTeam}. Share their invite link to sign in:
              </p>
            ) : null}
            <CopyField
              value={inviteUrlFor(effectiveBase, invite.invite.token)}
              label="invite link"
            />
            <p className="tabular-nums text-[12px] text-[var(--muted)]">
              Single use · {selectedTeam} · {ROLE_LABEL[role]} · expires{" "}
              {new Date(invite.invite.expiresAtMs).toLocaleString()}
            </p>
            <p className="text-[12px] text-[var(--muted)]">
              {localOnly
                ? "This link points to 127.0.0.1 (this machine only). Set a Tailscale or Cloudflare URL in Org URL above so teammates on other laptops can open it."
                : "Send this link to your teammate. Opening it in their browser creates their own scoped session."}
            </p>
          </div>
        ) : null}
        {invite.kind === "error" ? (
          <p className="text-[12.5px] text-[var(--danger)]">{joinErrorCopy(invite.error)}</p>
        ) : null}
      </Panel>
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
