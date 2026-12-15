import { BookOpen, FileText, Folder, Plus, RefreshCw, Search, Sparkles } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  ControlPlane,
  WikiLintSummary,
  WikiPageDetail,
  WikiPageSummary,
} from "../api/controlPlane";
import { Button } from "../components/Button";

interface KnowledgeViewProps {
  readonly api: ControlPlane;
  readonly offline: boolean;
  readonly onNotify: (msg: string) => void;
}

function namespaceOf(path: string): string {
  const idx = path.indexOf("/");
  return idx > 0 ? path.slice(0, idx) : "general";
}

function shortName(path: string): string {
  return path.split("/").at(-1)?.replace(/\.md$/, "") ?? path;
}

function renderWikiLine(line: string, key: number, onOpenLink: (target: string) => void) {
  const parts: (
    | { readonly kind: "text"; readonly offset: number; readonly text: string }
    | {
        readonly kind: "link";
        readonly offset: number;
        readonly target: string;
        readonly label: string;
      }
  )[] = [];
  let cursor = 0;
  while (cursor < line.length) {
    const open = line.indexOf("[[", cursor);
    if (open === -1) {
      parts.push({ kind: "text", offset: cursor, text: line.slice(cursor) });
      break;
    }
    const close = line.indexOf("]]", open + 2);
    if (close === -1) {
      parts.push({ kind: "text", offset: cursor, text: line.slice(cursor) });
      break;
    }
    if (open > cursor) {
      parts.push({ kind: "text", offset: cursor, text: line.slice(cursor, open) });
    }
    const inner = line.slice(open + 2, close);
    const [rawTarget = "", rawLabel] = inner.split("|");
    const target = rawTarget.trim().endsWith(".md") ? rawTarget.trim() : `${rawTarget.trim()}.md`;
    parts.push({ kind: "link", offset: open, target, label: (rawLabel ?? rawTarget).trim() });
    cursor = close + 2;
  }
  const nodes = parts.map((p) =>
    p.kind === "text" ? (
      <span key={`${key}-t-${p.offset}`}>{p.text}</span>
    ) : (
      <button
        key={`${key}-l-${p.offset}-${p.target}`}
        type="button"
        onClick={() => onOpenLink(p.target)}
        className="font-mono-code inline rounded-[4px] bg-[var(--accent-soft)] px-1 py-0.5 text-[12px] text-[var(--accent-ink)] hover:underline"
      >
        {p.label}
      </button>
    ),
  );

  if (line.startsWith("### ")) {
    return (
      <h3 key={key} className="mt-5 text-[14px] font-semibold text-[var(--ink)]">
        {line.slice(4)}
      </h3>
    );
  }
  if (line.startsWith("## ")) {
    return (
      <h2
        key={key}
        className="mt-6 border-b border-[var(--border)] pb-1 text-[15px] font-semibold text-[var(--ink)]"
      >
        {line.slice(3)}
      </h2>
    );
  }
  if (line.startsWith("# ")) {
    return (
      <h1 key={key} className="mt-4 text-[17px] font-semibold text-[var(--ink)]">
        {line.slice(2)}
      </h1>
    );
  }
  if (line.startsWith("- ") || line.startsWith("* ")) {
    return (
      <li
        key={key}
        className="ml-4 list-disc text-[13.5px] leading-[1.6] text-[var(--ink-secondary)]"
      >
        {nodes}
      </li>
    );
  }
  if (!line.trim()) {
    return <div key={key} className="h-2" />;
  }
  return (
    <p key={key} className="text-[13.5px] leading-[1.65] text-[var(--ink-secondary)]">
      {nodes}
    </p>
  );
}

