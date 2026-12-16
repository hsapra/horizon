import type { ConnectorOptions } from "./connectors.js";
import type { RpcToolDefinition } from "./types.js";

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, Math.round(n)));
}

function safeSegment(value: unknown, label: string): string {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw || raw.includes("/") || raw.includes("..") || raw.includes("?")) {
    throw new Error(`Invalid ${label}`);
  }
  return encodeURIComponent(raw);
}

/**
 * Parses Datadog credentials from either:
 * - JSON: {"apiKey":"...","appKey":"...","site":"datadoghq.com"}
 * - Compact string: "<apiKey>:<appKey>" or "<apiKey>:<appKey>@<site>"
 */
export function parseDatadogCredential(raw: string): {
  readonly apiKey: string;
  readonly appKey: string;
  readonly site: string;
} {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      return {
        apiKey: typeof parsed.apiKey === "string" ? parsed.apiKey.trim() : "",
        appKey: typeof parsed.appKey === "string" ? parsed.appKey.trim() : "",
        site:
          typeof parsed.site === "string" && parsed.site.trim()
            ? parsed.site
                .trim()
                .replace(/^https?:\/\//, "")
                .replace(/\/+$/, "")
            : "datadoghq.com",
      };
    } catch {
      return { apiKey: "", appKey: "", site: "datadoghq.com" };
    }
  }
  const atIdx = trimmed.lastIndexOf("@");
  const credsPart = atIdx > 0 ? trimmed.slice(0, atIdx) : trimmed;
  const sitePart = atIdx > 0 ? trimmed.slice(atIdx + 1).trim() : "datadoghq.com";
  const colonIdx = credsPart.indexOf(":");
  const apiKey = colonIdx >= 0 ? credsPart.slice(0, colonIdx).trim() : credsPart;
  const appKey = colonIdx >= 0 ? credsPart.slice(colonIdx + 1).trim() : "";
  return {
    apiKey,
    appKey,
    site: sitePart.replace(/^https?:\/\//, "").replace(/\/+$/, "") || "datadoghq.com",
  };
}

/**
 * Parses PostHog credentials from either:
 * - JSON: {"apiKey":"phx_...","projectId":"12345","host":"https://us.posthog.com"}
 * - Compact string: "phx_...", "phx_...#12345", or "phx_...#12345@https://eu.posthog.com"
 */
export function parsePostHogCredential(raw: string): {
  readonly apiKey: string;
  readonly projectId?: string;
  readonly host: string;
} {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const projectId =
        typeof parsed.projectId === "string" && parsed.projectId.trim()
          ? parsed.projectId.trim()
          : typeof parsed.projectId === "number"
            ? String(parsed.projectId)
            : undefined;
      const host =
        typeof parsed.host === "string" && parsed.host.trim()
          ? parsed.host.trim().replace(/\/+$/, "")
          : "https://us.posthog.com";
      return {
        apiKey: typeof parsed.apiKey === "string" ? parsed.apiKey.trim() : "",
        ...(projectId ? { projectId } : {}),
        host,
      };
    } catch {
      return { apiKey: "", host: "https://us.posthog.com" };
    }
  }
  const atIdx = trimmed.indexOf("@http");
  const head = atIdx > 0 ? trimmed.slice(0, atIdx) : trimmed;
  const host =
    atIdx > 0
      ? trimmed
          .slice(atIdx + 1)
          .trim()
          .replace(/\/+$/, "")
      : "https://us.posthog.com";
  const hashIdx = head.indexOf("#");
  const apiKey = (hashIdx >= 0 ? head.slice(0, hashIdx) : head).trim();
  const projectId = hashIdx >= 0 ? head.slice(hashIdx + 1).trim() : "";
  return { apiKey, ...(projectId ? { projectId } : {}), host };
}

/**
 * Native Sentry REST API connector (`connector: "sentry"`).
 * Auto-resolves the primary organization when `org` is omitted.
 */
