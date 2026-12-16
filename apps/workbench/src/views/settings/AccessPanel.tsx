import { type Crew, type OrgMember, memberTeams } from "@horizon/core";
import { useEffect, useState } from "react";
import type {
  ControlPlane,
  Doctor,
  InviteRole,
  SlackDirectoryMember,
} from "../../api/controlPlane";
import { Button } from "../../components/Button";
import { ROLE_LABEL } from "../onboarding/setupFlow";
import { InviteRow, OrgAccessRows } from "../shared/AccessRows";
import { ConnectorsAndMcpPanel } from "../shared/ConnectorsAndMcpPanel";
import { Band, INPUT } from "../shared/Rows";
import { WebhooksBand } from "./WebhooksBand";

const POLICY_COPY: Record<Crew["access"]["personalToSharedPolicy"], string> = {
  deny: "Deny",
  "redact-and-confirm": "Redact and confirm",
  "allow-classified": "Allow classified",
};

function memberRoleKey(roleLabel: string): InviteRole {
  const lower = roleLabel.trim().toLowerCase();
  if (lower.includes("admin") || lower.includes("owner")) {
    return "admin";
  }
  if (lower.includes("builder")) {
    return "builder";
  }
  return "member";
}

export function AccessPanel({
  crews,
  members,
  orgTeams,
  activeUserId,
  activeUserRole = "admin",
  activeUserTeams,
  api,
  offline,
  doctor,
  team,
  orgUrl,
  onMemberAdded,
  onMemberUpdated,
  onMemberRemoved,
  onMembersImported,
  onTeamsChanged,
}: {
  readonly crews: readonly Crew[];
  readonly members: readonly OrgMember[];
  readonly orgTeams: readonly string[];
  readonly activeUserId?: string;
  readonly activeUserRole?: InviteRole;
  readonly activeUserTeams?: readonly string[];
  readonly api: ControlPlane;
  readonly offline: boolean;
  readonly doctor?: Doctor | null;
  readonly team: string;
  readonly orgUrl: string;
  readonly onMemberAdded?: (member: OrgMember, teams: readonly string[]) => void;
  readonly onMemberUpdated?: (member: OrgMember, teams: readonly string[]) => void;
  readonly onMemberRemoved?: (memberId: string) => void;
  readonly onMembersImported?: (members: readonly OrgMember[], teams: readonly string[]) => void;
  readonly onTeamsChanged?: (teams: readonly string[]) => void;
}) {
  const activeMember = members.find((m) => m.id === activeUserId) ?? members[0];
  const isAdmin = activeUserRole === "admin";
  const allTeams = [
    ...new Set([...orgTeams, ...members.flatMap((m) => memberTeams(m)), ...(team ? [team] : [])]),
  ];
  const visibleConnectorTeams = isAdmin
    ? allTeams
    : activeUserTeams && activeUserTeams.length > 0
      ? activeUserTeams
      : activeMember
        ? memberTeams(activeMember)
        : [];
  const [effectiveUrl, setEffectiveUrl] = useState(orgUrl);
  const [busyMemberId, setBusyMemberId] = useState<string | null>(null);
  const [memberError, setMemberError] = useState<string | null>(null);
  const [slackConnected, setSlackConnected] = useState(false);
  const [slackMembers, setSlackMembers] = useState<readonly SlackDirectoryMember[]>([]);
  const [slackAssignments, setSlackAssignments] = useState<
    Readonly<Record<string, { readonly team: string; readonly role: InviteRole }>>
  >({});
  const [importingSlackId, setImportingSlackId] = useState<string | null>(null);

  useEffect(() => {
    setEffectiveUrl(orgUrl);
  }, [orgUrl]);

  useEffect(() => {
    if (offline || !isAdmin) {
      return;
    }
    let cancelled = false;
    void api.getSlackDirectory().then((res) => {
      if (cancelled || !res.ok) {
        return;
      }
      setSlackConnected(res.data.connected);
      setSlackMembers(res.data.members);
    });
    return () => {
      cancelled = true;
    };
  }, [api, offline, isAdmin]);

  const unlinkedSlackMembers = slackMembers.filter(
    (sm) =>
      !members.some(
        (m) =>
          (m.slackUserId && m.slackUserId === sm.slackUserId) ||
          (sm.email && m.email && m.email.toLowerCase() === sm.email.toLowerCase()),
      ),
  );

  async function handleImportSlackMember(sm: SlackDirectoryMember) {
    const choice = slackAssignments[sm.slackUserId] ?? {
      team: allTeams[0] ?? team ?? "general",
      role: "member" as InviteRole,
    };
    setImportingSlackId(sm.slackUserId);
    setMemberError(null);
    const res = await api.importSlackMembers([
      {
        slackUserId: sm.slackUserId,
        name: sm.name,
        ...(sm.email ? { email: sm.email } : {}),
        role: choice.role,
        team: choice.team,
      },
    ]);
    setImportingSlackId(null);
    if (res.ok) {
      onMembersImported?.(res.data.members, res.data.teams);
    } else {
      setMemberError(res.message ?? "Could not import teammate from Slack.");
    }
  }

  async function handleUpdateMember(
    memberId: string,
    patch: { readonly team?: string; readonly role?: InviteRole },
  ) {
    setBusyMemberId(memberId);
    setMemberError(null);
    const res = await api.updateMember(memberId, patch);
    setBusyMemberId(null);
    if (res.ok) {
      onMemberUpdated?.(res.data.member, res.data.teams);
    } else {
      setMemberError(res.message ?? "Could not update teammate.");
    }
  }

  async function handleRemoveMember(memberId: string) {
    setBusyMemberId(memberId);
    setMemberError(null);
    const res = await api.removeMember(memberId);
    setBusyMemberId(null);
    if (res.ok) {
      onMemberRemoved?.(res.data.removedId);
    } else {
      setMemberError(res.message ?? "Could not remove teammate.");
    }
  }

  return (
    <div className="space-y-12">
      <div className="border-t border-[var(--border)]">
        <ConnectorsAndMcpPanel
          api={api}
          offline={offline}
          doctor={doctor}
          controlPlaneUrl={effectiveUrl}
          activeUserId={activeMember?.id}
          activeUserName={activeMember?.name}
          activeUserRole={activeUserRole}
          availableTeams={visibleConnectorTeams}
        />
        <Band title="Reach this host">
          <OrgAccessRows
            orgUrl={effectiveUrl}
            api={api}
            offline={offline}
            onOrgUrlChange={setEffectiveUrl}
          />
        </Band>
        <WebhooksBand api={api} offline={offline} orgUrl={effectiveUrl} />
        <Band title="Team">
          <InviteRow
            api={api}
            offline={offline || !isAdmin}
            team={team}
            teams={allTeams}
            orgUrl={effectiveUrl}
            onTeamAdded={onTeamsChanged}
            onMemberAdded={onMemberAdded}
          />
          {slackConnected && isAdmin && !offline && unlinkedSlackMembers.length > 0 ? (
            <details className="mt-4 border-t border-[var(--border)] pt-3">
              <summary className="tabular-nums cursor-pointer text-[13px] font-medium text-[var(--ink)]">
                Import from Slack ({unlinkedSlackMembers.length})
              </summary>
              <p className="mt-1 text-[12.5px] text-[var(--muted)]">
                Link Slack teammates so crews can route approvals to them directly in Slack.
              </p>
              <ul className="mt-3 divide-y divide-[var(--border)] border-t border-[var(--border)]">
                {unlinkedSlackMembers.map((sm) => {
                  const assigned = slackAssignments[sm.slackUserId] ?? {
                    team: allTeams[0] ?? team ?? "general",
                    role: "member" as InviteRole,
                  };
                  const busy = importingSlackId === sm.slackUserId;
                  return (
                    <li
                      key={sm.slackUserId}
                      className="flex flex-wrap items-center gap-2.5 py-2.5 text-[13px]"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="font-medium text-[var(--ink)]">{sm.name}</div>
                        <div className="truncate text-[12px] text-[var(--muted)]">
                          {[sm.title, sm.email].filter(Boolean).join(" · ") || sm.slackUserId}
                        </div>
                      </div>
                      <select
                        aria-label={`Team for ${sm.name}`}
                        value={assigned.team}
                        disabled={busy}
                        onChange={(e) =>
                          setSlackAssignments((prev) => ({
                            ...prev,
                            [sm.slackUserId]: { ...assigned, team: e.target.value },
                          }))
                        }
                        className={`${INPUT} h-7 py-0 text-[12px]`}
                      >
                        {allTeams.map((t) => (
                          <option key={t} value={t}>
                            {t}
                          </option>
                        ))}
                      </select>
                      <select
                        aria-label={`Role for ${sm.name}`}
                        value={assigned.role}
                        disabled={busy}
                        onChange={(e) =>
                          setSlackAssignments((prev) => ({
                            ...prev,
                            [sm.slackUserId]: {
                              ...assigned,
                              role: e.target.value as InviteRole,
                            },
                          }))
                        }
                        className={`${INPUT} h-7 py-0 text-[12px]`}
                      >
                        {(Object.keys(ROLE_LABEL) as InviteRole[]).map((r) => (
                          <option key={r} value={r}>
                            {ROLE_LABEL[r]}
                          </option>
                        ))}
                      </select>
                      <Button
                        variant="secondary"
                        disabled={busy}
                        onClick={() => void handleImportSlackMember(sm)}
                        className="h-7 px-2.5 text-[12px]"
                      >
                        {busy ? "Importing…" : "Import"}
                      </Button>
                    </li>
                  );
                })}
              </ul>
            </details>
          ) : null}
        </Band>
      </div>
      <section aria-labelledby="connectors-heading">
        <h2 id="connectors-heading" className="text-[15px] font-semibold">
          Connector access by crew
        </h2>
        <p className="mt-0.5 text-[13px] text-[var(--muted)]">
          Service and team accounts run shared work. Personal connectors only exist inside their
          owner's sub-session, and promotion to shared context follows each crew's policy.
        </p>
        {crews.length === 0 ? (
          <p className="mt-4 border-y border-[var(--border)] py-3 text-[13px] text-[var(--muted)]">
            No crews yet. Each crew's service accounts and personal connectors show up here.
          </p>
        ) : (
          <div className="mt-4 overflow-x-auto">
            <table className="w-full min-w-[760px] text-left text-[13px]">
              <thead>
                <tr className="text-[12px] text-[var(--muted)]">
                  <th className="pb-2 font-normal">Crew</th>
                  <th className="pb-2 font-normal">Service accounts</th>
                  <th className="pb-2 font-normal">Personal connectors</th>
                  <th className="pb-2 font-normal">Personal to shared</th>
                </tr>
              </thead>
              <tbody>
                {crews.map((crew) => (
                  <tr key={crew.id} className="border-t border-[var(--border)] align-top">
                    <td className="py-3 pr-6">
                      <div className="font-medium text-[var(--ink)]">{crew.name}</div>
                      <div className="tabular-nums text-[12px] text-[var(--muted)]">
                        {crew.access.activeUsers}{" "}
                        {crew.access.activeUsers === 1 ? "person" : "people"} ·{" "}
                        {crew.access.surfaces.join(", ")}
                      </div>
                    </td>
                    <td className="py-3 pr-6 text-[var(--ink-secondary)]">
                      {crew.access.serviceConnectors.join(", ") || "None"}
                    </td>
                    <td className="py-3 pr-6 text-[var(--ink-secondary)]">
                      {crew.access.personalConnectors.length > 0
                        ? crew.access.personalConnectors.join(", ")
                        : "None"}
                    </td>
                    <td className="py-3 whitespace-nowrap text-[var(--ink)]">
                      {POLICY_COPY[crew.access.personalToSharedPolicy]}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section aria-labelledby="members-heading">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 id="members-heading" className="text-[15px] font-semibold">
            People and sub-sessions
          </h2>
          <span className="tabular-nums text-[12px] text-[var(--muted)]">
            {members.length} {members.length === 1 ? "person" : "people"} · {allTeams.length}{" "}
            {allTeams.length === 1 ? "team" : "teams"}
          </span>
        </div>
        {memberError ? (
          <p role="alert" className="mt-2 text-[12.5px] text-[var(--danger)]">
            {memberError}
          </p>
        ) : null}
        <ul className="mt-4">
          {members.map((member) => {
            const isBusy = busyMemberId === member.id;
            const isSelf = member.id === activeUserId;
            const roleKey = memberRoleKey(member.role);
            const teamsForMember = memberTeams(member);
            return (
              <li
                key={member.id}
                className="flex flex-wrap items-center gap-3 border-t border-[var(--border)] py-3 last:border-b"
              >
                <div className="min-w-0 flex-1 text-[13px]">
                  <div className="text-[var(--ink)]">
                    <span className="font-medium">{member.name}</span>
                    {!isAdmin ? (
                      <span className="text-[var(--muted)]">
                        {" "}
                        · {member.role} · {teamsForMember.join(", ")}
                      </span>
                    ) : null}
                  </div>
                  <div className="mt-0.5 text-[12.5px] text-[var(--muted)]">
                    {member.subSessionPolicy}
                    {" · "}
                    {member.personalConnectors.length > 0
                      ? member.personalConnectors.join(", ")
                      : "No personal connectors"}
                    {member.slackUserId ? " · Slack linked" : ""}
                  </div>
                </div>
                {isAdmin && !offline ? (
                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    <select
                      aria-label={`Team for ${member.name}`}
                      value={member.team}
                      disabled={isBusy}
                      onChange={(e) => void handleUpdateMember(member.id, { team: e.target.value })}
                      className={`${INPUT} h-7 py-0 text-[12px]`}
                    >
                      {allTeams.map((t) => (
                        <option key={t} value={t}>
                          {t}
                        </option>
                      ))}
                    </select>
                    <select
                      aria-label={`Role for ${member.name}`}
                      value={roleKey}
                      disabled={isBusy}
                      onChange={(e) =>
                        void handleUpdateMember(member.id, {
                          role: e.target.value as InviteRole,
                        })
                      }
                      className={`${INPUT} h-7 py-0 text-[12px]`}
                    >
                      {(Object.keys(ROLE_LABEL) as InviteRole[]).map((r) => (
                        <option key={r} value={r}>
                          {ROLE_LABEL[r]}
                        </option>
                      ))}
                    </select>
                    {!isSelf ? (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleRemoveMember(member.id)}
                        className="text-[12px] text-[var(--muted)] hover:text-[var(--danger)] hover:underline disabled:opacity-50"
                      >
                        Remove
                      </button>
                    ) : null}
                  </div>
                ) : (
                  <div className="shrink-0 text-right text-[12.5px] text-[var(--ink-secondary)]">
                    {teamsForMember.join(", ")}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </section>
    </div>
  );
}