export function KnowledgeView({ api, offline, onNotify }: KnowledgeViewProps) {
  const [pages, setPages] = useState<readonly WikiPageSummary[]>([]);
  const [lint, setLint] = useState<WikiLintSummary | null>(null);
  const [log, setLog] = useState<readonly string[]>([]);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [detail, setDetail] = useState<WikiPageDetail | null>(null);
  const [query, setQuery] = useState("");
  const [searchHits, setSearchHits] = useState<readonly WikiPageSummary[] | null>(null);
  const [editing, setEditing] = useState(false);
  const [editTitle, setEditTitle] = useState("");
  const [editBody, setEditBody] = useState("");
  const [ingesting, setIngesting] = useState(false);
  const [ingestTitle, setIngestTitle] = useState("");
  const [ingestContent, setIngestContent] = useState("");
  const [busy, setBusy] = useState<string | null>(null);

  const loadList = useCallback(async () => {
    if (offline) {
      return;
    }
    const res = await api.listWikiPages();
    if (res.ok) {
      setPages(res.data.pages);
      setLint(res.data.lint);
      setLog(res.data.log);
      setSelectedPath((prev) => prev ?? res.data.pages[0]?.path ?? null);
    }
  }, [api, offline]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useEffect(() => {
    if (offline || !selectedPath) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    void api.getWikiPage(selectedPath).then((res) => {
      if (cancelled) {
        return;
      }
      if (res.ok) {
        setDetail(res.data.page);
        setEditTitle(res.data.page.title);
        setEditBody(res.data.page.body);
        setEditing(false);
      } else {
        setDetail(null);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [api, offline, selectedPath]);

  useEffect(() => {
    if (offline || !query.trim()) {
      setSearchHits(null);
      return;
    }
    const timer = window.setTimeout(() => {
      void api.searchWiki(query).then((res) => {
        if (res.ok) {
          setSearchHits(res.data.hits);
        }
      });
    }, 180);
    return () => window.clearTimeout(timer);
  }, [api, offline, query]);

  const visiblePages = searchHits ?? pages;
  const grouped = useMemo(() => {
    const map = new Map<string, WikiPageSummary[]>();
    for (const p of visiblePages) {
      const ns = namespaceOf(p.path);
      const list = map.get(ns) ?? [];
      list.push(p);
      map.set(ns, list);
    }
    return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [visiblePages]);

  async function handleBootstrap() {
    setBusy("bootstrap");
    const res = await api.bootstrapWiki();
    setBusy(null);
    if (res.ok) {
      onNotify(res.data.detail);
      await loadList();
      if (res.data.writtenPages[0]) {
        setSelectedPath(res.data.writtenPages[0]);
      }
    } else {
      onNotify("Could not bootstrap wiki from connectors.");
    }
  }

  async function handleLint() {
    setBusy("lint");
    const res = await api.lintWiki();
    setBusy(null);
    if (res.ok) {
      setLint(res.data.report);
      onNotify(
        res.data.updatedPages.length > 0
          ? `Lint updated ${res.data.updatedPages.length} page(s).`
          : `Lint clean across ${res.data.report.totalPages} page(s).`,
      );
      await loadList();
    }
  }

  async function handleSaveEdit() {
    if (!detail) {
      return;
    }
    setBusy("save");
    const res = await api.saveWikiPage({
      path: detail.path,
      title: editTitle,
      body: editBody,
    });
    setBusy(null);
    if (res.ok) {
      setDetail(res.data.page);
      setEditing(false);
      onNotify(`Saved ${detail.path}.`);
      await loadList();
    }
  }

  async function handleIngestSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!ingestTitle.trim() || !ingestContent.trim()) {
      return;
    }
    setBusy("ingest");
    const res = await api.ingestWiki({ title: ingestTitle, content: ingestContent });
    setBusy(null);
    if (res.ok) {
      setIngesting(false);
      setIngestTitle("");
      setIngestContent("");
      onNotify(res.data.reason);
      await loadList();
      if (res.data.updatedPages[0]) {
        setSelectedPath(res.data.updatedPages[0]);
      }
    }
  }

  return (
    <div className="mx-auto w-full max-w-[1160px] px-8 pt-7 pb-16">
      <header className="flex flex-wrap items-start justify-between gap-4 border-b border-[var(--border)] pb-5">
        <div>
          <h1 className="text-[19px] font-semibold tracking-[-0.01em]">Company Knowledge</h1>
          <p className="mt-1 text-[13px] text-[var(--muted)]">
            Shared LLM wiki maintained across connectors, crews, and the event bus. Every crew reads
            relevant pages automatically at run start.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="secondary" onClick={() => setIngesting((v) => !v)} disabled={offline}>
            <Plus className="h-3.5 w-3.5" /> Ingest note
          </Button>
          <Button
            variant="secondary"
            onClick={() => void handleLint()}
            disabled={offline || busy !== null}
          >
            <RefreshCw className="h-3.5 w-3.5" />
            {busy === "lint" ? "Linting…" : "Run lint"}
          </Button>
          <Button
            variant="primary"
            onClick={() => void handleBootstrap()}
            disabled={offline || busy !== null}
          >
            <Sparkles className="h-3.5 w-3.5" />
            {busy === "bootstrap" ? "Bootstrapping…" : "Bootstrap from connectors"}
          </Button>
        </div>
      </header>

      {lint ? (
        <div className="tabular-nums flex flex-wrap items-center gap-x-5 gap-y-1 border-b border-[var(--border)] py-2.5 text-[12px] text-[var(--muted)]">
          <span>{lint.totalPages} pages</span>
          <span>{lint.orphanPages.length} orphans</span>
          <span>{lint.thinPages.length} thin pages</span>
          <span>{lint.brokenLinks.length} broken links</span>
          {lint.contradictions.length > 0 ? (
            <span className="text-[var(--danger)]">
              {lint.contradictions.length} contradiction(s) flagged
            </span>
          ) : (
            <span>0 contradictions</span>
          )}
        </div>
      ) : null}

      {ingesting ? (
        <form
          onSubmit={(e) => void handleIngestSubmit(e)}
          className="mt-5 space-y-3 rounded-[10px] border border-[var(--border)] p-4"
        >
          <div className="text-[13px] font-medium">
            Ingest source into wiki (archived in <code className="font-mono-code">raw/</code> and
            merged into the right namespace)
          </div>
          <input
            value={ingestTitle}
            onChange={(e) => setIngestTitle(e.target.value)}
            placeholder="Title (e.g. Q4 pricing rules or Checkout service architecture)"
            className="h-8 w-full rounded-[7px] border border-[var(--border-strong)] bg-transparent px-2.5 text-[13px] outline-none focus:border-[var(--accent)]"
          />
          <textarea
            rows={5}
            value={ingestContent}
            onChange={(e) => setIngestContent(e.target.value)}
            placeholder="Paste raw notes, decisions, architecture specs, or meeting takeaways…"
            className="w-full rounded-[7px] border border-[var(--border-strong)] bg-transparent p-2.5 text-[13px] outline-none focus:border-[var(--accent)]"
          />
          <div className="flex items-center justify-end gap-2">
            <Button variant="secondary" type="button" onClick={() => setIngesting(false)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              type="submit"
              disabled={!ingestTitle.trim() || !ingestContent.trim() || busy === "ingest"}
            >
              {busy === "ingest" ? "Filing…" : "Archive & file"}
            </Button>
          </div>
        </form>
      ) : null}

      <div className="mt-6 grid grid-cols-1 gap-8 lg:grid-cols-[260px_minmax(0,1fr)]">
        <aside aria-label="Wiki namespaces" className="min-w-0 space-y-4">
          <div className="relative">
            <Search
              aria-hidden="true"
              className="pointer-events-none absolute top-2.5 left-2.5 h-3.5 w-3.5 text-[var(--muted)]"
            />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              aria-label="Hybrid search wiki"
              placeholder="Search knowledge…"
              className="h-8 w-full rounded-[7px] border border-[var(--border)] bg-transparent pr-2.5 pl-8 text-[12.5px] outline-none focus:border-[var(--accent)]"
            />
          </div>

          {grouped.length === 0 ? (
            <p className="text-[12.5px] text-[var(--muted)]">
              No wiki pages yet. Click “Bootstrap from connectors” or “Ingest note” to populate your
              company knowledge layer.
            </p>
          ) : (
            <nav className="space-y-3">
              {grouped.map(([ns, items]) => (
                <div key={ns}>
                  <div className="flex items-center gap-1.5 px-1.5 py-1 text-[12px] font-medium text-[var(--muted)]">
                    <Folder aria-hidden="true" className="h-3.5 w-3.5" />
                    {ns}/
                  </div>
                  <ul className="space-y-0.5">
                    {items.map((p) => {
                      const active = p.path === selectedPath;
                      return (
                        <li key={p.path}>
                          <button
                            type="button"
                            aria-current={active ? "page" : undefined}
                            onClick={() => setSelectedPath(p.path)}
                            className={`flex w-full items-center gap-2 rounded-[6px] px-2 py-1.5 text-left text-[12.5px] transition-colors duration-150 ${
                              active
                                ? "bg-[var(--accent-soft)] text-[var(--accent-ink)]"
                                : "text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
                            }`}
                          >
                            <FileText
                              aria-hidden="true"
                              className="h-3.5 w-3.5 shrink-0 opacity-70"
                            />
                            <span className="truncate">{shortName(p.path)}</span>
                            {(p.backlinkCount ?? 0) > 0 ? (
                              <span className="tabular-nums ml-auto text-[11px] text-[var(--muted)]">
                                {p.backlinkCount}
                              </span>
                            ) : null}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ))}
            </nav>
          )}
        </aside>

        <section className="min-w-0">
          {detail ? (
            <article className="space-y-5">
              <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[var(--border)] pb-4">
                <div className="min-w-0">
                  <div className="font-mono-code text-[12px] text-[var(--muted)]">
                    {detail.path}
                  </div>
                  {editing ? (
                    <input
                      value={editTitle}
                      onChange={(e) => setEditTitle(e.target.value)}
                      className="mt-1 h-8 w-full rounded-[6px] border border-[var(--border-strong)] bg-transparent px-2 text-[16px] font-semibold outline-none focus:border-[var(--accent)]"
                    />
                  ) : (
                    <h2 className="mt-0.5 text-[18px] font-semibold tracking-[-0.01em]">
                      {detail.title}
                    </h2>
                  )}
                  <div className="tabular-nums mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-[var(--muted)]">
                    <span>Owner: {detail.ownerCrew ?? "Wiki Librarian"}</span>
                    <span>Scope: {detail.visibility}</span>
                    {detail.updatedAt ? (
                      <span>Updated {detail.updatedAt.slice(0, 16).replace("T", " ")}</span>
                    ) : null}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  {editing ? (
                    <>
                      <Button variant="secondary" onClick={() => setEditing(false)}>
                        Cancel
                      </Button>
                      <Button
                        variant="primary"
                        onClick={() => void handleSaveEdit()}
                        disabled={busy === "save"}
                      >
                        {busy === "save" ? "Saving…" : "Save"}
                      </Button>
                    </>
                  ) : (
                    <Button variant="secondary" onClick={() => setEditing(true)}>
                      Edit
                    </Button>
                  )}
                </div>
              </div>

              {editing ? (
                <textarea
                  rows={18}
                  value={editBody}
                  onChange={(e) => setEditBody(e.target.value)}
                  className="font-mono-code w-full rounded-[8px] border border-[var(--border-strong)] bg-transparent p-3 text-[12.5px] leading-[1.6] outline-none focus:border-[var(--accent)]"
                />
              ) : (
                <div className="space-y-1.5">
                  {detail.body
                    .split("\n")
                    .map((line, idx) => renderWikiLine(line, idx, (t) => setSelectedPath(t)))}
                </div>
              )}

              {detail.backlinks.length > 0 || (detail.sources && detail.sources.length > 0) ? (
                <div className="space-y-3 border-t border-[var(--border)] pt-4 text-[12.5px]">
                  {detail.backlinks.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[var(--muted)]">Referenced by:</span>
                      {detail.backlinks.map((b) => (
                        <button
                          key={b}
                          type="button"
                          onClick={() => setSelectedPath(b)}
                          className="font-mono-code rounded-[5px] border border-[var(--border)] px-2 py-0.5 text-[11.5px] text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
                        >
                          {b}
                        </button>
                      ))}
                    </div>
                  ) : null}
                  {detail.sources && detail.sources.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[var(--muted)]">Raw sources:</span>
                      {detail.sources.map((s) => (
                        <span
                          key={s}
                          className="font-mono-code rounded-[5px] border border-[var(--border)] px-2 py-0.5 text-[11.5px] text-[var(--muted)]"
                        >
                          {s}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </article>
          ) : (
            <div className="flex flex-col items-center justify-center rounded-[10px] border border-[var(--border)] px-6 py-16 text-center">
              <BookOpen aria-hidden="true" className="h-6 w-6 text-[var(--muted)]" />
              <p className="mt-3 text-[13.5px] font-medium text-[var(--ink)]">
                Your company knowledge layer starts here
              </p>
              <p className="mt-1 max-w-[46ch] text-[12.5px] text-[var(--muted)]">
                Bootstrap dense Markdown pages from your connected GitHub, Slack, Notion, Sentry,
                PostHog, or CRM tools — crews automatically read and compound on them every cycle.
              </p>
            </div>
          )}

          {log.length > 0 ? (
            <details className="mt-8 border-t border-[var(--border)] pt-4">
              <summary className="cursor-pointer text-[12.5px] font-medium text-[var(--muted)] hover:text-[var(--ink)]">
                Recent wiki log ({log.length})
              </summary>
              <ul className="font-mono-code mt-2 space-y-1 text-[11.5px] text-[var(--muted)]">
                {log.slice(0, 15).map((entry) => (
                  <li key={entry} className="truncate">
                    {entry}
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </section>
      </div>
    </div>
  );
}