export function createSentryConnectorTools(
  options?: ConnectorOptions,
): readonly RpcToolDefinition[] {
  const fetchFn = options?.fetchImpl ?? fetch;
  const baseUrl = (options?.apiBaseUrl ?? "https://sentry.io/api/0").replace(/\/$/, "");
  const headers = (token: string) => ({
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  });

  async function resolveOrg(token: string, provided?: unknown): Promise<string> {
    if (typeof provided === "string" && provided.trim()) {
      return safeSegment(provided, "org");
    }
    const res = await fetchFn(`${baseUrl}/organizations/`, { headers: headers(token) });
    if (!res.ok) {
      throw new Error(`Sentry organizations lookup failed (HTTP ${res.status})`);
    }
    const orgs = (await res.json()) as { slug?: string }[];
    const slug = orgs[0]?.slug;
    if (!slug) {
      throw new Error("No Sentry organization accessible for this token");
    }
    return safeSegment(slug, "org");
  }

  return [
    {
      name: "sentry.listIssues",
      connector: "sentry",
      scope: "service",
      effect: "read",
      description:
        "List unresolved or queried Sentry error issues across an organization or project",
      inputSchema: "{ org?: string, project?: string, query?: string, limit?: number }",
      async handler({ injectedSecret, args }) {
        const org = await resolveOrg(injectedSecret, args.org);
        const query =
          typeof args.query === "string" && args.query.trim() ? args.query.trim() : "is:unresolved";
        const limit = clampInt(args.limit, 1, 50, 15);
        const project =
          typeof args.project === "string" && args.project.trim()
            ? `&project=${safeSegment(args.project, "project")}`
            : "";
        const res = await fetchFn(
          `${baseUrl}/organizations/${org}/issues/?query=${encodeURIComponent(query)}&limit=${limit}${project}`,
          { headers: headers(injectedSecret) },
        );
        if (!res.ok) {
          throw new Error(`Sentry listIssues failed (HTTP ${res.status})`);
        }
        const items = (await res.json()) as {
          id: string;
          shortId?: string;
          title: string;
          culprit?: string;
          level?: string;
          status?: string;
          count?: string;
          userCount?: number;
          lastSeen?: string;
          permalink?: string;
        }[];
        return {
          org: decodeURIComponent(org),
          issues: items.map((i) => ({
            id: i.id,
            shortId: i.shortId ?? i.id,
            title: i.title,
            culprit: i.culprit ?? "",
            level: i.level ?? "error",
            status: i.status ?? "unresolved",
            events: i.count ?? "0",
            users: i.userCount ?? 0,
            lastSeen: i.lastSeen ?? "",
            url: i.permalink ?? "",
          })),
        };
      },
    },
    {
      name: "sentry.getIssue",
      connector: "sentry",
      scope: "service",
      effect: "read",
      description: "Fetch a Sentry issue plus its latest event stack trace and context",
      inputSchema: "{ issueId: string }",
      async handler({ injectedSecret, args }) {
        const issueId = safeSegment(args.issueId, "issueId");
        const [issueRes, eventRes] = await Promise.all([
          fetchFn(`${baseUrl}/issues/${issueId}/`, { headers: headers(injectedSecret) }),
          fetchFn(`${baseUrl}/issues/${issueId}/events/latest/`, {
            headers: headers(injectedSecret),
          }),
        ]);
        if (!issueRes.ok) {
          throw new Error(`Sentry getIssue failed (HTTP ${issueRes.status})`);
        }
        const issue = (await issueRes.json()) as {
          id: string;
          shortId?: string;
          title: string;
          culprit?: string;
          status?: string;
          count?: string;
          userCount?: number;
          permalink?: string;
        };
        const latestEvent = eventRes.ok
          ? ((await eventRes.json()) as {
              eventID?: string;
              message?: string;
              tags?: { key?: string; value?: string }[];
              entries?: { type?: string; data?: unknown }[];
            })
          : null;
        const exceptionEntry = latestEvent?.entries?.find((e) => e.type === "exception");
        return {
          id: issue.id,
          shortId: issue.shortId ?? issue.id,
          title: issue.title,
          culprit: issue.culprit ?? "",
          status: issue.status ?? "unresolved",
          events: issue.count ?? "0",
          users: issue.userCount ?? 0,
          url: issue.permalink ?? "",
          latestEventId: latestEvent?.eventID ?? "",
          tags: (latestEvent?.tags ?? []).slice(0, 12),
          exception: exceptionEntry?.data ?? null,
        };
      },
    },
    {
      name: "sentry.updateIssue",
      connector: "sentry",
      scope: "service",
      effect: "write",
      description: "Update a Sentry issue status (resolved, ignored, unresolved) or assignee",
      inputSchema:
        '{ issueId: string, status?: "resolved"|"ignored"|"unresolved", assignedTo?: string }',
      async handler({ injectedSecret, args }) {
        const issueId = safeSegment(args.issueId, "issueId");
        const payload: Record<string, unknown> = {};
        if (
          args.status === "resolved" ||
          args.status === "ignored" ||
          args.status === "unresolved"
        ) {
          payload.status = args.status;
        }
        if (typeof args.assignedTo === "string" && args.assignedTo.trim()) {
          payload.assignedTo = args.assignedTo.trim();
        }
        if (Object.keys(payload).length === 0) {
          throw new Error("sentry.updateIssue requires status or assignedTo");
        }
        const res = await fetchFn(`${baseUrl}/issues/${issueId}/`, {
          method: "PUT",
          headers: headers(injectedSecret),
          body: JSON.stringify(payload),
        });
        if (!res.ok) {
          throw new Error(`Sentry updateIssue failed (HTTP ${res.status})`);
        }
        const updated = (await res.json()) as { id: string; status?: string; permalink?: string };
        return { id: updated.id, status: updated.status ?? "", url: updated.permalink ?? "" };
      },
    },
  ];
}

