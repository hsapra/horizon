import type { ArtifactKind, HarnessArtifact, SessionRecord } from "@horizon/core";
import { Check, Copy, FileCode2, FileText, Folder, Maximize2, Minimize2 } from "lucide-react";
import { useEffect, useState } from "react";
import { ExpandableText } from "../../components/ExpandableText";

const FOLDERS: readonly { readonly kind: ArtifactKind; readonly name: string }[] = [
  { kind: "agent", name: "agents" },
  { kind: "script", name: "software" },
  { kind: "skill", name: "skills" },
  { kind: "routine", name: "routines" },
  { kind: "eval", name: "evals" },
  { kind: "trace", name: "traces" },
];

const AUTHOR_COPY: Record<HarnessArtifact["authoredBy"], string> = {
  crew: "Written by the crew",
  "meta-agent": "Written by a meta-agent",
  builder: "Written by a builder",
};

function fileName(path: string): string {
  return path.split("/").at(-1) ?? path;
}

// A manual run records the path, not the script hash. Count activity across
// versions only, never as proof of an execution of the displayed revision.
function recordedRuns(file: HarnessArtifact, sessions: readonly SessionRecord[]) {
  const now = Date.now();
  const since = now - 7 * 86_400_000;
  let count = 0;
  for (const s of sessions) {
    if (
      s.crewId !== file.crewId ||
      s.mode !== "live" ||
      s.scope !== "service" ||
      s.fork ||
      !s.outcome
    )
      continue;
    for (const e of s.events) {
      if (
        e.kind !== "tool_call" ||
        e.scope !== "service" ||
        e.atMs < since ||
        e.atMs > now ||
        !e.provenance.some((p) => p.kind === "recorded")
      )
        continue;
      const result = e.result as {
        exitCode?: number;
        status?: string;
        error?: unknown;
        timedOut?: boolean;
      } | null;
      if (!result || result.error || result.timedOut) continue;
      if (e.tool === "sandbox.runCode" && e.args.path === file.path && result.exitCode === 0)
        count++;
      if (
        e.tool === `program:${file.path}` &&
        (result.status === "ok" || result.status === "needs_judgment")
      )
        count++;
    }
  }
  return count;
}

export function FilesPanel({
  artifacts,
  sessions,
  focusPath,
}: {
  readonly artifacts: readonly HarnessArtifact[];
  readonly sessions: readonly SessionRecord[];
  readonly focusPath?: string | null;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [viewerExpanded, setViewerExpanded] = useState(false);

  useEffect(() => {
    if (!focusPath) {
      return;
    }
    const match = artifacts.find((a) => a.path === focusPath);
    if (match) {
      setSelectedId(match.id);
    }
  }, [artifacts, focusPath]);

  const rootConfigFiles = artifacts.filter((a) => a.path === "fleet.json" || !a.path.includes("/"));
  const rootConfigIds = new Set(rootConfigFiles.map((f) => f.id));
  const selected =
    artifacts.find((a) => a.id === selectedId) ??
    artifacts.find((a) => a.path === focusPath) ??
    artifacts[0];

  return (
    <div
      className={`grid grid-cols-1 overflow-hidden rounded-[12px] border border-[var(--border)] ${
        viewerExpanded ? "" : "lg:grid-cols-[240px_minmax(0,1fr)]"
      }`}
    >
      {!viewerExpanded ? (
        <nav
          aria-label="Harness files"
          className="border-b border-[var(--border)] bg-[var(--surface-subtle)] p-2 lg:max-h-[70vh] lg:overflow-y-auto lg:border-r lg:border-b-0"
        >
          {rootConfigFiles.length > 0 ? (
            <div className="mb-1 border-b border-[var(--border)] pb-1.5">
              {rootConfigFiles.map((file) => {
                const active = file.id === selected?.id;
                const Icon = file.path.endsWith(".md") ? FileText : FileCode2;
                return (
                  <button
                    key={file.id}
                    type="button"
                    title={file.path}
                    aria-current={active ? "true" : undefined}
                    onClick={() => setSelectedId(file.id)}
                    className={`font-mono-code flex h-7 w-full items-center gap-2 rounded-[6px] px-2 text-left text-[12px] transition-colors duration-150 ${
                      active
                        ? "bg-[var(--accent-soft)] text-[var(--accent-ink)]"
                        : "text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)]"
                    }`}
                  >
                    <Icon aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--muted)]" />
                    <span className="min-w-0 flex-1 truncate">{fileName(file.path)}</span>
                  </button>
                );
              })}
            </div>
          ) : null}
          {FOLDERS.map((folder) => {
            const files = artifacts.filter(
              (a) => a.kind === folder.kind && !rootConfigIds.has(a.id),
            );
            return (
              <div key={folder.kind} className="py-0.5">
                <div className="flex h-7 items-center gap-2 px-2 text-[12.5px] text-[var(--ink-secondary)]">
                  <Folder aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--muted)]" />
                  <span>{folder.name}/</span>
                  {files.length === 0 ? (
                    <span className="ml-auto text-[11.5px] text-[var(--muted)]">empty</span>
                  ) : null}
                </div>
                {files.map((file) => {
                  const active = file.id === selected?.id;
                  const Icon = file.path.endsWith(".md") ? FileText : FileCode2;
                  return (
                    <button
                      key={file.id}
                      type="button"
                      title={file.path}
                      aria-current={active ? "true" : undefined}
                      onClick={() => setSelectedId(file.id)}
                      className={`font-mono-code flex h-7 w-full items-center gap-2 rounded-[6px] pr-2 pl-7 text-left text-[12px] transition-colors duration-150 ${
                        active
                          ? "bg-[var(--accent-soft)] text-[var(--accent-ink)]"
                          : "text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)]"
                      }`}
                    >
                      <Icon
                        aria-hidden="true"
                        className="h-3.5 w-3.5 shrink-0 text-[var(--muted)]"
                      />
                      <span className="min-w-0 flex-1 truncate">{fileName(file.path)}</span>
                    </button>
                  );
                })}
              </div>
            );
          })}
        </nav>
      ) : null}
      {selected ? (
        <CodeViewer
          key={selected.id}
          artifact={selected}
          runs={selected.kind === "script" ? recordedRuns(selected, sessions) : selected.runsLast7d}
          expandedWidth={viewerExpanded}
          onToggleWidth={() => setViewerExpanded((v) => !v)}
        />
      ) : (
        <div className="flex items-center justify-center p-16 text-center text-[13px] text-[var(--muted)]">
          No harness files yet — real deterministic code, skills, and evals authored by this crew
          appear here as it runs.
        </div>
      )}
    </div>
  );
}

