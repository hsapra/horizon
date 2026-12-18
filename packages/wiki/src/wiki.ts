import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

export type WikiVisibility = "org-shared" | `team:${string}` | `personal:${string}`;

export interface WikiCaller {
  readonly userId?: string;
  readonly teamIds: readonly string[];
  readonly isAdmin?: boolean;
  readonly isDelegatedPeer?: boolean;
}

export interface WikiPageInput {
  readonly title: string;
  readonly visibility: WikiVisibility;
  readonly ownerCrew: string;
  readonly body: string;
  readonly summary?: string;
  readonly tags?: readonly string[];
  readonly sources?: readonly string[];
  readonly status?: "active" | "needs_review" | "superseded";
  readonly reason?: string;
  readonly op?: "bootstrap" | "ingest" | "lint" | "write";
}

export interface WikiPage extends WikiPageInput {
  readonly path: string;
  readonly updatedAt: string;
  readonly links: readonly string[];
  readonly backlinks: readonly string[];
}

export interface WikiSearchHit {
  readonly path: string;
  readonly title: string;
  readonly visibility: WikiVisibility;
  readonly snippet: string;
  readonly summary?: string;
  readonly tags?: readonly string[];
  readonly sources?: readonly string[];
  readonly ownerCrew?: string;
  readonly updatedAt?: string;
  readonly backlinkCount?: number;
  readonly score?: number;
}

export interface WikiLintReport {
  readonly totalPages: number;
  readonly orphanPages: readonly string[];
  readonly thinPages: readonly string[];
  readonly brokenLinks: readonly { readonly from: string; readonly target: string }[];
  readonly contradictions: readonly { readonly path: string; readonly title: string }[];
}

export interface OrgWiki {
  ensureSchema(orgName?: string): string;
  readSchema(): string;
  hasRaw(relPath: string): boolean;
  archiveRaw(relPath: string, content: string): string;
  writePage(relPath: string, input: WikiPageInput): WikiPage;
  readPage(relPath: string, caller: WikiCaller): WikiPage | null;
  listPages(caller: WikiCaller): readonly WikiSearchHit[];
  search(query: string, caller: WikiCaller, limit?: number): readonly WikiSearchHit[];
  lint(caller: WikiCaller): WikiLintReport;
}

export function canReadVisibility(visibility: WikiVisibility, caller: WikiCaller): boolean {
  if (visibility === "org-shared") {
    return true;
  }
  if (visibility.startsWith("personal:")) {
    if (caller.isDelegatedPeer) {
      return false;
    }
    return caller.userId === visibility.slice("personal:".length);
  }
  if (visibility.startsWith("team:")) {
    if (caller.isAdmin) {
      return true;
    }
    const teamId = visibility.slice("team:".length);
    return caller.teamIds.includes(teamId);
  }
  return false;
}

export function defaultWikiSchema(orgName = "Organization"): string {
  return [
    `# ${orgName} — Company LLM Wiki Schema`,
    "",
    "This repository is a persistent, interlinked, LLM-maintained company knowledge base.",
    "Knowledge is compiled once into dense Markdown pages and kept current — never left as sparse stubs.",
    "",
    "## Namespaces",
    "- `company/` — Org overview, mission, team structure, glossary, strategic priorities",
    "- `repos/` — One dense page per repository (architecture, build/test commands, module boundaries, gotchas)",
    "- `systems/` — Services, APIs, schemas, infrastructure, incidents, runbooks",
    "- `customers/` — Accounts, ICP, voice-of-customer, billing & churn insights",
    "- `decisions/` — ADRs, human Inbox rulings, product & architectural trade-offs",
    "- `playbooks/` — Repeatable operating procedures, review checklists, Meta-Loop lessons",
    "",
    "## Anti-Sparsity & Filing Rules",
    "1. **Deepen > proliferate:** Always merge new findings into existing pages in the right namespace before creating a new page.",
    "2. **High signal density:** Include exact file paths, commands, metrics, dates, tables, and concrete failure modes — zero filler prose.",
    "3. **Required anatomy:** Every page should include `## Summary`, `## Key Facts` (tables/bullets with concrete values), `## Invariants & Gotchas`, `## Contradictions & Open Questions` (flag conflicts explicitly rather than silently overwriting), and `## Sources` (`raw/...` citations + `[[namespace/page]]` wikilinks).",
    "4. **Immutable raw sources:** Raw connector snapshots and bus events live in `raw/` and are never edited once archived.",
    "5. **Cross-link relentlessly:** Use `[[namespace/page]]` wikilinks so every entity, repo, system, and decision forms a navigable backlink graph.",
    "",
  ].join("\n");
}

