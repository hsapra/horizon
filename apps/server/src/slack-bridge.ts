import { type OrgMember, memberTeams, teamSlug } from "@horizon/core";
import type { PersistedOrgMeta, SlackManagedTeam } from "./persistence.js";

export interface SlackDirectoryMember {
  readonly slackUserId: string;
  readonly name: string;
  readonly email?: string;
  readonly title?: string;
}

export interface SlackDirectoryChannel {
  readonly id: string;
  readonly name: string;
  readonly isPrivate: boolean;
}

export interface SlackDirectoryUserGroup {
  readonly id: string;
  readonly name: string;
  readonly handle: string;
  readonly userIds: readonly string[];
}

export interface SlackDirectoryResult {
  readonly members: readonly SlackDirectoryMember[];
  readonly channels: readonly SlackDirectoryChannel[];
  readonly userGroups: readonly SlackDirectoryUserGroup[];
  readonly warnings: readonly string[];
}

export interface SlackUserGroupsResult {
  readonly ok: boolean;
  readonly userGroups: readonly SlackDirectoryUserGroup[];
  readonly error?: string;
}

interface SlackApiResponse {
  readonly ok?: boolean;
  readonly error?: string;
  readonly needed?: string;
  readonly response_metadata?: {
    readonly next_cursor?: string;
  };
  readonly members?: readonly {
    readonly id?: string;
    readonly name?: string;
    readonly real_name?: string;
    readonly deleted?: boolean;
    readonly is_bot?: boolean;
    readonly profile?: {
      readonly real_name?: string;
      readonly display_name?: string;
      readonly email?: string;
      readonly title?: string;
    };
  }[];
  readonly channels?: readonly {
    readonly id?: string;
    readonly name?: string;
    readonly is_private?: boolean;
    readonly is_archived?: boolean;
  }[];
  readonly usergroups?: readonly {
    readonly id?: string;
    readonly name?: string;
    readonly handle?: string;
    readonly date_delete?: number;
    readonly users?: readonly string[];
  }[];
}

