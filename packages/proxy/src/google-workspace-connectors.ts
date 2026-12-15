import type { ConnectorOptions } from "./connectors.js";
import { listOAuthAccountsFromSecret, resolveOAuthAccessToken } from "./gmail-connector.js";
import type { RpcToolDefinition } from "./types.js";

const GCAL_API_BASE = "https://www.googleapis.com/calendar/v3";
const GDRIVE_API_BASE = "https://www.googleapis.com/drive/v3";
const GDRIVE_UPLOAD_BASE = "https://www.googleapis.com/upload/drive/v3";

function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function requireNonEmpty(raw: unknown, field: string): string {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error(`Google Workspace tool requires non-empty "${field}"`);
  }
  return raw.trim();
}

/**
 * Native Google Calendar REST API v3 tools plugged into `@horizon/proxy`.
 * Shares the host-vault OAuth 2.0 refresh token bundle with zero raw credentials in sandboxes.
 */
export function createGoogleCalendarConnectorTools(
  options?: ConnectorOptions,
): readonly RpcToolDefinition[] {
  const fetchFn = options?.fetchImpl ?? fetch;
  const baseUrl = (options?.apiBaseUrl ?? GCAL_API_BASE).replace(/\/$/, "");

  const calFetch = async (
    rawSecret: string,
    path: string,
    init?: RequestInit,
    account?: string,
  ): Promise<Response> => {
    const accessToken = await resolveOAuthAccessToken(rawSecret, fetchFn, undefined, account);
    return fetchFn(`${baseUrl}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
        ...init?.headers,
      },
    });
  };
  const optAccount = (args: Record<string, unknown>): string | undefined =>
    typeof args.account === "string" && args.account.trim() ? args.account.trim() : undefined;

  return [
    {
      name: "gcal.listAccounts",
      connector: "gcal",
      scope: "service",
      effect: "read",
      description: "List connected Google Calendar accounts available to target via `account`",
      inputSchema: "{}",
      async handler({ injectedSecret }) {
        return { accounts: listOAuthAccountsFromSecret(injectedSecret) };
      },
    },
    {
      name: "gcal.listCalendars",
      connector: "gcal",
      scope: "service",
      effect: "read",
      description: "List Google Calendars accessible to a connected account",
      inputSchema: "{ account?: string }",
      async handler({ injectedSecret, args }) {
        const res = await calFetch(
          injectedSecret,
          "/users/me/calendarList",
          undefined,
          optAccount(args),
        );
        if (!res.ok) {
          throw new Error(`Google Calendar listCalendars failed (HTTP ${res.status})`);
        }
        const data = (await res.json()) as {
          items?: readonly {
            readonly id: string;
            readonly summary?: string;
            readonly primary?: boolean;
            readonly timeZone?: string;
            readonly accessRole?: string;
          }[];
        };
        return {
          calendars: (data.items ?? []).map((c) => ({
            id: c.id,
            summary: c.summary ?? c.id,
            primary: Boolean(c.primary),
            timeZone: c.timeZone ?? "",
            accessRole: c.accessRole ?? "",
          })),
        };
      },
    },
    {
      name: "gcal.listEvents",
      connector: "gcal",
      scope: "service",
      effect: "read",
      description: "List upcoming or filtered events on a Google Calendar",
      inputSchema:
        "{ calendarId?: string, timeMin?: string, timeMax?: string, query?: string, maxResults?: number, account?: string }",
      async handler({ injectedSecret, args }) {
        const account = optAccount(args);
        const calendarId =
          typeof args.calendarId === "string" && args.calendarId.trim()
            ? args.calendarId.trim()
            : "primary";
        const maxResults = clampInt(args.maxResults, 1, 50, 20);
        const timeMin =
          typeof args.timeMin === "string" && args.timeMin.trim()
            ? args.timeMin.trim()
            : new Date().toISOString();
        const qs = new URLSearchParams({
          singleEvents: "true",
          orderBy: "startTime",
          maxResults: String(maxResults),
          timeMin,
          ...(typeof args.timeMax === "string" && args.timeMax.trim()
            ? { timeMax: args.timeMax.trim() }
            : {}),
          ...(typeof args.query === "string" && args.query.trim() ? { q: args.query.trim() } : {}),
        });
        const res = await calFetch(
          injectedSecret,
          `/calendars/${encodeURIComponent(calendarId)}/events?${qs.toString()}`,
          undefined,
          account,
        );
        if (!res.ok) {
          throw new Error(`Google Calendar listEvents failed (HTTP ${res.status})`);
        }
        const data = (await res.json()) as {
          items?: readonly {
            readonly id: string;
            readonly summary?: string;
            readonly description?: string;
            readonly location?: string;
            readonly start?: { readonly dateTime?: string; readonly date?: string };
            readonly end?: { readonly dateTime?: string; readonly date?: string };
            readonly attendees?: readonly {
              readonly email?: string;
              readonly responseStatus?: string;
            }[];
            readonly htmlLink?: string;
          }[];
        };
        return {
          calendarId,
          events: (data.items ?? []).map((e) => ({
            id: e.id,
            summary: e.summary ?? "(No title)",
            start: e.start?.dateTime ?? e.start?.date ?? "",
            end: e.end?.dateTime ?? e.end?.date ?? "",
            location: e.location ?? "",
            description: (e.description ?? "").slice(0, 600),
            attendees: (e.attendees ?? []).map((a) => ({
              email: a.email ?? "",
              status: a.responseStatus ?? "",
            })),
            url: e.htmlLink ?? "",
          })),
        };
      },
    },
    {
      name: "gcal.createEvent",
      connector: "gcal",
      scope: "service",
      effect: "write",
      description: "Schedule a Google Calendar event (optionally inviting attendees)",
      inputSchema:
        "{ summary: string, startIso: string, endIso: string, calendarId?: string, description?: string, location?: string, attendees?: string[], timeZone?: string, account?: string }",
      async handler({ injectedSecret, args }) {
        const account = optAccount(args);
        const summary = requireNonEmpty(args.summary, "summary");
        const startIso = requireNonEmpty(args.startIso, "startIso");
        const endIso = requireNonEmpty(args.endIso, "endIso");
        const calendarId =
          typeof args.calendarId === "string" && args.calendarId.trim()
            ? args.calendarId.trim()
            : "primary";
        const timeZone =
          typeof args.timeZone === "string" && args.timeZone.trim()
            ? args.timeZone.trim()
            : undefined;
        const attendees = Array.isArray(args.attendees)
          ? args.attendees
              .filter((e): e is string => typeof e === "string" && e.includes("@"))
              .map((email) => ({ email: email.trim() }))
          : [];
        const res = await calFetch(
          injectedSecret,
          `/calendars/${encodeURIComponent(calendarId)}/events`,
          {
            method: "POST",
            body: JSON.stringify({
              summary,
              ...(typeof args.description === "string" ? { description: args.description } : {}),
              ...(typeof args.location === "string" ? { location: args.location } : {}),
              start: { dateTime: startIso, ...(timeZone ? { timeZone } : {}) },
              end: { dateTime: endIso, ...(timeZone ? { timeZone } : {}) },
              ...(attendees.length > 0 ? { attendees } : {}),
            }),
          },
          account,
        );
        if (!res.ok) {
          throw new Error(`Google Calendar createEvent failed (HTTP ${res.status})`);
        }
        const created = (await res.json()) as { id?: string; htmlLink?: string };
        return {
          ok: true,
          eventId: created.id ?? "",
          calendarId,
          summary,
          startIso,
          endIso,
          url: created.htmlLink ?? "",
        };
      },
    },
    {
      name: "gcal.updateEvent",
      connector: "gcal",
      scope: "service",
      effect: "write",
      description: "Update an existing Google Calendar event's title, time, or description",
      inputSchema:
        "{ eventId: string, calendarId?: string, summary?: string, startIso?: string, endIso?: string, description?: string, location?: string, account?: string }",
      async handler({ injectedSecret, args }) {
        const account = optAccount(args);
        const eventId = requireNonEmpty(args.eventId, "eventId");
        const calendarId =
          typeof args.calendarId === "string" && args.calendarId.trim()
            ? args.calendarId.trim()
            : "primary";
        const patch: Record<string, unknown> = {};
        if (typeof args.summary === "string" && args.summary.trim()) {
          patch.summary = args.summary.trim();
        }
        if (typeof args.description === "string") {
          patch.description = args.description;
        }
        if (typeof args.location === "string") {
          patch.location = args.location;
        }
        if (typeof args.startIso === "string" && args.startIso.trim()) {
          patch.start = { dateTime: args.startIso.trim() };
        }
        if (typeof args.endIso === "string" && args.endIso.trim()) {
          patch.end = { dateTime: args.endIso.trim() };
        }
        const res = await calFetch(
          injectedSecret,
          `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`,
          { method: "PATCH", body: JSON.stringify(patch) },
          account,
        );
        if (!res.ok) {
          throw new Error(`Google Calendar updateEvent failed (HTTP ${res.status})`);
        }
        const updated = (await res.json()) as { id?: string; htmlLink?: string; summary?: string };
        return {
          ok: true,
          eventId: updated.id ?? eventId,
          summary: updated.summary ?? "",
          url: updated.htmlLink ?? "",
        };
      },
    },
    {
      name: "gcal.deleteEvent",
      connector: "gcal",
      scope: "service",
      effect: "write",
      description: "Cancel / delete a Google Calendar event by ID",
      inputSchema: "{ eventId: string, calendarId?: string, account?: string }",
      async handler({ injectedSecret, args }) {
        const account = optAccount(args);
        const eventId = requireNonEmpty(args.eventId, "eventId");
        const calendarId =
          typeof args.calendarId === "string" && args.calendarId.trim()
            ? args.calendarId.trim()
            : "primary";
        const res = await calFetch(
          injectedSecret,
          `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`,
          { method: "DELETE" },
          account,
        );
        if (!res.ok && res.status !== 204) {
          throw new Error(`Google Calendar deleteEvent failed (HTTP ${res.status})`);
        }
        return { ok: true, deleted: true, eventId, calendarId };
      },
    },
  ];
}

/**
 * Native Google Drive & Docs REST API v3 tools plugged into `@horizon/proxy`.
 */
export function createGoogleDriveConnectorTools(
  options?: ConnectorOptions,
): readonly RpcToolDefinition[] {
  const fetchFn = options?.fetchImpl ?? fetch;
  const baseUrl = (options?.apiBaseUrl ?? GDRIVE_API_BASE).replace(/\/$/, "");
  const uploadBase = GDRIVE_UPLOAD_BASE;

  const driveFetch = async (
    rawSecret: string,
    fullUrl: string,
    init?: RequestInit,
    account?: string,
  ): Promise<Response> => {
    const accessToken = await resolveOAuthAccessToken(rawSecret, fetchFn, undefined, account);
    return fetchFn(fullUrl, {
      ...init,
      headers: {
        authorization: `Bearer ${accessToken}`,
        ...init?.headers,
      },
    });
  };
  const optAccount = (args: Record<string, unknown>): string | undefined =>
    typeof args.account === "string" && args.account.trim() ? args.account.trim() : undefined;

  return [
    {
      name: "gdrive.listAccounts",
      connector: "gdrive",
      scope: "service",
      effect: "read",
      description: "List connected Google Drive accounts available to target via `account`",
      inputSchema: "{}",
      async handler({ injectedSecret }) {
        return { accounts: listOAuthAccountsFromSecret(injectedSecret) };
      },
    },
    {
      name: "gdrive.search",
      connector: "gdrive",
      scope: "service",
      effect: "read",
      description: "Search files, Google Docs, and Sheets in Google Drive",
      inputSchema: "{ query?: string, pageSize?: number, account?: string }",
      async handler({ injectedSecret, args }) {
        const account = optAccount(args);
        const pageSize = clampInt(args.pageSize, 1, 30, 15);
        const rawQuery = typeof args.query === "string" ? args.query.trim() : "";
        const qParts = ["trashed = false"];
        if (rawQuery) {
          const escaped = rawQuery.replaceAll("\\", "\\\\").replaceAll("'", "\\'");
          qParts.push(`(name contains '${escaped}' or fullText contains '${escaped}')`);
        }
        const qs = new URLSearchParams({
          pageSize: String(pageSize),
          q: qParts.join(" and "),
          fields: "files(id,name,mimeType,modifiedTime,webViewLink)",
          orderBy: "modifiedTime desc",
        });
        const res = await driveFetch(
          injectedSecret,
          `${baseUrl}/files?${qs.toString()}`,
          undefined,
          account,
        );
        if (!res.ok) {
          throw new Error(`Google Drive search failed (HTTP ${res.status})`);
        }
        const data = (await res.json()) as {
          files?: readonly {
            readonly id: string;
            readonly name?: string;
            readonly mimeType?: string;
            readonly modifiedTime?: string;
            readonly webViewLink?: string;
          }[];
        };
        return {
          query: rawQuery || "recent",
          files: (data.files ?? []).map((f) => ({
            id: f.id,
            name: f.name ?? "",
            mimeType: f.mimeType ?? "",
            modifiedTime: f.modifiedTime ?? "",
            url: f.webViewLink ?? "",
          })),
        };
      },
    },
    {
      name: "gdrive.readFile",
      connector: "gdrive",
      scope: "service",
      effect: "read",
      description: "Read a Google Doc, Sheet (CSV), or text file from Google Drive",
      inputSchema: "{ fileId: string, account?: string }",
      async handler({ injectedSecret, args }) {
        const account = optAccount(args);
        const fileId = requireNonEmpty(args.fileId, "fileId");
        const metaRes = await driveFetch(
          injectedSecret,
          `${baseUrl}/files/${encodeURIComponent(fileId)}?fields=id,name,mimeType,webViewLink`,
          undefined,
          account,
        );
        if (!metaRes.ok) {
          throw new Error(`Google Drive readFile metadata failed (HTTP ${metaRes.status})`);
        }
        const meta = (await metaRes.json()) as {
          id: string;
          name?: string;
          mimeType?: string;
          webViewLink?: string;
        };
        let contentRes: Response;
        if (meta.mimeType === "application/vnd.google-apps.document") {
          contentRes = await driveFetch(
            injectedSecret,
            `${baseUrl}/files/${encodeURIComponent(fileId)}/export?mimeType=text/plain`,
            undefined,
            account,
          );
        } else if (meta.mimeType === "application/vnd.google-apps.spreadsheet") {
          contentRes = await driveFetch(
            injectedSecret,
            `${baseUrl}/files/${encodeURIComponent(fileId)}/export?mimeType=text/csv`,
            undefined,
            account,
          );
        } else {
          contentRes = await driveFetch(
            injectedSecret,
            `${baseUrl}/files/${encodeURIComponent(fileId)}?alt=media`,
            undefined,
            account,
          );
        }
        if (!contentRes.ok) {
          throw new Error(`Google Drive readFile content failed (HTTP ${contentRes.status})`);
        }
        const content = (await contentRes.text()).slice(0, 12_000);
        return {
          id: meta.id,
          name: meta.name ?? "",
          mimeType: meta.mimeType ?? "",
          url: meta.webViewLink ?? "",
          content,
        };
      },
    },
    {
      name: "gdrive.createDoc",
      connector: "gdrive",
      scope: "service",
      effect: "write",
      description: "Create a new Google Doc in Google Drive with plain text or Markdown content",
      inputSchema: "{ name: string, content: string, folderId?: string, account?: string }",
      async handler({ injectedSecret, args }) {
        const account = optAccount(args);
        const name = requireNonEmpty(args.name, "name");
        const content = requireNonEmpty(args.content, "content");
        const folderId =
          typeof args.folderId === "string" && args.folderId.trim()
            ? args.folderId.trim()
            : undefined;
        const boundary = "horizon_drive_boundary";
        const metadata = JSON.stringify({
          name,
          mimeType: "application/vnd.google-apps.document",
          ...(folderId ? { parents: [folderId] } : {}),
        });
        const body = [
          `--${boundary}`,
          "Content-Type: application/json; charset=UTF-8",
          "",
          metadata,
          `--${boundary}`,
          "Content-Type: text/plain; charset=UTF-8",
          "",
          content,
          `--${boundary}--`,
        ].join("\r\n");
        const res = await driveFetch(
          injectedSecret,
          `${uploadBase}/files?uploadType=multipart&fields=id,name,webViewLink`,
          {
            method: "POST",
            headers: { "content-type": `multipart/related; boundary=${boundary}` },
            body,
          },
          account,
        );
        if (!res.ok) {
          throw new Error(`Google Drive createDoc failed (HTTP ${res.status})`);
        }
        const created = (await res.json()) as { id?: string; name?: string; webViewLink?: string };
        return {
          ok: true,
          fileId: created.id ?? "",
          name: created.name ?? name,
          url: created.webViewLink ?? "",
        };
      },
    },
  ];
}
