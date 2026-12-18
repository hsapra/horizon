import { isIP } from "node:net";

/**
 * Host-side, read-only web research helpers (`web.search` and `web.fetch`) proxied through
 * the Horizon Control Plane so crews can look up docs and references without exposing host
 * credentials or unrestricted network inside sandboxes.
 */

export interface WebSearchResult {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
}

const ENTITY_MAP: Readonly<Record<string, string>> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&apos;": "'",
  "&nbsp;": " ",
};

function isPrivateOrLocalHost(hostname: string): boolean {
  const host = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) {
    return true;
  }
  const ipVersion = isIP(host);
  if (ipVersion === 4) {
    const [a = 0, b = 0] = host.split(".").map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 192 && b === 168) ||
      (a === 172 && b >= 16 && b <= 31)
    );
  }
  if (ipVersion === 6) {
    return (
      host === "::1" ||
      host === "::" ||
      host.startsWith("fe80:") ||
      host.startsWith("fc") ||
      host.startsWith("fd")
    );
  }
  return false;
}

function decodeEntities(text: string): string {
  let out = text;
  for (const [entity, char] of Object.entries(ENTITY_MAP)) {
    out = out.split(entity).join(char);
  }
  return out;
}

function stripHtml(html: string): string {
  const skippedTags = new Set(["script", "style", "noscript", "svg"]);
  const blockTags = new Set([
    "p",
    "div",
    "li",
    "tr",
    "br",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "section",
    "article",
    "pre",
    "blockquote",
  ]);
  const out: string[] = [];
  let skipUntil: string | null = null;
  let i = 0;

  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      if (!skipUntil) {
        out.push(html.slice(i));
      }
      break;
    }
    if (!skipUntil && lt > i) {
      out.push(html.slice(i, lt));
    }
    const gt = html.indexOf(">", lt + 1);
    if (gt === -1) {
      break;
    }
    const rawTag = html.slice(lt + 1, gt).trim();
    const isClose = rawTag.startsWith("/");
    const tagName = (isClose ? rawTag.slice(1) : rawTag).split(/[\s/]/, 1)[0]?.toLowerCase() ?? "";
    if (skipUntil) {
      if (isClose && tagName === skipUntil) {
        skipUntil = null;
      }
    } else if (!isClose && skippedTags.has(tagName)) {
      skipUntil = tagName;
    } else if (blockTags.has(tagName)) {
      out.push("\n");
    }
    i = gt + 1;
  }

  return decodeEntities(out.join(""))
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

function unwrapSearchUrl(rawHref: string): string {
  const decoded = decodeEntities(rawHref).trim();
  const normalized = decoded.startsWith("//") ? `https:${decoded}` : decoded;
  try {
    const parsed = new URL(normalized, "https://html.duckduckgo.com");
    const target = parsed.searchParams.get("uddg");
    return target ? decodeURIComponent(target) : parsed.toString();
  } catch {
    return normalized;
  }
}

function extractElementsByClass(
  html: string,
  className: string,
  limit: number,
): { href: string; text: string }[] {
  const found: { href: string; text: string }[] = [];
  let cursor = 0;
  while (found.length < limit) {
    const idx = html.indexOf(className, cursor);
    if (idx === -1) {
      break;
    }
    const openStart = html.lastIndexOf("<", idx);
    const openEnd = html.indexOf(">", idx);
    if (openStart === -1 || openEnd === -1) {
      break;
    }
    const tagHeader = html.slice(openStart + 1, openEnd);
    const tagName = tagHeader.split(/\s/, 1)[0]?.toLowerCase() ?? "a";
    const closeToken = `</${tagName}>`;
    const closeIdx = html.indexOf(closeToken, openEnd + 1);
    if (closeIdx === -1) {
      cursor = openEnd + 1;
      continue;
    }
    const hrefKey = 'href="';
    const hrefStart = tagHeader.indexOf(hrefKey);
    const hrefEnd = hrefStart >= 0 ? tagHeader.indexOf('"', hrefStart + hrefKey.length) : -1;
    const href =
      hrefStart >= 0 && hrefEnd > hrefStart
        ? tagHeader.slice(hrefStart + hrefKey.length, hrefEnd)
        : "";
    const text = stripHtml(html.slice(openEnd + 1, closeIdx));
    found.push({ href, text });
    cursor = closeIdx + closeToken.length;
  }
  return found;
}

export async function runWebSearch(
  query: string,
  fetchImpl: typeof fetch,
  maxResults = 6,
): Promise<{
  readonly query: string;
  readonly results: readonly WebSearchResult[];
  readonly error?: string;
}> {
  const cleanQuery = query.trim();
  if (!cleanQuery) {
    return { query: "", results: [], error: "web.search requires a non-empty query" };
  }
  const limit = Math.max(1, Math.min(10, Math.round(maxResults)));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const res = await fetchImpl(
      `https://html.duckduckgo.com/html/?q=${encodeURIComponent(cleanQuery)}`,
      {
        headers: {
          "user-agent": "HorizonResearchBot/1.0 (+https://github.com/hsapra/horizon)",
          accept: "text/html",
        },
        signal: controller.signal,
      },
    );
    if (!res.ok) {
      return { query: cleanQuery, results: [], error: `search_http_${res.status}` };
    }
    const html = await res.text();
    const links = extractElementsByClass(html, "result__a", limit);
    const snippets = extractElementsByClass(html, "result__snippet", limit);
    const results: WebSearchResult[] = links
      .map((entry, idx) => ({
        title: entry.text.slice(0, 180),
        url: unwrapSearchUrl(entry.href),
        snippet: (snippets[idx]?.text ?? "").slice(0, 280),
      }))
      .filter((r) => Boolean(r.title && r.url));
    return { query: cleanQuery, results };
  } catch (err) {
    return {
      query: cleanQuery,
      results: [],
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function runWebFetch(
  rawUrl: string,
  fetchImpl: typeof fetch,
  maxChars = 6_000,
): Promise<{
  readonly url: string;
  readonly status?: number;
  readonly contentType?: string;
  readonly content?: string;
  readonly truncated?: boolean;
  readonly error?: string;
  readonly errorCode?: "policy_denied";
}> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { url: rawUrl, error: "Invalid URL — must be an absolute http(s) URL" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      url: rawUrl,
      error: "Only http and https URLs are permitted",
      errorCode: "policy_denied",
    };
  }
  if (isPrivateOrLocalHost(parsed.hostname)) {
    return {
      url: rawUrl,
      error: "Blocked private or local host address",
      errorCode: "policy_denied",
    };
  }
  const limit = Math.max(500, Math.min(12_000, Math.round(maxChars)));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const res = await fetchImpl(parsed.toString(), {
      headers: {
        "user-agent": "HorizonResearchBot/1.0 (+https://github.com/hsapra/horizon)",
        accept: "text/html,application/json,text/plain,text/markdown,*/*;q=0.5",
      },
      redirect: "follow",
      signal: controller.signal,
    });
    const contentType = res.headers.get("content-type") ?? "text/plain";
    const raw = await res.text();
    const cleaned = contentType.includes("html") ? stripHtml(raw) : raw.trim();
    return {
      url: res.url || parsed.toString(),
      status: res.status,
      contentType: contentType.split(";")[0]?.trim() ?? "text/plain",
      content: cleaned.slice(0, limit),
      truncated: cleaned.length > limit,
    };
  } catch (err) {
    return { url: parsed.toString(), error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}
