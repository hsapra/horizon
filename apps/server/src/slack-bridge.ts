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
  const bySlug = new Map<string, string>();
  for (const raw of rawTeams) {
    const slug = teamSlug(raw);
    if (slug && !bySlug.has(slug)) bySlug.set(slug, raw.trim());
  }
  return [...bySlug.values()];
}

export function syncSlackUserGroupsToOrg(params: {
  readonly members: readonly OrgMember[];
  readonly orgMeta: PersistedOrgMeta;
  readonly liveGroups: readonly SlackDirectoryUserGroup[];
  readonly selectedGroupIds?: readonly string[];
}): {
  readonly nextMembers: readonly OrgMember[];
  readonly nextOrgMeta: PersistedOrgMeta;
  readonly changedMembers: readonly OrgMember[];
  readonly skippedGroups: readonly Pick<SlackDirectoryUserGroup, "id" | "name">[];
} {
  const prevTracked = params.orgMeta.slackTeams ?? [];
  const prevById = new Map(prevTracked.map((t) => [t.id, t]));
  const prevSlugs = new Set(prevTracked.map((t) => teamSlug(t.name)).filter(Boolean));
  const liveById = new Map(params.liveGroups.map((g) => [g.id, g]));
  const requestedIds = (params.selectedGroupIds ?? []).map((id) => id.trim()).filter(Boolean);
  const orderedIds = new Set(
    requestedIds.length > 0
      ? [...prevById.keys(), ...requestedIds]
      : prevTracked.length > 0
        ? prevById.keys()
        : liveById.keys(),
  );

  // Claim hand-made team slugs first so Slack groups can never take them over.
  const claimedSlugs = new Set(
    [...params.orgMeta.teams, ...params.members.flatMap((m) => memberTeams(m))]
      .map(teamSlug)
      .filter((s) => s && !prevSlugs.has(s)),
  );

  const nextSlackTeams: SlackManagedTeam[] = [];
  const skippedGroups: Pick<SlackDirectoryUserGroup, "id" | "name">[] = [];
  const teamsByUser = new Map<string, string[]>();
  for (const id of orderedIds) {
    const g = liveById.get(id);
    if (!g) continue;
    const name = (prevById.get(id)?.name ?? g.name).trim();
    const slug = teamSlug(name);
    if (!slug || claimedSlugs.has(slug)) {
      skippedGroups.push({ id: g.id, name: g.name });
      continue;
    }
    claimedSlugs.add(slug);
    nextSlackTeams.push({ id: g.id, name, ...(g.handle ? { handle: g.handle } : {}) });
    for (const uid of g.userIds) teamsByUser.set(uid, [...(teamsByUser.get(uid) ?? []), name]);
  }

  const keepHandMade = (teams: readonly string[]) =>
    teams.filter((t) => !prevSlugs.has(teamSlug(t)));
  const nextOrgTeams = deduplicateTeamNames([
    ...keepHandMade(params.orgMeta.teams),
    ...nextSlackTeams.map((t) => t.name),
  ]);

  const changedMembers: OrgMember[] = [];
  const nextMembers = params.members.map((member) => {
    const existing = memberTeams(member);
    const uid = member.slackUserId?.trim();
    const nextTeams = deduplicateTeamNames([
      ...keepHandMade(existing),
      ...(uid ? (teamsByUser.get(uid) ?? []) : []),
    ]);
    const nextPrimary = nextTeams[0] ?? "";
    const unchanged =
      nextPrimary === member.team &&
      nextTeams.length === existing.length &&
      nextTeams.every((t, i) => t === existing[i]);
    if (unchanged) return member;
    const updated: OrgMember = { ...member, team: nextPrimary, teams: nextTeams };
    changedMembers.push(updated);
    return updated;
  });

  return {
    nextMembers,
    nextOrgMeta: { ...params.orgMeta, teams: nextOrgTeams, slackTeams: nextSlackTeams },
    changedMembers,
    skippedGroups,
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