async function slackGet(
  botToken: string,
  path: string,
  fetchImpl: typeof fetch,
): Promise<SlackApiResponse | null> {
  try {
    const res = await fetchImpl(`https://slack.com/api/${path}`, {
      method: "GET",
      headers: {
        authorization: `Bearer ${botToken}`,
      },
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) {
      return null;
    }
    return (await res.json()) as SlackApiResponse;
  } catch {
    return null;
  }
}

function formatSlackScopeWarning(
  endpoint: string,
  res: SlackApiResponse | null,
  fallbackScope: string,
): string {
  if (!res) {
    return `Could not reach Slack ${endpoint}. Check network connectivity.`;
  }
  if (res.error === "missing_scope") {
    const scope = res.needed?.trim() || fallbackScope;
    return `Slack app is missing bot scope "${scope}". Add it under OAuth & Permissions and reinstall to workspace.`;
  }
  return `Slack ${endpoint} returned "${res.error ?? "unknown_error"}".`;
}

export async function fetchSlackUserGroups(
  botToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<SlackUserGroupsResult> {
  const res = await slackGet(
    botToken,
    "usergroups.list?include_users=true&include_disabled=false",
    fetchImpl,
  );
  if (!res?.ok) {
    return {
      ok: false,
      userGroups: [],
      error: formatSlackScopeWarning("usergroups.list", res, "usergroups:read"),
    };
  }
  const userGroups: SlackDirectoryUserGroup[] = [];
  if (Array.isArray(res.usergroups)) {
    for (const group of res.usergroups) {
      const id = group.id?.trim() ?? "";
      const name = group.name?.trim() ?? "";
      if (!id || !name || (typeof group.date_delete === "number" && group.date_delete > 0)) {
        continue;
      }
      const handle = group.handle?.trim() ?? "";
      const rawUsers: readonly unknown[] = Array.isArray(group.users) ? group.users : [];
      const userIds: string[] = [
        ...new Set(
          rawUsers
            .filter((u): u is string => typeof u === "string" && u.trim().length > 0)
            .map((u) => u.trim()),
        ),
      ];
      userGroups.push({ id, name, handle, userIds });
    }
  }
  return { ok: true, userGroups };
}

function deduplicateTeamNames(rawTeams: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of rawTeams) {
    const clean = raw.trim();
    const key = teamSlug(clean);
    if (!clean || !key || seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push(clean);
  }
  return out;
}

export function syncSlackUserGroupsToOrg(params: {
  readonly members: readonly OrgMember[];
  readonly orgMeta: PersistedOrgMeta;
  readonly liveGroups: readonly SlackDirectoryUserGroup[];
  readonly selectedGroupIds?: readonly string[];
}): {
  readonly nextMembers: readonly OrgMember[];
  readonly nextOrgMeta: PersistedOrgMeta;
  readonly changedMemberIds: readonly string[];
  readonly syncedGroups: readonly SlackManagedTeam[];
} {
  const prevTracked = params.orgMeta.slackTeams ?? [];
  const requestedIds = (params.selectedGroupIds ?? []).map((id) => id.trim()).filter(Boolean);
  const targetIds =
    requestedIds.length > 0
      ? new Set([...prevTracked.map((t) => t.id), ...requestedIds])
      : prevTracked.length > 0
        ? new Set(prevTracked.map((t) => t.id))
        : new Set(params.liveGroups.map((g) => g.id));

  const activeLiveGroups = params.liveGroups.filter((g) => targetIds.has(g.id));
  const nextSlackTeams: SlackManagedTeam[] = activeLiveGroups.map((g) => ({
    id: g.id,
    name: g.name,
    ...(g.handle ? { handle: g.handle } : {}),
  }));

  // Replace only Slack-made teams so hand-made teams and member roles stay untouched.
  const managedSlugs = new Set(
    [
      ...prevTracked.map((t) => teamSlug(t.name)),
      ...nextSlackTeams.map((t) => teamSlug(t.name)),
    ].filter(Boolean),
  );

  const handMadeOrgTeams = params.orgMeta.teams.filter((t) => !managedSlugs.has(teamSlug(t)));
  const nextOrgTeams = deduplicateTeamNames([
    ...handMadeOrgTeams,
    ...nextSlackTeams.map((t) => t.name),
  ]);

  const changedMemberIds: string[] = [];
  const nextMembers = params.members.map((member) => {
    const existingTeams = memberTeams(member);
    const handMadeForMember = existingTeams.filter((t) => !managedSlugs.has(teamSlug(t)));
    const slackUserId = member.slackUserId?.trim();
    const slackForMember = slackUserId
      ? activeLiveGroups.filter((g) => g.userIds.includes(slackUserId)).map((g) => g.name)
      : [];
    const nextTeams = deduplicateTeamNames([...handMadeForMember, ...slackForMember]);
    const nextPrimary = nextTeams[0] ?? "";
    const changed =
      nextPrimary !== member.team || JSON.stringify(nextTeams) !== JSON.stringify(existingTeams);
    if (!changed) {
      return member;
    }
    changedMemberIds.push(member.id);
    return {
      ...member,
      team: nextPrimary,
      teams: nextTeams,
    };
  });

  return {
    nextMembers,
    nextOrgMeta: {
      ...params.orgMeta,
      teams: nextOrgTeams,
      slackTeams: nextSlackTeams,
    },
    changedMemberIds,
    syncedGroups: nextSlackTeams,
  };
}

export async function fetchSlackDirectory(
  botToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<SlackDirectoryResult> {
  const warnings: string[] = [];
  const members: SlackDirectoryMember[] = [];
  const seenUserIds = new Set<string>();

  let userCursor = "";
  for (let page = 0; page < 5; page += 1) {
    const query = userCursor
      ? `users.list?limit=200&cursor=${encodeURIComponent(userCursor)}`
      : "users.list?limit=200";
    const usersRes = await slackGet(botToken, query, fetchImpl);
    if (!usersRes?.ok) {
      warnings.push(formatSlackScopeWarning("users.list", usersRes, "users:read"));
      break;
    }
    if (Array.isArray(usersRes.members)) {
      for (const u of usersRes.members) {
        if (!u.id || seenUserIds.has(u.id) || u.deleted || u.is_bot || u.id === "USLACKBOT") {
          continue;
        }
        seenUserIds.add(u.id);
        const name = (
          u.profile?.real_name ||
          u.real_name ||
          u.profile?.display_name ||
          u.name ||
          ""
        ).trim();
        if (!name) {
          continue;
        }
        const email = u.profile?.email?.trim();
        const title = u.profile?.title?.trim();
        members.push({
          slackUserId: u.id,
          name,
          ...(email ? { email } : {}),
          ...(title ? { title } : {}),
        });
      }
    }
    const nextCursor = usersRes.response_metadata?.next_cursor?.trim() ?? "";
    if (!nextCursor) {
      break;
    }
    userCursor = nextCursor;
  }

  let channelsRes = await slackGet(
    botToken,
    "conversations.list?types=public_channel,private_channel&exclude_archived=true&limit=200",
    fetchImpl,
  );
  if (channelsRes && !channelsRes.ok && channelsRes.error === "missing_scope") {
    const needed = channelsRes.needed?.trim();
    if (!needed || needed.includes("groups:read")) {
      const publicOnly = await slackGet(
        botToken,
        "conversations.list?types=public_channel&exclude_archived=true&limit=200",
        fetchImpl,
      );
      if (publicOnly?.ok) {
        warnings.push(
          'Private Slack channels require the "groups:read" bot scope (public channels loaded).',
        );
        channelsRes = publicOnly;
      } else {
        warnings.push(formatSlackScopeWarning("conversations.list", publicOnly, "channels:read"));
      }
    } else {
      warnings.push(formatSlackScopeWarning("conversations.list", channelsRes, "channels:read"));
    }
  } else if (!channelsRes?.ok) {
    warnings.push(formatSlackScopeWarning("conversations.list", channelsRes, "channels:read"));
  }

  const channels: SlackDirectoryChannel[] = [];
  if (channelsRes?.ok && Array.isArray(channelsRes.channels)) {
    for (const c of channelsRes.channels) {
      if (!c.id || !c.name || c.is_archived) {
        continue;
      }
      channels.push({
        id: c.id,
        name: c.name,
        isPrivate: Boolean(c.is_private),
      });
    }
  }

  const groupsRes = await fetchSlackUserGroups(botToken, fetchImpl);
  if (!groupsRes.ok && groupsRes.error) {
    warnings.push(groupsRes.error);
  }

  return { members, channels, userGroups: groupsRes.userGroups, warnings };
}
