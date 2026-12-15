import type { ConnectorOptions } from "./connectors.js";
import type { RpcToolDefinition } from "./types.js";

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : fallback;
}

function safeId(value: unknown, label: string): string {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw || raw.includes("/") || raw.includes("..") || raw.includes("?")) {
    throw new Error(`Invalid ${label}`);
  }
  return encodeURIComponent(raw);
}

/** Native Notion REST API connector (`connector: "notion"`). */
export function createNotionConnectorTools(
  options?: ConnectorOptions,
): readonly RpcToolDefinition[] {
  const fetchFn = options?.fetchImpl ?? fetch;
  const baseUrl = (options?.apiBaseUrl ?? "https://api.notion.com/v1").replace(/\/$/, "");
  const headers = (token: string) => ({
    authorization: `Bearer ${token}`,
    "notion-version": "2022-06-28",
    "content-type": "application/json",
  });

  return [
    {
      name: "notion.search",
      connector: "notion",
      scope: "service",
      effect: "read",
      description: "Search Notion pages and databases accessible to the integration",
      inputSchema: "{ query?: string, limit?: number }",
      async handler({ injectedSecret, args }) {
        const query = typeof args.query === "string" ? args.query.trim() : "";
        const limit = clampInt(args.limit, 1, 30, 10);
        const res = await fetchFn(`${baseUrl}/search`, {
          method: "POST",
          headers: headers(injectedSecret),
          body: JSON.stringify({ ...(query ? { query } : {}), page_size: limit }),
        });
        if (!res.ok) {
          throw new Error(`Notion search failed (HTTP ${res.status})`);
        }
        const data = (await res.json()) as {
          results?: { id: string; object?: string; url?: string; last_edited_time?: string }[];
        };
        return {
          results: (data.results ?? []).map((r) => ({
            id: r.id,
            object: r.object ?? "page",
            url: r.url ?? "",
            updatedAt: r.last_edited_time ?? "",
          })),
        };
      },
    },
    {
      name: "notion.readPage",
      connector: "notion",
      scope: "service",
      effect: "read",
      description: "Read the text blocks inside a Notion page by pageId",
      inputSchema: "{ pageId: string, limit?: number }",
      async handler({ injectedSecret, args }) {
        const pageId = safeId(args.pageId, "pageId");
        const limit = clampInt(args.limit, 1, 100, 50);
        const res = await fetchFn(`${baseUrl}/blocks/${pageId}/children?page_size=${limit}`, {
          headers: headers(injectedSecret),
        });
        if (!res.ok) {
          throw new Error(`Notion readPage failed (HTTP ${res.status})`);
        }
        const data = (await res.json()) as {
          results?: { id: string; type?: string; [k: string]: unknown }[];
        };
        const blocks = (data.results ?? []).map((b) => {
          const typed = b.type
            ? (b[b.type] as { rich_text?: { plain_text?: string }[] } | undefined)
            : undefined;
          const text = (typed?.rich_text ?? []).map((t) => t.plain_text ?? "").join("");
          return { type: b.type ?? "block", text };
        });
        return { pageId: decodeURIComponent(pageId), blocks };
      },
    },
    {
      name: "notion.createPage",
      connector: "notion",
      scope: "service",
      effect: "write",
      description: "Create a new Notion page under a parent page or database",
      inputSchema:
        "{ parentPageId?: string, parentDatabaseId?: string, title: string, body?: string }",
      async handler({ injectedSecret, args }) {
        const title = typeof args.title === "string" ? args.title.trim() : "";
        const parentPageId = typeof args.parentPageId === "string" ? args.parentPageId.trim() : "";
        const parentDatabaseId =
          typeof args.parentDatabaseId === "string" ? args.parentDatabaseId.trim() : "";
        if (!title || (!parentPageId && !parentDatabaseId)) {
          throw new Error("notion.createPage requires title and parentPageId or parentDatabaseId");
        }
        const body = typeof args.body === "string" ? args.body.trim() : "";
        const parent = parentDatabaseId
          ? { database_id: parentDatabaseId }
          : { page_id: parentPageId };
        const children = body
          ? body
              .split("\n")
              .filter(Boolean)
              .slice(0, 40)
              .map((line) => ({
                object: "block",
                type: "paragraph",
                paragraph: {
                  rich_text: [{ type: "text", text: { content: line.slice(0, 1_800) } }],
                },
              }))
          : [];
        const res = await fetchFn(`${baseUrl}/pages`, {
          method: "POST",
          headers: headers(injectedSecret),
          body: JSON.stringify({
            parent,
            properties: { title: { title: [{ text: { content: title } }] } },
            ...(children.length > 0 ? { children } : {}),
          }),
        });
        if (!res.ok) {
          throw new Error(`Notion createPage failed (HTTP ${res.status})`);
        }
        const created = (await res.json()) as { id: string; url?: string };
        return { id: created.id, url: created.url ?? "" };
      },
    },
  ];
}