/** Extracts normalized `[[target]]` or `[[target|label]]` wikilinks using plain scanning (zero regex). */
export function extractWikiLinks(body: string): string[] {
  const found = new Set<string>();
  let cursor = 0;
  while (cursor < body.length) {
    const open = body.indexOf("[[", cursor);
    if (open === -1) {
      break;
    }
    const close = body.indexOf("]]", open + 2);
    if (close === -1) {
      break;
    }
    const rawTarget =
      body
        .slice(open + 2, close)
        .split("|", 1)[0]
        ?.trim() ?? "";
    if (rawTarget && !rawTarget.includes("..") && !rawTarget.includes("\n")) {
      const clean = rawTarget.replace(/^\/+/, "");
      found.add(clean.endsWith(".md") ? clean : `${clean}.md`);
    }
    cursor = close + 2;
  }
  return [...found];
}

function tokenize(text: string): string[] {
  const out: string[] = [];
  let current = "";
  const lower = text.toLowerCase();
  for (let i = 0; i < lower.length; i += 1) {
    const ch = lower.charCodeAt(i);
    const isAlnum = (ch >= 97 && ch <= 122) || (ch >= 48 && ch <= 57);
    if (isAlnum) {
      current += lower[i];
    } else if (current.length > 0) {
      if (current.length >= 2) {
        out.push(current);
      }
      current = "";
    }
  }
  if (current.length >= 2) {
    out.push(current);
  }
  return out;
}

function trigramVector(text: string): Map<string, number> {
  const norm = ` ${text.toLowerCase().replace(/\s+/g, " ").trim().slice(0, 4_000)} `;
  const vec = new Map<string, number>();
  for (let i = 0; i <= norm.length - 3; i += 1) {
    const tri = norm.slice(i, i + 3);
    vec.set(tri, (vec.get(tri) ?? 0) + 1);
  }
  return vec;
}