/**
 * Native Datadog REST API connector (`connector: "datadog"`).
 */
export function createDatadogConnectorTools(
  options?: ConnectorOptions,
): readonly RpcToolDefinition[] {
  const fetchFn = options?.fetchImpl ?? fetch;

  const ddContext = (secret: string) => {
    const parsed = parseDatadogCredential(secret);
    if (!parsed.apiKey) {
      throw new Error("Datadog API key is missing");
    }
    const base = (options?.apiBaseUrl ?? `https://api.${parsed.site}`).replace(/\/$/, "");
    const headers: Record<string, string> = {
      "DD-API-KEY": parsed.apiKey,
      ...(parsed.appKey ? { "DD-APPLICATION-KEY": parsed.appKey } : {}),
      "content-type": "application/json",
    };
    return { base, headers };
  };

  return [
    {
      name: "datadog.searchLogs",
      connector: "datadog",
      scope: "service",
      effect: "read",
      description: "Search Datadog logs over a recent time window",
      inputSchema: "{ query: string, fromMinutesAgo?: number, limit?: number }",
      async handler({ injectedSecret, args }) {
        const { base, headers } = ddContext(injectedSecret);
        const query = typeof args.query === "string" ? args.query.trim() : "*";
        const mins = clampInt(args.fromMinutesAgo, 1, 10_080, 60);
        const limit = clampInt(args.limit, 1, 50, 20);
        const res = await fetchFn(`${base}/api/v2/logs/events/search`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            filter: { query, from: `now-${mins}m`, to: "now" },
            sort: "-timestamp",
            page: { limit },
          }),
        });
        if (!res.ok) {
          throw new Error(`Datadog searchLogs failed (HTTP ${res.status})`);
        }
        const data = (await res.json()) as {
          data?: {
            id?: string;
            attributes?: {
              timestamp?: string;
              service?: string;
              status?: string;
              message?: string;
            };
          }[];
        };
        return {
          query,
          logs: (data.data ?? []).map((e) => ({
            id: e.id ?? "",
            timestamp: e.attributes?.timestamp ?? "",
            service: e.attributes?.service ?? "",
            status: e.attributes?.status ?? "",
            message: (e.attributes?.message ?? "").slice(0, 400),
          })),
        };
      },
    },
    {
      name: "datadog.queryMetrics",
      connector: "datadog",
      scope: "service",
      effect: "read",
      description: "Query Datadog timeseries metrics (e.g. avg:system.cpu.user{*})",
      inputSchema: "{ query: string, fromMinutesAgo?: number }",
      async handler({ injectedSecret, args }) {
        const { base, headers } = ddContext(injectedSecret);
        const query = typeof args.query === "string" ? args.query.trim() : "";
        if (!query) {
          throw new Error("datadog.queryMetrics requires a non-empty query");
        }
        const mins = clampInt(args.fromMinutesAgo, 1, 10_080, 60);
        const toSec = Math.floor(Date.now() / 1000);
        const fromSec = toSec - mins * 60;
        const res = await fetchFn(
          `${base}/api/v1/query?from=${fromSec}&to=${toSec}&query=${encodeURIComponent(query)}`,
          { headers },
        );
        if (!res.ok) {
          throw new Error(`Datadog queryMetrics failed (HTTP ${res.status})`);
        }
        const data = (await res.json()) as {
          series?: {
            metric?: string;
            scope?: string;
            pointlist?: [number, number | null][];
          }[];
        };
        return {
          query,
          series: (data.series ?? []).slice(0, 8).map((s) => {
            const pts = (s.pointlist ?? []).filter((p): p is [number, number] => p[1] !== null);
            const latest = pts.at(-1)?.[1] ?? null;
            return {
              metric: s.metric ?? "",
              scope: s.scope ?? "",
              points: pts.length,
              latest,
            };
          }),
        };
      },
    },
    {
      name: "datadog.listMonitors",
      connector: "datadog",
      scope: "service",
      effect: "read",
      description: "List Datadog alert monitors and their current Alert/Warn/OK state",
      inputSchema: "{ query?: string, groupStates?: string, limit?: number }",
      async handler({ injectedSecret, args }) {
        const { base, headers } = ddContext(injectedSecret);
        const limit = clampInt(args.limit, 1, 50, 20);
        const groupStates =
          typeof args.groupStates === "string" && args.groupStates.trim()
            ? `&group_states=${encodeURIComponent(args.groupStates.trim())}`
            : "";
        const res = await fetchFn(`${base}/api/v1/monitor?page_size=${limit}${groupStates}`, {
          headers,
        });
        if (!res.ok) {
          throw new Error(`Datadog listMonitors failed (HTTP ${res.status})`);
        }
        const items = (await res.json()) as {
          id: number;
          name?: string;
          type?: string;
          overall_state?: string;
          query?: string;
        }[];
        const filterText = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
        const filtered = filterText
          ? items.filter((m) => (m.name ?? "").toLowerCase().includes(filterText))
          : items;
        return {
          monitors: filtered.slice(0, limit).map((m) => ({
            id: m.id,
            name: m.name ?? "",
            type: m.type ?? "",
            state: m.overall_state ?? "Unknown",
            query: (m.query ?? "").slice(0, 200),
          })),
        };
      },
    },
  ];
}