/** Native Airtable REST API connector (`connector: "airtable"`). */
export function createAirtableConnectorTools(
  options?: ConnectorOptions,
): readonly RpcToolDefinition[] {
  const fetchFn = options?.fetchImpl ?? fetch;
  const baseUrl = (options?.apiBaseUrl ?? "https://api.airtable.com/v0").replace(/\/$/, "");
  const headers = (token: string) => ({
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  });

  return [
    {
      name: "airtable.listBases",
      connector: "airtable",
      scope: "service",
      effect: "read",
      description: "List Airtable bases accessible to the personal access token",
      inputSchema: "{}",
      async handler({ injectedSecret }) {
        const res = await fetchFn(`${baseUrl}/meta/bases`, { headers: headers(injectedSecret) });
        if (!res.ok) {
          throw new Error(`Airtable listBases failed (HTTP ${res.status})`);
        }
        const data = (await res.json()) as { bases?: { id: string; name: string }[] };
        return { bases: data.bases ?? [] };
      },
    },
    {
      name: "airtable.listRecords",
      connector: "airtable",
      scope: "service",
      effect: "read",
      description: "List records from an Airtable base and table",
      inputSchema: "{ baseId: string, table: string, maxRecords?: number }",
      async handler({ injectedSecret, args }) {
        const baseId = safeId(args.baseId, "baseId");
        const table = safeId(args.table, "table");
        const maxRecords = clampInt(args.maxRecords, 1, 100, 25);
        const res = await fetchFn(`${baseUrl}/${baseId}/${table}?maxRecords=${maxRecords}`, {
          headers: headers(injectedSecret),
        });
        if (!res.ok) {
          throw new Error(`Airtable listRecords failed (HTTP ${res.status})`);
        }
        const data = (await res.json()) as {
          records?: { id: string; fields: Record<string, unknown> }[];
        };
        return { records: data.records ?? [] };
      },
    },
    {
      name: "airtable.createRecord",
      connector: "airtable",
      scope: "service",
      effect: "write",
      description: "Create a record inside an Airtable table",
      inputSchema: "{ baseId: string, table: string, fields: object }",
      async handler({ injectedSecret, args }) {
        const baseId = safeId(args.baseId, "baseId");
        const table = safeId(args.table, "table");
        const fields =
          args.fields && typeof args.fields === "object" && !Array.isArray(args.fields)
            ? (args.fields as Record<string, unknown>)
            : null;
        if (!fields) {
          throw new Error("airtable.createRecord requires a fields object");
        }
        const res = await fetchFn(`${baseUrl}/${baseId}/${table}`, {
          method: "POST",
          headers: headers(injectedSecret),
          body: JSON.stringify({ fields }),
        });
        if (!res.ok) {
          throw new Error(`Airtable createRecord failed (HTTP ${res.status})`);
        }
        const created = (await res.json()) as { id: string; fields: Record<string, unknown> };
        return { id: created.id, fields: created.fields };
      },
    },
  ];
}