function cosineSimilarity(a: Map<string, number>, b: Map<string, number>): number {
  if (a.size === 0 || b.size === 0) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (const [k, v] of a.entries()) {
    normA += v * v;
    const bv = b.get(k);
    if (bv !== undefined) {
      dot += v * bv;
    }
  }
  for (const v of b.values()) {
    normB += v * v;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

const RESERVED_ROOT_FILES = new Set(["index.md", "log.md", "SCHEMA.md"]);

/**
 * Git-friendly flat-file Markdown Organizational LLM Wiki with deterministic frontmatter RBAC,
 * `SCHEMA.md`, immutable `raw/` archive, `[[wikilink]]` backlink graph, local hybrid search
 * (BM25 + trigram vector similarity), auto-maintained `index.md`, and append-only `log.md`.
 */
export function createOrgWiki(
  rootDir: string,
  nowIso: () => string = () => new Date().toISOString(),
): OrgWiki {
  const absRoot = resolve(rootDir);
  mkdirSync(absRoot, { recursive: true });

  function safeResolve(relPath: string): { readonly abs: string; readonly normalized: string } {
    const stripped = relPath.trim().replace(/\\/g, "/").replace(/^\/+/, "");
    const clean = stripped.endsWith(".md") ? stripped : `${stripped}.md`;
    const abs = resolve(absRoot, clean);
    if (abs !== absRoot && !abs.startsWith(`${absRoot}${sep}`)) {
      throw new Error(`Wiki path escapes root directory: ${relPath}`);
    }
    const normalized = relative(absRoot, abs).split(sep).join("/");
    if (RESERVED_ROOT_FILES.has(normalized) || normalized.startsWith("raw/")) {
      throw new Error(`Reserved wiki system path: ${normalized}`);
    }
    return { abs, normalized };
  }

  function listContentFiles(dir: string): string[] {
    if (!existsSync(dir)) {
      return [];
    }
    const out: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) {
        continue;
      }
      const full = join(dir, entry.name);
      const rel = relative(absRoot, full).split(sep).join("/");
      if (entry.isDirectory()) {
        if (rel === "raw") {
          continue;
        }
        out.push(...listContentFiles(full));
      } else if (entry.isFile() && entry.name.endsWith(".md") && !RESERVED_ROOT_FILES.has(rel)) {
        out.push(rel);
      }
    }
    return out.sort();
  }

  function loadAllParsed(): ParsedRawPage[] {
    const pages: ParsedRawPage[] = [];
    for (const rel of listContentFiles(absRoot)) {
      const parsed = parseMarkdownPage(rel, readFileSync(join(absRoot, rel), "utf8"));
      if (parsed) {
        pages.push(parsed);
      }
    }
    return pages;
  }

  function buildBacklinkMap(pages: readonly ParsedRawPage[]): Map<string, string[]> {
    const map = new Map<string, string[]>();
    for (const p of pages) {
      for (const target of p.links) {
        const list = map.get(target) ?? [];
        if (!list.includes(p.path)) {
          list.push(p.path);
        }
        map.set(target, list);
      }
    }
    return map;
  }

  function rebuildIndex(): void {
    const pages = loadAllParsed();
    const backlinks = buildBacklinkMap(pages);
    const byNamespace = new Map<string, ParsedRawPage[]>();
    for (const p of pages) {
      const ns = p.path.includes("/") ? (p.path.split("/", 1)[0] ?? "general") : "general";
      const list = byNamespace.get(ns) ?? [];
      list.push(p);
      byNamespace.set(ns, list);
    }
    const lines = ["# Organization Wiki Index", ""];
    for (const [ns, group] of [...byNamespace.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      lines.push(`## ${ns}/`, "");
      for (const p of group) {
        const blCount = backlinks.get(p.path)?.length ?? 0;
        const srcCount = p.sources?.length ?? 0;
        const sum = p.summary ? ` — ${p.summary}` : "";
        lines.push(
          `- [[${p.path}]] **${p.title}**${sum} (\`${p.visibility}\`, ${p.ownerCrew}, ${srcCount} sources, ${blCount} backlinks)`,
        );
      }
      lines.push("");
    }
    atomicWrite(join(absRoot, "index.md"), `${lines.join("\n").trimEnd()}\n`);
  }

  function ensureSchema(orgName?: string): string {
    const schemaPath = join(absRoot, "SCHEMA.md");
    if (!existsSync(schemaPath)) {
      atomicWrite(schemaPath, defaultWikiSchema(orgName));
    }
    return readFileSync(schemaPath, "utf8");
  }

  function resolveRawPath(relPath: string): { readonly abs: string; readonly normalized: string } {
    const clean = relPath
      .trim()
      .replace(/\\/g, "/")
      .replace(/^\/+/, "")
      .replace(/^raw\//, "");
    if (!clean || clean.includes("..")) {
      throw new Error(`Invalid raw archive path: ${relPath}`);
    }
    const normalized = `raw/${clean}`;
    const abs = resolve(absRoot, normalized);
    if (!abs.startsWith(`${resolve(absRoot, "raw")}${sep}`)) {
      throw new Error(`Raw path escapes raw/: ${relPath}`);
    }
    return { abs, normalized };
  }

  return {
    ensureSchema,

    readSchema(): string {
      return ensureSchema();
    },

    hasRaw(relPath): boolean {
      try {
        return existsSync(resolveRawPath(relPath).abs);
      } catch {
        return false;
      }
    },

    archiveRaw(relPath, content): string {
      const { abs, normalized } = resolveRawPath(relPath);
      mkdirSync(dirname(abs), { recursive: true });
      atomicWrite(abs, content);
      return normalized;
    },

    writePage(relPath, input): WikiPage {
      ensureSchema();
      const { abs, normalized } = safeResolve(relPath);
      // Editing must never reclassify an existing document, including via a path alias.
      if (existsSync(abs)) {
        const previous = parseMarkdownPage(normalized, readFileSync(abs, "utf8"));
        if (previous?.visibility !== input.visibility) throw new Error("Page scope mismatch");
      }
      const fields = [
        input.title,
        input.visibility,
        input.ownerCrew,
        ...(input.tags ?? []),
        ...(input.sources ?? []),
      ];
      if (fields.some((field) => /[\r\n]/.test(field))) throw new Error("Invalid page metadata");
      const updatedAt = nowIso();
      const links = extractWikiLinks(input.body);
      const summary =
        input.summary?.trim() ||
        input.body
          .split("\n")
          .map((l) => l.trim())
          .find((l) => l.length > 0 && !l.startsWith("#") && !l.startsWith("|"))
          ?.slice(0, 180) ||
        input.title;
      const rawPage: ParsedRawPage = {
        ...input,
        summary,
        path: normalized,
        updatedAt,
        links,
      };
      mkdirSync(dirname(abs), { recursive: true });
      atomicWrite(abs, serializeMarkdownPage(rawPage));
      const op = input.op ?? "write";
      appendFileSync(
        join(absRoot, "log.md"),
        `## [${updatedAt}] ${op} | ${normalized} (${input.visibility}) by ${input.ownerCrew}${input.reason ? ` — ${input.reason}` : ""}\n`,
        "utf8",
      );
      rebuildIndex();
      const all = loadAllParsed();
      const backlinks = buildBacklinkMap(all).get(normalized) ?? [];
      return { ...rawPage, backlinks };
    },

    readPage(relPath, caller): WikiPage | null {
      const { abs, normalized } = safeResolve(relPath);
      if (!existsSync(abs)) {
        return null;
      }
      const page = parseMarkdownPage(normalized, readFileSync(abs, "utf8"));
      if (!page || !canReadVisibility(page.visibility, caller)) {
        return null;
      }
      const readable = loadAllParsed().filter((p) => canReadVisibility(p.visibility, caller));
      const backlinks = buildBacklinkMap(readable).get(normalized) ?? [];
      return { ...page, backlinks };
    },

    listPages(caller): readonly WikiSearchHit[] {
      const readable = loadAllParsed().filter((p) => canReadVisibility(p.visibility, caller));
      const backlinks = buildBacklinkMap(readable);
      return readable.map((page) => ({
        path: page.path,
        title: page.title,
        visibility: page.visibility,
        snippet: page.summary || page.body.slice(0, 160).replace(/\s+/g, " ").trim(),
        ...(page.summary ? { summary: page.summary } : {}),
        ...(page.tags ? { tags: page.tags } : {}),
        ...(page.sources ? { sources: page.sources } : {}),
        ownerCrew: page.ownerCrew,
        updatedAt: page.updatedAt,
        backlinkCount: backlinks.get(page.path)?.length ?? 0,
      }));
    },

    search(query, caller, limit = 12): readonly WikiSearchHit[] {
      const q = query.trim();
      if (!q) {
        return [];
      }
      const qLower = q.toLowerCase();
      const qTokens = [...new Set(tokenize(q))];
      const qVec = trigramVector(q);
      const readable = loadAllParsed().filter((p) => canReadVisibility(p.visibility, caller));
      if (readable.length === 0) {
        return [];
      }
      const backlinks = buildBacklinkMap(readable);

      // Compute IDF across readable pages for BM25-style lexical weighting
      const docFreq = new Map<string, number>();
      const pageTokens = readable.map((p) => {
        const toks = tokenize(`${p.path} ${p.title} ${(p.tags ?? []).join(" ")} ${p.body}`);
        const unique = new Set(toks);
        for (const t of unique) {
          docFreq.set(t, (docFreq.get(t) ?? 0) + 1);
        }
        return toks;
      });
      const avgLen =
        pageTokens.reduce((sum, t) => sum + t.length, 0) / Math.max(1, pageTokens.length);

      const scored: { readonly page: ParsedRawPage; readonly score: number }[] = [];
      for (let i = 0; i < readable.length; i += 1) {
        const page = readable[i];
        const toks = pageTokens[i];
        if (!page || !toks) {
          continue;
        }
        const hay =
          `${page.path}\n${page.title}\n${(page.tags ?? []).join(" ")}\n${page.body}`.toLowerCase();
        const exactMatch = hay.includes(qLower);

        // BM25 lexical score
        const tf = new Map<string, number>();
        for (const t of toks) {
          tf.set(t, (tf.get(t) ?? 0) + 1);
        }
        let bm25 = 0;
        const k1 = 1.2;
        const b = 0.75;
        for (const qt of qTokens) {
          const f = tf.get(qt) ?? 0;
          if (f === 0) {
            continue;
          }
          const df = docFreq.get(qt) ?? 1;
          const idf = Math.log(1 + (readable.length - df + 0.5) / (df + 0.5));
          bm25 +=
            idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * toks.length) / Math.max(1, avgLen))));
        }

        // Title / path / tag boost
        const metaHay = `${page.path} ${page.title} ${(page.tags ?? []).join(" ")}`.toLowerCase();
        const metaHits = qTokens.filter((qt) => metaHay.includes(qt)).length;
        const metaBoost = qTokens.length > 0 ? (metaHits / qTokens.length) * 0.6 : 0;

        // Character 3-gram cosine similarity (semantic/morphological match without external DB)
        const triSim = cosineSimilarity(
          qVec,
          trigramVector(
            `${page.title} ${(page.tags ?? []).join(" ")} ${page.body.slice(0, 2_000)}`,
          ),
        );

        const totalScore =
          (exactMatch ? 1.0 : 0) + Math.min(2.5, bm25) * 0.45 + metaBoost + triSim * 0.9;
        // Require either a direct token/exact match or meaningful trigram overlap
        if (exactMatch || bm25 > 0 || triSim >= 0.14) {
          scored.push({ page, score: Number(totalScore.toFixed(3)) });
        }
      }

      scored.sort((a, b) => b.score - a.score);
      return scored.slice(0, Math.max(1, limit)).map(({ page, score }) => ({
        path: page.path,
        title: page.title,
        visibility: page.visibility,
        snippet: page.summary || page.body.slice(0, 160).replace(/\s+/g, " ").trim(),
        ...(page.summary ? { summary: page.summary } : {}),
        ...(page.tags ? { tags: page.tags } : {}),
        ...(page.sources ? { sources: page.sources } : {}),
        ownerCrew: page.ownerCrew,
        updatedAt: page.updatedAt,
        backlinkCount: backlinks.get(page.path)?.length ?? 0,
        score,
      }));
    },

    lint(caller): WikiLintReport {
      const readable = loadAllParsed().filter((p) => canReadVisibility(p.visibility, caller));
      const knownPaths = new Set(readable.map((p) => p.path));
      const backlinks = buildBacklinkMap(readable);

      const orphanPages: string[] = [];
      const thinPages: string[] = [];
      const brokenLinks: { readonly from: string; readonly target: string }[] = [];
      const contradictions: { readonly path: string; readonly title: string }[] = [];

      for (const page of readable) {
        if ((backlinks.get(page.path)?.length ?? 0) === 0 && readable.length > 1) {
          orphanPages.push(page.path);
        }
        if (page.body.trim().length < 180) {
          thinPages.push(page.path);
        }
        for (const target of page.links) {
          if (!knownPaths.has(target)) {
            brokenLinks.push({ from: page.path, target });
          }
        }
        const lower = page.body.toLowerCase();
        if (
          page.status === "needs_review" ||
          lower.includes("contradiction:") ||
          lower.includes("conflicts with") ||
          lower.includes("[contradiction]")
        ) {
          contradictions.push({ path: page.path, title: page.title });
        }
      }

      return {
        totalPages: readable.length,
        orphanPages,
        thinPages,
        brokenLinks,
        contradictions,
      };
    },
  };
}