function CodeViewer({
  artifact,
  runs,
  expandedWidth,
  onToggleWidth,
}: {
  readonly artifact: HarnessArtifact;
  readonly runs: number;
  readonly expandedWidth: boolean;
  readonly onToggleWidth: () => void;
}) {
  const lines = artifact.content.split("\n");
  const isLongFile = lines.length > 40;
  const [showFullFile, setShowFullFile] = useState(false);
  const [copied, setCopied] = useState(false);

  function copyFile() {
    void navigator.clipboard?.writeText(artifact.content);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  }

  return (
    <section aria-label={artifact.path} className="flex min-w-0 flex-col">
      <div className="border-b border-[var(--border)] px-5 py-4">
        <div className="flex items-start justify-between gap-3">
          <div className="font-mono-code min-w-0 flex-1 break-all text-[12.5px] font-medium text-[var(--ink)]">
            {artifact.path}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {isLongFile ? (
              <button
                type="button"
                aria-expanded={showFullFile}
                onClick={() => setShowFullFile((v) => !v)}
                className="tabular-nums rounded-[6px] px-2 py-1 text-[11.5px] font-medium text-[var(--ink-secondary)] transition-colors duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
              >
                {showFullFile ? "Collapse view" : `Expand full file (${lines.length} lines)`}
              </button>
            ) : null}
            <button
              type="button"
              onClick={onToggleWidth}
              aria-label={expandedWidth ? "Show file sidebar" : "Expand file viewer"}
              title={expandedWidth ? "Show file sidebar" : "Expand full width"}
              className="inline-flex h-7 items-center gap-1 rounded-[6px] px-2 text-[11.5px] font-medium text-[var(--muted)] transition-colors duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
            >
              {expandedWidth ? (
                <>
                  <Minimize2 className="h-3.5 w-3.5" />
                  <span>Sidebar</span>
                </>
              ) : (
                <>
                  <Maximize2 className="h-3.5 w-3.5" />
                  <span>Expand</span>
                </>
              )}
            </button>
            <button
              type="button"
              onClick={copyFile}
              aria-label={`Copy ${artifact.path}`}
              title="Copy file"
              className="inline-flex h-7 items-center gap-1 rounded-[6px] px-2 text-[11.5px] text-[var(--muted)] transition-colors duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
            >
              {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              <span>{copied ? "Copied" : "Copy"}</span>
            </button>
          </div>
        </div>
        <div className="mt-1.5 max-w-[80ch]">
          <ExpandableText
            text={artifact.summary}
            maxLines={3}
            className="text-[13px] leading-[1.5] text-[var(--ink-secondary)]"
          />
        </div>
        <div className="tabular-nums mt-2.5 flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-[var(--muted)]">
          <span>{AUTHOR_COPY[artifact.authoredBy]}</span>
          <span>Updated {artifact.updatedAt}</span>
          {runs > 0 ? (
            <span>
              {runs.toLocaleString()} {artifact.kind === "script" ? "recorded " : ""}
              {runs === 1 ? "run" : "runs"} in 7d
              {artifact.kind === "script" ? " · all revisions" : ""}
            </span>
          ) : null}
          <span>${artifact.tokenCostUsd.toFixed(2)} tokens</span>
          <span>{lines.length} lines</span>
        </div>
      </div>
      <pre
        className={`font-mono-code overflow-x-auto bg-[var(--surface-subtle)] py-3 text-[12.5px] leading-[1.65] ${
          isLongFile && !showFullFile ? "max-h-[62vh] min-h-[340px] overflow-y-auto" : ""
        }`}
      >
        <code>
          {lines.map((line, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: lines are positional
            <div key={i} className="flex">
              <span
                aria-hidden="true"
                className="tabular-nums w-11 shrink-0 pr-4 text-right text-[var(--faint)] select-none"
              >
                {i + 1}
              </span>
              <span className="pr-5 whitespace-pre text-[var(--ink)]">{line || " "}</span>
            </div>
          ))}
        </code>
      </pre>
    </section>
  );
}
