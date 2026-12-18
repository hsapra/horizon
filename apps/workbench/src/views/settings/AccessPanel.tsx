import { type OrgMember, memberTeams, roleFromLabel } from "@horizon/core";
import { Users } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ControlPlane,
  Doctor,
  InviteRole,
  SlackDirectoryChannel,
  SlackDirectoryMember,
  SlackDirectoryUserGroup,
  SlackManagedTeam,
} from "../../api/controlPlane";
import { Button } from "../../components/Button";
import { ROLE_LABEL } from "../onboarding/setupFlow";
import { InviteRow, OrgAccessRows } from "../shared/AccessRows";
import { ConnectorsAndMcpPanel } from "../shared/ConnectorsAndMcpPanel";
import { Band, ConfirmRemoveButton, Row, RowButton, SelectField } from "../shared/Rows";

export function AccessPanel({
  members,
  orgTeams,
  slackTeams = [],
  activeUserId,
  activeUserRole = "admin",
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
  readonly members: readonly OrgMember[];
  readonly orgTeams: readonly string[];
  readonly slackTeams?: readonly SlackManagedTeam[];
  readonly activeUserId?: string;
  readonly activeUserRole?: InviteRole;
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
  const isAdmin = activeUserRole === "admin";
  const allTeams = [
    ...new Set([...orgTeams, ...members.flatMap((m) => memberTeams(m)), ...(team ? [team] : [])]),
  ];
  const [effectiveUrl, setEffectiveUrl] = useState(orgUrl);
  const [busyMemberId, setBusyMemberId] = useState<string | null>(null);
  const [memberError, setMemberError] = useState<string | null>(null);
  const [slackConnected, setSlackConnected] = useState(false);
  const [slackLoading, setSlackLoading] = useState(false);
  const [slackMembers, setSlackMembers] = useState<readonly SlackDirectoryMember[]>([]);
  const [slackChannels, setSlackChannels] = useState<readonly SlackDirectoryChannel[]>([]);
  const [slackUserGroups, setSlackUserGroups] = useState<readonly SlackDirectoryUserGroup[]>([]);
  const [slackWarnings, setSlackWarnings] = useState<readonly string[]>([]);
  const [slackTeamBusy, setSlackTeamBusy] = useState<string | null>(null);
  const [slackTeamError, setSlackTeamError] = useState<string | null>(null);
  const [skippedSlackTeams, setSkippedSlackTeams] = useState<readonly string[]>([]);
  const [slackAssignments, setSlackAssignments] = useState<
    Readonly<Record<string, { readonly team: string; readonly role: InviteRole }>>
  >({});
  const [importingSlackId, setImportingSlackId] = useState<string | null>(null);
  const [importingAllSlack, setImportingAllSlack] = useState(false);
  const slackReqRef = useRef(0);

  useEffect(() => {
    setEffectiveUrl(orgUrl);
  }, [orgUrl]);

  const refreshSlackDirectory = useCallback(async () => {
    if (offline || !isAdmin) {
      return;
    }
    const reqId = ++slackReqRef.current;
    setSlackLoading(true);
    const res = await api.getSlackDirectory();
    if (reqId !== slackReqRef.current) {
      return;
    }
    setSlackLoading(false);
    if (!res.ok) {
      setSlackConnected(false);
      setSlackMembers([]);
      setSlackChannels([]);
      setSlackUserGroups([]);
      setSlackWarnings([]);
      setSlackTeamError(res.message ?? "Could not load Slack directory.");
      return;
    }
    setSlackTeamError(null);
    setSlackConnected(res.data.connected);
    setSlackMembers(res.data.members);
    setSlackChannels(res.data.channels);
    setSlackUserGroups(res.data.userGroups ?? []);
    setSlackWarnings(res.data.warnings ?? []);
  }, [api, offline, isAdmin]);

  useEffect(() => {
    void refreshSlackDirectory();
  }, [refreshSlackDirectory]);

  const unlinkedSlackMembers = slackMembers.filter(
    (sm) =>
      !members.some(
        (m) =>
          (m.slackUserId && m.slackUserId === sm.slackUserId) ||
          (sm.email && m.email && m.email.toLowerCase() === sm.email.toLowerCase()),
      ),
  );

  const syncedSlackTeamIds = new Set(slackTeams.map((t) => t.id));
  const linkedSlackUserIds = new Set(
    members.map((m) => m.slackUserId?.trim()).filter((id): id is string => Boolean(id)),
  );
  const unimportedSlackGroups = slackUserGroups.filter((g) => !syncedSlackTeamIds.has(g.id));
  const slackTeamRows =
    slackUserGroups.length > 0
      ? slackUserGroups.map((g) => ({
          id: g.id,
          name: g.name,
          detail: [
            g.handle ? `@${g.handle}` : "",
            `${g.userIds.filter((id) => linkedSlackUserIds.has(id)).length} of ${g.userIds.length} linked`,
          ]
            .filter(Boolean)
            .join(" · "),
          synced: syncedSlackTeamIds.has(g.id),
        }))
      : slackTeams.map((t) => ({
          id: t.id,
          name: t.name,
          detail: t.handle ? `@${t.handle}` : undefined,
          synced: true,
        }));

  async function handleSyncSlackTeams(groupIds?: readonly string[], key = "refresh") {
    setSlackTeamBusy(key);
    setSlackTeamError(null);
    setSkippedSlackTeams([]);
    const res = await api.importSlackTeams(groupIds);
    setSlackTeamBusy(null);
    if (res.ok) {
      setSkippedSlackTeams((res.data.skippedGroups ?? []).map((g) => g.name));
      if (onMembersImported) {
        onMembersImported(res.data.members, res.data.teams);
      } else {
        onTeamsChanged?.(res.data.teams);
      }
      void refreshSlackDirectory();
    } else {
      setSlackTeamError(res.message ?? "Could not sync Slack teams.");
    }
  }

  async function handleImportAllSlackMembers() {
    if (unlinkedSlackMembers.length === 0) {
      return;
    }
    setImportingAllSlack(true);
    setMemberError(null);
    const payload = unlinkedSlackMembers.map((sm) => {
      const choice = slackAssignments[sm.slackUserId] ?? {
        team: allTeams[0] ?? team ?? "general",
        role: "member" as InviteRole,
      };
      return {
        slackUserId: sm.slackUserId,
        name: sm.name,
        ...(sm.email ? { email: sm.email } : {}),
        role: choice.role,
        team: choice.team,
      };
    });
    const res = await api.importSlackMembers(payload);
    setImportingAllSlack(false);
    if (res.ok) {
      onMembersImported?.(res.data.members, res.data.teams);
    } else {
      setMemberError(res.message ?? "Could not import teammates from Slack.");
    }
  }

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
      <div className="space-y-8">
        <ConnectorsAndMcpPanel
          api={api}
          offline={offline}
          doctor={doctor}
          activeUserId={activeUserId}
          activeUserRole={activeUserRole}
          onConnectorChanged={(id, isConnected) => {
            if (id === "slack") {
              if (isConnected) {
                void refreshSlackDirectory();
              } else {
                slackReqRef.current += 1;
                setSlackLoading(false);
                setSlackConnected(false);
                setSlackMembers([]);
                setSlackChannels([]);
                setSlackUserGroups([]);
                setSlackWarnings([]);
                setSlackTeamError(null);
                setSkippedSlackTeams([]);
              }
            }
          }}
        />
        <div className="border-t border-[var(--border)]">
          <Band title="Reach this host">
            <OrgAccessRows
              orgUrl={effectiveUrl}
              api={api}
              offline={offline}
              onOrgUrlChange={setEffectiveUrl}
            />
          </Band>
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
            {(slackConnected || slackLoading) && isAdmin && !offline ? (
              <div className="mt-4 border-t border-[var(--border)] pt-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="tabular-nums text-[13px] font-medium text-[var(--ink)]">
                      {slackLoading
                        ? "Syncing directory from Slack…"
                        : unlinkedSlackMembers.length > 0
                          ? `Import teammates from Slack (${unlinkedSlackMembers.length} available)`
                          : `Slack directory synced · ${slackMembers.length} teammates · ${slackChannels.length} channels`}
                    </div>
                    <p className="mt-0.5 text-[12.5px] text-[var(--muted)]">
                      {unlinkedSlackMembers.length > 0
                        ? "Choose teams and roles before importing members."
                        : "All Slack teammates are linked."}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {unlinkedSlackMembers.length > 1 ? (
                      <Button
                        variant="primary"
                        disabled={importingAllSlack || slackLoading}
                        onClick={() => void handleImportAllSlackMembers()}
                        className="h-7 px-2.5 text-[12px]"
                      >
                        {importingAllSlack
                          ? "Importing…"
                          : `Import all (${unlinkedSlackMembers.length})`}
                      </Button>
                    ) : null}
                    <Button
                      variant="secondary"
                      disabled={slackLoading}
                      onClick={() => void refreshSlackDirectory()}
                      className="h-7 px-2.5 text-[12px]"
                    >
                      {slackLoading ? "Syncing…" : "Refresh"}
                    </Button>
                  </div>
                </div>
                {slackWarnings.length > 0 ? (
                  <ul className="mt-2 space-y-1 text-[12px] text-[var(--danger)]" role="alert">
                    {slackWarnings.map((w) => (
                      <li key={w}>{w}</li>
                    ))}
                  </ul>
                ) : null}
                {unlinkedSlackMembers.length > 0 ? (
                  <ul className="mt-3 divide-y divide-[var(--border)] border-t border-[var(--border)]">
                    {unlinkedSlackMembers.map((sm) => {
                      const assigned = slackAssignments[sm.slackUserId] ?? {
                        team: allTeams[0] ?? team ?? "general",
                        role: "member" as InviteRole,
                      };
                      const busy = importingSlackId === sm.slackUserId || importingAllSlack;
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
                          <SelectField
                            aria-label={`Team for ${sm.name}`}
                            value={assigned.team}
                            disabled={busy}
                            onChange={(e) =>
                              setSlackAssignments((prev) => ({
                                ...prev,
                                [sm.slackUserId]: { ...assigned, team: e.target.value },
                              }))
                            }
                            className="h-7 py-0 text-[12px]"
                          >
                            {allTeams.map((t) => (
                              <option key={t} value={t}>
                                {t}
                              </option>
                            ))}
                          </SelectField>
                          <SelectField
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
                            className="h-7 py-0 text-[12px]"
                          >
                            {(Object.keys(ROLE_LABEL) as InviteRole[]).map((r) => (
                              <option key={r} value={r}>
                                {ROLE_LABEL[r]}
                              </option>
                            ))}
                          </SelectField>
                          <Button
                            variant="secondary"
                            disabled={busy}
                            onClick={() => void handleImportSlackMember(sm)}
                            className="h-7 px-2.5 text-[12px]"
                          >
                            {importingSlackId === sm.slackUserId ? "Importing…" : "Import"}
                          </Button>
                        </li>
                      );
                    })}
                  </ul>
                ) : null}
              </div>
            ) : null}
            {(slackTeamRows.length > 0 || slackTeamError || skippedSlackTeams.length > 0) &&
            isAdmin &&
            !offline ? (
              <div className="mt-4 border-t border-[var(--border)] pt-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="tabular-nums text-[13px] font-medium text-[var(--ink)]">
                    {slackTeams.length > 0
                      ? `Slack teams · ${slackTeams.length} synced`
                      : unimportedSlackGroups.length > 0
                        ? `Import teams from Slack (${unimportedSlackGroups.length} available)`
                        : "Slack teams"}
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {unimportedSlackGroups.length > 0 ? (
                      <RowButton
                        disabled={Boolean(slackTeamBusy) || slackLoading}
                        onClick={() =>
                          void handleSyncSlackTeams(
                            unimportedSlackGroups.map((g) => g.id),
                            "all",
                          )
                        }
                      >
                        {slackTeamBusy === "all"
                          ? "Importing…"
                          : `Import all (${unimportedSlackGroups.length})`}
                      </RowButton>
                    ) : null}
                    {slackConnected && slackTeams.length > 0 ? (
                      <RowButton
                        disabled={Boolean(slackTeamBusy) || slackLoading}
                        onClick={() => void handleSyncSlackTeams(undefined, "refresh")}
                      >
                        {slackTeamBusy === "refresh" ? "Refreshing…" : "Refresh teams"}
                      </RowButton>
                    ) : null}
                  </div>
                </div>
                {slackTeamError ? (
                  <p role="alert" className="mt-2 text-[12px] text-[var(--danger)]">
                    {slackTeamError}
                  </p>
                ) : null}
                {skippedSlackTeams.length > 0 ? (
                  <p className="mt-2 text-[12px] text-[var(--muted)]">
                    Skipped {skippedSlackTeams.join(", ")}: name already used by another team.
                  </p>
                ) : null}
                {slackTeamRows.length > 0 ? (
                  <div className="mt-2 divide-y divide-[var(--border)] border-t border-[var(--border)]">
                    {slackTeamRows.map((group) => (
                      <Row
                        key={group.id}
                        icon={<Users className="h-4 w-4" />}
                        name={group.name}
                        detail={group.detail}
                        trailing={
                          group.synced ? (
                            <span className="text-[12px] text-[var(--muted)]">Synced</span>
                          ) : (
                            <RowButton
                              disabled={Boolean(slackTeamBusy) || slackLoading}
                              onClick={() => void handleSyncSlackTeams([group.id], group.id)}
                            >
                              {slackTeamBusy === group.id ? "Importing…" : "Import"}
                            </RowButton>
                          )
                        }
                      />
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}
          </Band>
        </div>
      </div>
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
            const roleKey = roleFromLabel(member.role);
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
                        · {ROLE_LABEL[roleKey]}
                        {teamsForMember.length > 0 ? ` · ${teamsForMember.join(", ")}` : ""}
                      </span>
                    ) : null}
                  </div>
                  <div className="mt-0.5 text-[12.5px] text-[var(--muted)]">
                    {member.subSessionPolicy}
                    {" · "}
                    {member.personalConnectors.length > 0
                      ? member.personalConnectors.join(", ")
                      : "No connected accounts"}
                    {member.slackUserId ? " · Slack linked" : ""}
                  </div>
                </div>
                {isAdmin && !offline ? (
                  <div className="flex w-full min-w-0 items-center gap-2 sm:w-auto sm:shrink-0">
                    <SelectField
                      aria-label={`Team for ${member.name}`}
                      value={member.team}
                      disabled={isBusy}
                      onChange={(e) => void handleUpdateMember(member.id, { team: e.target.value })}
                      wrapperClassName="min-w-0 flex-1 sm:flex-none"
                      className="h-7 w-full py-0 text-[12px] sm:w-auto"
                    >
                      {!member.team ? <option value="">No team</option> : null}
                      {allTeams.map((t) => (
                        <option key={t} value={t}>
                          {t}
                        </option>
                      ))}
                    </SelectField>
                    <SelectField
                      aria-label={`Role for ${member.name}`}
                      value={roleKey}
                      disabled={isBusy}
                      onChange={(e) =>
                        void handleUpdateMember(member.id, {
                          role: e.target.value as InviteRole,
                        })
                      }
                      wrapperClassName="min-w-0 flex-1 sm:flex-none"
                      className="h-7 w-full py-0 text-[12px] sm:w-auto"
                    >
                      {(Object.keys(ROLE_LABEL) as InviteRole[]).map((r) => (
                        <option key={r} value={r}>
                          {ROLE_LABEL[r]}
                        </option>
                      ))}
                    </SelectField>
                    {!isSelf ? (
                      <ConfirmRemoveButton
                        label={`Remove ${member.name}`}
                        disabled={isBusy}
                        onConfirm={() => void handleRemoveMember(member.id)}
                      />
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
