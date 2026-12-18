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

export interface SlackDirectoryResult {
  readonly members: readonly SlackDirectoryMember[];
  readonly channels: readonly SlackDirectoryChannel[];
  readonly warnings: readonly string[];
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
    return `Could not reach Slack ${endpoint} — check network connectivity.`;
  }
  if (res.error === "missing_scope") {
    const scope = res.needed?.trim() || fallbackScope;
    return `Slack app is missing bot scope "${scope}" — add it under OAuth & Permissions and reinstall to workspace.`;
  }
  return `Slack ${endpoint} returned "${res.error ?? "unknown_error"}".`;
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

  return { members, channels, warnings };
}
