import type { Crew, InboxItem, OrgMember } from "@horizon/core";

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
  readonly channel?: string | { readonly id?: string };
  readonly ts?: string;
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

async function slackPost(
  botToken: string,
  method: string,
  body: Record<string, unknown>,
  fetchImpl: typeof fetch,
): Promise<SlackApiResponse | null> {
  try {
    const res = await fetchImpl(`https://slack.com/api/${method}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${botToken}`,
        "content-type": "application/json; charset=utf-8",
      },
      body: JSON.stringify(body),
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

async function listSlackChannels(
  botToken: string,
  fetchImpl: typeof fetch,
): Promise<readonly SlackDirectoryChannel[]> {
  const res = await slackGet(
    botToken,
    "conversations.list?types=public_channel,private_channel&exclude_archived=true&limit=200",
    fetchImpl,
  );
  if (!res?.ok || !Array.isArray(res.channels)) {
    return [];
  }
  return res.channels.flatMap((c) =>
    c.id && c.name && !c.is_archived
      ? [{ id: c.id, name: c.name, isPrivate: Boolean(c.is_private) }]
      : [],
  );
}

function isSlackChannelId(value: string): boolean {
  return /^[CGD][A-Z0-9]{6,}$/.test(value.trim());
}

async function resolveChannelIds(
  botToken: string,
  channelTags: readonly string[],
  fetchImpl: typeof fetch,
): Promise<readonly string[]> {
  const cleaned = channelTags.map((c) => c.trim()).filter(Boolean);
  if (cleaned.length === 0) {
    return [];
  }
  const needsLookup = cleaned.some((c) => !isSlackChannelId(c));
  const knownChannels = needsLookup ? await listSlackChannels(botToken, fetchImpl) : [];
  const byName = new Map(knownChannels.map((c) => [c.name.toLowerCase(), c.id]));

  const ids: string[] = [];
  const seen = new Set<string>();
  for (const tag of cleaned) {
    const resolved = isSlackChannelId(tag)
      ? tag
      : byName.get(tag.replace(/^#+/, "").trim().toLowerCase());
    if (resolved && !seen.has(resolved)) {
      seen.add(resolved);
      ids.push(resolved);
    }
  }
  return ids;
}

async function openSlackDm(
  botToken: string,
  slackUserId: string,
  fetchImpl: typeof fetch,
): Promise<string | null> {
  const res = await slackPost(botToken, "conversations.open", { users: slackUserId }, fetchImpl);
  if (!res?.ok || !res.channel) {
    return null;
  }
  return typeof res.channel === "string" ? res.channel : (res.channel.id ?? null);
}

export async function postInboxItemToSlack(params: {
  readonly botToken: string;
  readonly item: InboxItem;
  readonly crew?: Crew;
  readonly members: readonly OrgMember[];
  readonly fetchImpl?: typeof fetch;
}): Promise<{ readonly channelId: string; readonly messageTs: string } | null> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const assignedNorm = params.item.assignedTo.trim().toLowerCase();
  const assignee =
    params.members.find((m) => m.name.trim().toLowerCase() === assignedNorm) ??
    (params.crew?.ownerId ? params.members.find((m) => m.id === params.crew?.ownerId) : undefined);

  const slackChannelTags = (params.crew?.channels ?? []).filter(
    (c) => c.trim().startsWith("#") || isSlackChannelId(c),
  );
  const resolvedChannels = await resolveChannelIds(params.botToken, slackChannelTags, fetchImpl);
  let targetChannelId = resolvedChannels[0] ?? null;

  if (!targetChannelId && assignee?.slackUserId) {
    targetChannelId = await openSlackDm(params.botToken, assignee.slackUserId, fetchImpl);
  }
  if (!targetChannelId) {
    return null;
  }

  const mention = assignee?.slackUserId ? ` · <@${assignee.slackUserId}>` : "";
  const detailLines = [
    `*${params.item.crewName}* — ${params.item.title}${mention}`,
    params.item.summary,
    ...(params.item.pausedBy ? [`*Guardrail:* ${params.item.pausedBy}`] : []),
    ...(params.item.proposedAction ? [`*Proposed action:* ${params.item.proposedAction}`] : []),
  ];

  const blocks: Record<string, unknown>[] = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: detailLines.join("\n"),
      },
    },
  ];

  if (params.item.category === "approval" || params.item.category === "meta_proposal") {
    blocks.push({
      type: "actions",
      elements: [
        {
          type: "button",
          text: { type: "plain_text", text: "Approve" },
          style: "primary",
          action_id: "horizon_inbox_approve",
          value: params.item.id,
        },
        {
          type: "button",
          text: { type: "plain_text", text: "Decline" },
          style: "danger",
          action_id: "horizon_inbox_decline",
          value: params.item.id,
        },
      ],
    });
  } else {
    blocks.push({
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: "Reply in this thread to answer",
        },
      ],
    });
  }

  const posted = await slackPost(
    params.botToken,
    "chat.postMessage",
    {
      channel: targetChannelId,
      text: `${params.item.crewName}: ${params.item.title}`,
      blocks,
    },
    fetchImpl,
  );
  if (!posted?.ok || !posted.ts) {
    return null;
  }
  const finalChannel =
    typeof posted.channel === "string" ? posted.channel : (posted.channel?.id ?? targetChannelId);
  return { channelId: finalChannel, messageTs: posted.ts };
}

