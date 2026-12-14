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
  readonly isDelegatedPeer?: boolean;
}

export interface WikiPageInput {
  readonly title: string;
  readonly visibility: WikiVisibility;
  readonly ownerCrew: string;
  readonly body: string;
  readonly reason?: string;
}

export interface WikiPage extends WikiPageInput {
  readonly path: string;
  readonly updatedAt: string;
}

export interface WikiSearchHit {
  readonly path: string;
  readonly title: string;
  readonly visibility: WikiVisibility;
  readonly snippet: string;
}

export interface OrgWiki {
  writePage(relPath: string, input: WikiPageInput): WikiPage;
  readPage(relPath: string, caller: WikiCaller): WikiPage | null;
  listPages(caller: WikiCaller): readonly WikiSearchHit[];
  search(query: string, caller: WikiCaller): readonly WikiSearchHit[];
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
    const teamId = visibility.slice("team:".length);
    return caller.teamIds.includes(teamId);
  }
  return false;
}

/**
 * Git-friendly Markdown Organizational LLM Wiki with deterministic frontmatter RBAC,
 * auto-maintained index.md, and append-only log.md (ADR 0006).
 */
export function createOrgWiki(
  rootDir: string,
  nowIso: () => string = () => new Date().toISOString(),
): OrgWiki {
  const absRoot = resolve(rootDir);
  mkdirSync(absRoot, { recursive: true });

  function safeResolve(relPath: string): { readonly abs: string; readonly normalized: string } {
    const clean = relPath.endsWith(".md") ? relPath : `${relPath}.md`;
    const abs = resolve(absRoot, clean);
    if (abs !== absRoot && !abs.startsWith(`${absRoot}${sep}`)) {
      throw new Error(`Wiki path escapes root directory: ${relPath}`);
    }
    const normalized = relative(absRoot, abs).split(sep).join("/");
    if (normalized === "index.md" || normalized === "log.md") {
      throw new Error(`Reserved wiki system file: ${normalized}`);
    }
    return { abs, normalized };
  }

  function listContentFiles(dir: string): string[] {
    const out: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        out.push(...listContentFiles(full));
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        const rel = relative(absRoot, full).split(sep).join("/");
        if (rel !== "index.md" && rel !== "log.md") {
          out.push(rel);
        }
      }
    }
    return out.sort();
  }

  function rebuildIndex(): void {
    const files = listContentFiles(absRoot);
    const lines = ["# Organization Wiki Index", ""];
    for (const rel of files) {
      const page = parseMarkdownPage(rel, readFileSync(join(absRoot, rel), "utf8"));
      if (page) {
        lines.push(`- [[${rel}]] — ${page.title} (\`${page.visibility}\`, ${page.ownerCrew})`);
      }
    }
    atomicWrite(join(absRoot, "index.md"), `${lines.join("\n")}\n`);
  }

  return {
    writePage(relPath, input): WikiPage {
      const { abs, normalized } = safeResolve(relPath);
      const updatedAt = nowIso();
      const page: WikiPage = { ...input, path: normalized, updatedAt };
      mkdirSync(dirname(abs), { recursive: true });
      atomicWrite(abs, serializeMarkdownPage(page));
      appendFileSync(
        join(absRoot, "log.md"),
        `- ${updatedAt} · \`${normalized}\` (${input.visibility}) by ${input.ownerCrew}${input.reason ? ` — ${input.reason}` : ""}\n`,
        "utf8",
      );
      rebuildIndex();
      return page;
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
      return page;
    },

    listPages(caller): readonly WikiSearchHit[] {
      const hits: WikiSearchHit[] = [];
      for (const rel of listContentFiles(absRoot)) {
        const page = parseMarkdownPage(rel, readFileSync(join(absRoot, rel), "utf8"));
        if (!page || !canReadVisibility(page.visibility, caller)) {
          continue;
        }
        const snippet = page.body.slice(0, 140).replace(/\s+/g, " ").trim();
        hits.push({ path: rel, title: page.title, visibility: page.visibility, snippet });
      }
      return hits;
    },

    search(query, caller): readonly WikiSearchHit[] {
      const q = query.trim().toLowerCase();
      if (!q) {
        return [];
      }
      const hits: WikiSearchHit[] = [];
      for (const rel of listContentFiles(absRoot)) {
        const page = parseMarkdownPage(rel, readFileSync(join(absRoot, rel), "utf8"));
        if (!page || !canReadVisibility(page.visibility, caller)) {
          continue;
        }
        const hay = `${page.title}\n${page.body}`.toLowerCase();
        const idx = hay.indexOf(q);
        if (idx === -1) {
          continue;
        }
        const snippet = page.body.slice(0, 140).replace(/\s+/g, " ").trim();
        hits.push({ path: rel, title: page.title, visibility: page.visibility, snippet });
      }
      return hits;
    },
  };
}

function atomicWrite(target: string, content: string): void {
  const tmp = `${target}.tmp`;
  writeFileSync(tmp, content, "utf8");
  renameSync(tmp, target);
}

function serializeMarkdownPage(page: WikiPage): string {
  return [
    "---",
    `title: ${page.title}`,
    `visibility: ${page.visibility}`,
    `ownerCrew: ${page.ownerCrew}`,
    `updatedAt: ${page.updatedAt}`,
    "---",
    "",
    page.body.trimEnd(),
    "",
  ].join("\n");
}

function parseMarkdownPage(relPath: string, raw: string): WikiPage | null {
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
  return {
    path: relPath,
    title,
    visibility,
    ownerCrew,
    updatedAt,
    body: raw.slice(end + 5).trim(),
  };
}