/** Native HubSpot CRM REST API connector (`connector: "hubspot"`). */
export function createHubSpotConnectorTools(
  options?: ConnectorOptions,
): readonly RpcToolDefinition[] {
  const fetchFn = options?.fetchImpl ?? fetch;
  const baseUrl = (options?.apiBaseUrl ?? "https://api.hubapi.com").replace(/\/$/, "");
  const headers = (token: string) => ({
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  });

  return [
    {
      name: "hubspot.searchContacts",
      connector: "hubspot",
      scope: "service",
      effect: "read",
      description: "Search HubSpot CRM contacts by query string",
      inputSchema: "{ query: string, limit?: number }",
      async handler({ injectedSecret, args }) {
        const query = typeof args.query === "string" ? args.query.trim() : "";
        const limit = clampInt(args.limit, 1, 30, 10);
        const res = await fetchFn(`${baseUrl}/crm/v3/objects/contacts/search`, {
          method: "POST",
          headers: headers(injectedSecret),
          body: JSON.stringify({
            ...(query ? { query } : {}),
            limit,
            properties: ["email", "firstname", "lastname", "company", "lifecyclestage"],
          }),
        });
        if (!res.ok) {
          throw new Error(`HubSpot searchContacts failed (HTTP ${res.status})`);
        }
        const data = (await res.json()) as {
          results?: { id: string; properties?: Record<string, string | null> }[];
        };
        return { contacts: data.results ?? [] };
      },
    },
    {
      name: "hubspot.listDeals",
      connector: "hubspot",
      scope: "service",
      effect: "read",
      description: "List HubSpot CRM deals with amount, stage, and close date",
      inputSchema: "{ limit?: number }",
      async handler({ injectedSecret, args }) {
        const limit = clampInt(args.limit, 1, 50, 20);
        const res = await fetchFn(
          `${baseUrl}/crm/v3/objects/deals?limit=${limit}&properties=dealname,amount,dealstage,closedate`,
          { headers: headers(injectedSecret) },
        );
        if (!res.ok) {
          throw new Error(`HubSpot listDeals failed (HTTP ${res.status})`);
        }
        const data = (await res.json()) as {
          results?: { id: string; properties?: Record<string, string | null> }[];
        };
        return { deals: data.results ?? [] };
      },
    },
    {
      name: "hubspot.createNote",
      connector: "hubspot",
      scope: "service",
      effect: "write",
      description: "Log a CRM note in HubSpot",
      inputSchema: "{ body: string }",
      async handler({ injectedSecret, args }) {
        const body = typeof args.body === "string" ? args.body.trim() : "";
        if (!body) {
          throw new Error("hubspot.createNote requires non-empty body");
        }
        const res = await fetchFn(`${baseUrl}/crm/v3/objects/notes`, {
          method: "POST",
          headers: headers(injectedSecret),
          body: JSON.stringify({
            properties: { hs_note_body: body, hs_timestamp: new Date().toISOString() },
          }),
        });
        if (!res.ok) {
          throw new Error(`HubSpot createNote failed (HTTP ${res.status})`);
        }
        const created = (await res.json()) as { id: string };
        return { id: created.id };
      },
    },
  ];
}