export async function updateSlackInboxMessage(params: {
  readonly botToken: string;
  readonly channelId: string;
  readonly messageTs: string;
  readonly item: InboxItem;
  readonly resolvedBy: string;
  readonly decision: "approve" | "reject";
  readonly outcomeText?: string;
  readonly fetchImpl?: typeof fetch;
}): Promise<boolean> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const verb =
    params.decision === "reject"
      ? "Declined"
      : params.item.category === "known_unknown"
        ? "Answered"
        : params.item.category === "concern"
          ? "Resolved"
          : "Approved";
  const statusLine = `${verb} by ${params.resolvedBy}${params.outcomeText ? ` — ${params.outcomeText}` : ""}`;
  const blocks = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*${params.item.crewName}* — ${params.item.title}\n${params.item.summary}`,
      },
    },
    {
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: statusLine,
        },
      ],
    },
  ];
  const res = await slackPost(
    params.botToken,
    "chat.update",
    {
      channel: params.channelId,
      ts: params.messageTs,
      text: `${params.item.crewName}: ${statusLine}`,
      blocks,
    },
    fetchImpl,
  );
  return Boolean(res?.ok);
}

export async function postCrewUpdateToSlack(params: {
  readonly botToken: string;
  readonly crew: Crew;
  readonly headline: string;
  readonly detail: string;
  readonly url?: string;
  readonly fetchImpl?: typeof fetch;
}): Promise<readonly { readonly channelId: string; readonly messageTs: string }[]> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const slackChannelTags = (params.crew.channels ?? []).filter(
    (c) => c.trim().startsWith("#") || isSlackChannelId(c),
  );
  const channelIds = await resolveChannelIds(params.botToken, slackChannelTags, fetchImpl);
  if (channelIds.length === 0) {
    return [];
  }

  const textLines = [
    `*${params.crew.name}* — ${params.headline}`,
    params.detail,
    ...(params.url ? [`<${params.url}|View details>`] : []),
  ];
  const results: { readonly channelId: string; readonly messageTs: string }[] = [];
  for (const channelId of channelIds) {
    const res = await slackPost(
      params.botToken,
      "chat.postMessage",
      {
        channel: channelId,
        text: `${params.crew.name}: ${params.headline}`,
        blocks: [
          {
            type: "section",
            text: {
              type: "mrkdwn",
              text: textLines.join("\n"),
            },
          },
        ],
      },
      fetchImpl,
    );
    if (res?.ok && res.ts) {
      results.push({
        channelId: typeof res.channel === "string" ? res.channel : (res.channel?.id ?? channelId),
        messageTs: res.ts,
      });
    }
  }
  return results;
}