/**
 * Native PostHog REST API connector (`connector: "posthog"`).
 * Auto-resolves the primary project ID when omitted so a single Personal API Key works immediately.
 */
export function createPostHogConnectorTools(
  options?: ConnectorOptions,
): readonly RpcToolDefinition[] {
  const fetchFn = options?.fetchImpl ?? fetch;

  async function resolveContext(secret: string, argProjectId?: unknown) {
    const parsed = parsePostHogCredential(secret);
    if (!parsed.apiKey) {
      throw new Error("PostHog Personal API Key is missing");
    }
    const base = (options?.apiBaseUrl ?? parsed.host).replace(/\/$/, "");
    const headers = {
      authorization: `Bearer ${parsed.apiKey}`,
      "content-type": "application/json",
    };
    const explicit =
      typeof argProjectId === "string" && argProjectId.trim()
        ? argProjectId.trim()
        : typeof argProjectId === "number"
          ? String(argProjectId)
          : parsed.projectId;
    if (explicit) {
      return { base, headers, projectId: safeSegment(explicit, "projectId") };
    }
    const res = await fetchFn(`${base}/api/projects/`, { headers });
    if (!res.ok) {
      throw new Error(`PostHog projects lookup failed (HTTP ${res.status})`);
    }
    const data = (await res.json()) as { results?: { id?: number | string }[] };
    const id = data.results?.[0]?.id;
    if (id === undefined) {
      throw new Error("No PostHog project accessible for this API key");
    }
    return { base, headers, projectId: safeSegment(String(id), "projectId") };
  }

  return [
    {
      name: "posthog.queryHogQL",
      connector: "posthog",
      scope: "service",
      effect: "read",
      description:
        "Run any read-only HogQL analytics query (funnels, retention, event counts, error rates) in PostHog",
      inputSchema: "{ query: string, projectId?: string, limit?: number }",
      async handler({ injectedSecret, args }) {
        const query = typeof args.query === "string" ? args.query.trim() : "";
        if (!query) {
          throw new Error("posthog.queryHogQL requires a non-empty HogQL query");
        }
        const limit = clampInt(args.limit, 1, 2000, 200);
        const { base, headers, projectId } = await resolveContext(injectedSecret, args.projectId);
        const res = await fetchFn(`${base}/api/projects/${projectId}/query/`, {
          method: "POST",
          headers,
          body: JSON.stringify({ query: { kind: "HogQLQuery", query } }),
        });
        if (!res.ok) {
          throw new Error(`PostHog queryHogQL failed (HTTP ${res.status})`);
        }
        const data = (await res.json()) as {
          columns?: string[];
          results?: unknown[][];
          hasMore?: boolean;
        };
        const allRows = data.results ?? [];
        const rows = allRows.slice(0, limit);
        const hasMore = Boolean(data.hasMore);
        return {
          projectId: decodeURIComponent(projectId),
          columns: data.columns ?? [],
          rows,
          totalRows: allRows.length,
          rowsReturned: rows.length,
          truncated: allRows.length > limit || hasMore,
          hasMore,
        };
      },
    },
    {
      name: "posthog.listInsights",
      connector: "posthog",
      scope: "service",
      effect: "read",
      description: "List saved PostHog insights and dashboards",
      inputSchema: "{ projectId?: string, search?: string, limit?: number }",
      async handler({ injectedSecret, args }) {
        const { base, headers, projectId } = await resolveContext(injectedSecret, args.projectId);
        const limit = clampInt(args.limit, 1, 50, 20);
        const search =
          typeof args.search === "string" && args.search.trim()
            ? `&search=${encodeURIComponent(args.search.trim())}`
            : "";
        const res = await fetchFn(
          `${base}/api/projects/${projectId}/insights/?limit=${limit}${search}`,
          { headers },
        );
        if (!res.ok) {
          throw new Error(`PostHog listInsights failed (HTTP ${res.status})`);
        }
        const data = (await res.json()) as {
          results?: {
            id: number;
            short_id?: string;
            name?: string;
            derived_name?: string;
            last_modified_at?: string;
          }[];
        };
        return {
          projectId: decodeURIComponent(projectId),
          insights: (data.results ?? []).map((i) => ({
            id: i.id,
            shortId: i.short_id ?? "",
            name: i.name || i.derived_name || `Insight #${i.id}`,
            updatedAt: i.last_modified_at ?? "",
          })),
        };
      },
    },
    {
      name: "posthog.listFeatureFlags",
      connector: "posthog",
      scope: "service",
      effect: "read",
      description: "List PostHog feature flags, rollout state, and active status",
      inputSchema: "{ projectId?: string, limit?: number }",
      async handler({ injectedSecret, args }) {
        const { base, headers, projectId } = await resolveContext(injectedSecret, args.projectId);
        const limit = clampInt(args.limit, 1, 50, 25);
        const res = await fetchFn(
          `${base}/api/projects/${projectId}/feature_flags/?limit=${limit}`,
          { headers },
        );
        if (!res.ok) {
          throw new Error(`PostHog listFeatureFlags failed (HTTP ${res.status})`);
        }
        const data = (await res.json()) as {
          results?: { id: number; key: string; name?: string; active?: boolean }[];
        };
        return {
          projectId: decodeURIComponent(projectId),
          flags: (data.results ?? []).map((f) => ({
            id: f.id,
            key: f.key,
            name: f.name ?? "",
            active: Boolean(f.active),
          })),
        };
      },
    },
  ];
}