/** Native Stripe REST API connector (`connector: "stripe"`). */
export function createStripeConnectorTools(
  options?: ConnectorOptions,
): readonly RpcToolDefinition[] {
  const fetchFn = options?.fetchImpl ?? fetch;
  const baseUrl = (options?.apiBaseUrl ?? "https://api.stripe.com/v1").replace(/\/$/, "");
  const headers = (token: string) => ({ authorization: `Bearer ${token}` });

  return [
    {
      name: "stripe.listCustomers",
      connector: "stripe",
      scope: "service",
      effect: "read",
      description: "List Stripe customers (optionally filtered by email)",
      inputSchema: "{ email?: string, limit?: number }",
      async handler({ injectedSecret, args }) {
        const limit = clampInt(args.limit, 1, 50, 20);
        const email =
          typeof args.email === "string" && args.email.trim()
            ? `&email=${encodeURIComponent(args.email.trim())}`
            : "";
        const res = await fetchFn(`${baseUrl}/customers?limit=${limit}${email}`, {
          headers: headers(injectedSecret),
        });
        if (!res.ok) {
          throw new Error(`Stripe listCustomers failed (HTTP ${res.status})`);
        }
        const data = (await res.json()) as {
          data?: {
            id: string;
            email?: string | null;
            name?: string | null;
            delinquent?: boolean;
          }[];
        };
        return {
          customers: (data.data ?? []).map((c) => ({
            id: c.id,
            email: c.email ?? "",
            name: c.name ?? "",
            delinquent: Boolean(c.delinquent),
          })),
        };
      },
    },
    {
      name: "stripe.listInvoices",
      connector: "stripe",
      scope: "service",
      effect: "read",
      description: "List Stripe invoices (filterable by status: open, paid, uncollectible, draft)",
      inputSchema: "{ status?: string, limit?: number }",
      async handler({ injectedSecret, args }) {
        const limit = clampInt(args.limit, 1, 50, 20);
        const status =
          typeof args.status === "string" && args.status.trim()
            ? `&status=${encodeURIComponent(args.status.trim())}`
            : "";
        const res = await fetchFn(`${baseUrl}/invoices?limit=${limit}${status}`, {
          headers: headers(injectedSecret),
        });
        if (!res.ok) {
          throw new Error(`Stripe listInvoices failed (HTTP ${res.status})`);
        }
        const data = (await res.json()) as {
          data?: {
            id: string;
            customer_email?: string | null;
            status?: string;
            amount_due?: number;
            amount_paid?: number;
            currency?: string;
          }[];
        };
        return {
          invoices: (data.data ?? []).map((inv) => ({
            id: inv.id,
            email: inv.customer_email ?? "",
            status: inv.status ?? "",
            amountDue: inv.amount_due ?? 0,
            amountPaid: inv.amount_paid ?? 0,
            currency: inv.currency ?? "usd",
          })),
        };
      },
    },
    {
      name: "stripe.listSubscriptions",
      connector: "stripe",
      scope: "service",
      effect: "read",
      description: "List Stripe subscriptions (filterable by status: active, past_due, canceled)",
      inputSchema: "{ status?: string, limit?: number }",
      async handler({ injectedSecret, args }) {
        const limit = clampInt(args.limit, 1, 50, 20);
        const status =
          typeof args.status === "string" && args.status.trim()
            ? `&status=${encodeURIComponent(args.status.trim())}`
            : "";
        const res = await fetchFn(`${baseUrl}/subscriptions?limit=${limit}${status}`, {
          headers: headers(injectedSecret),
        });
        if (!res.ok) {
          throw new Error(`Stripe listSubscriptions failed (HTTP ${res.status})`);
        }
        const data = (await res.json()) as {
          data?: {
            id: string;
            customer?: string;
            status?: string;
            cancel_at_period_end?: boolean;
          }[];
        };
        return {
          subscriptions: (data.data ?? []).map((s) => ({
            id: s.id,
            customer: s.customer ?? "",
            status: s.status ?? "",
            cancelAtPeriodEnd: Boolean(s.cancel_at_period_end),
          })),
        };
      },
    },
  ];
}

/** Native Resend transactional/outbound email connector (`connector: "resend"`). */
export function createResendConnectorTools(
  options?: ConnectorOptions,
): readonly RpcToolDefinition[] {
  const fetchFn = options?.fetchImpl ?? fetch;
  const baseUrl = (options?.apiBaseUrl ?? "https://api.resend.com").replace(/\/$/, "");
  const headers = (token: string) => ({
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  });

  return [
    {
      name: "resend.listEmails",
      connector: "resend",
      scope: "service",
      effect: "read",
      description: "List recently sent emails via Resend",
      inputSchema: "{}",
      async handler({ injectedSecret }) {
        const res = await fetchFn(`${baseUrl}/emails`, { headers: headers(injectedSecret) });
        if (!res.ok) {
          throw new Error(`Resend listEmails failed (HTTP ${res.status})`);
        }
        const data = (await res.json()) as {
          data?: { id: string; to?: string[]; subject?: string; last_event?: string }[];
        };
        return { emails: (data.data ?? []).slice(0, 20) };
      },
    },
    {
      name: "resend.sendEmail",
      connector: "resend",
      scope: "service",
      effect: "write",
      description: "Send an email via Resend (subject to crew guardrails)",
      inputSchema: "{ from: string, to: string, subject: string, text: string }",
      async handler({ injectedSecret, args }) {
        const from = typeof args.from === "string" ? args.from.trim() : "";
        const to = typeof args.to === "string" ? args.to.trim() : "";
        const subject = typeof args.subject === "string" ? args.subject.trim() : "";
        const text = typeof args.text === "string" ? args.text.trim() : "";
        if (!from || !to || !subject || !text) {
          throw new Error("resend.sendEmail requires from, to, subject, and text");
        }
        const res = await fetchFn(`${baseUrl}/emails`, {
          method: "POST",
          headers: headers(injectedSecret),
          body: JSON.stringify({ from, to: [to], subject, text }),
        });
        if (!res.ok) {
          throw new Error(`Resend sendEmail failed (HTTP ${res.status})`);
        }
        const sent = (await res.json()) as { id: string };
        return { id: sent.id, to, subject };
      },
    },
  ];
}