interface ParsedRawPage extends WikiPageInput {
  readonly path: string;
  readonly updatedAt: string;
  readonly links: readonly string[];
}

function atomicWrite(target: string, content: string): void {
  const tmp = `${target}.tmp`;
  writeFileSync(tmp, content, "utf8");
  renameSync(tmp, target);
}

function serializeMarkdownPage(page: ParsedRawPage): string {
  const lines = [
    "---",
    `title: ${page.title}`,
    `visibility: ${page.visibility}`,
    `ownerCrew: ${page.ownerCrew}`,
    `updatedAt: ${page.updatedAt}`,
  ];
  if (page.summary) {
    lines.push(`summary: ${page.summary.replace(/\s+/g, " ").trim()}`);
  }
  if (page.status) {
    lines.push(`status: ${page.status}`);
  }
  if (page.tags && page.tags.length > 0) {
    lines.push(`tags: ${page.tags.join(", ")}`);
  }
  if (page.sources && page.sources.length > 0) {
    lines.push(`sources: ${page.sources.join(", ")}`);
  }
  lines.push("---", "", page.body.trimEnd(), "");
  return lines.join("\n");
}

function parseListField(raw: string | undefined): string[] | undefined {
  if (!raw) {
    return undefined;
  }
  const items = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
}

function parseMarkdownPage(relPath: string, raw: string): ParsedRawPage | null {
  if (!raw.startsWith("---\n")) {
    return null;
  }
  const end = raw.indexOf("\n---\n", 4);
  if (end === -1) {
    return null;
  }
  const meta: Record<string, string> = {};
  for (const line of raw.slice(4, end).split("\n")) {
    const colon = line.indexOf(":");
    if (colon > 0) {
      meta[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
    }
  }
  const title = meta.title;
  const visibility = meta.visibility as WikiVisibility | undefined;
  const ownerCrew = meta.ownerCrew;
  const updatedAt = meta.updatedAt;
  if (!title || !visibility || !ownerCrew || !updatedAt) {
    return null;
  }
  const body = raw.slice(end + 5).trim();
  const tags = parseListField(meta.tags);
  const sources = parseListField(meta.sources);
  const status =
    meta.status === "active" || meta.status === "needs_review" || meta.status === "superseded"
      ? meta.status
      : undefined;
  return {
    path: relPath,
    title,
    visibility,
    ownerCrew,
    updatedAt,
    ...(meta.summary ? { summary: meta.summary } : {}),
    ...(tags ? { tags } : {}),
    ...(sources ? { sources } : {}),
    ...(status ? { status } : {}),
    body,
    links: extractWikiLinks(body),
  };
}
