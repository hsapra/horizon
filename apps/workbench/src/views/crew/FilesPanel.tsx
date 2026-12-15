import type { ArtifactKind, HarnessArtifact } from "@horizon/core";
import { FileCode2, FileText, Folder } from "lucide-react";
import { useState } from "react";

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

export function FilesPanel({
  artifacts,
  focusPath,
}: {
  readonly artifacts: readonly HarnessArtifact[];
  readonly focusPath?: string | null;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected =
    artifacts.find((a) => a.id === selectedId) ??
    artifacts.find((a) => a.path === focusPath) ??
    artifacts[0];

  return (
    <div className="grid grid-cols-1 overflow-hidden rounded-[12px] border border-[var(--border)] lg:grid-cols-[240px_minmax(0,1fr)]">
      <nav
        aria-label="Harness files"
        className="border-b border-[var(--border)] bg-[var(--surface-subtle)] p-2 lg:border-r lg:border-b-0"
      >
        {FOLDERS.map((folder) => {
          const files = artifacts.filter((a) => a.kind === folder.kind);
          return (
            <div key={folder.kind} className="py-0.5">
              <div className="flex h-7 items-center gap-2 px-2 text-[12.5px] text-[var(--ink-secondary)]">
                <Folder aria-hidden="true" className="h-3.5 w-3.5 text-[var(--muted)]" />
                {folder.name}/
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
                    aria-current={active ? "true" : undefined}
                    onClick={() => setSelectedId(file.id)}
                    className={`font-mono-code flex h-7 w-full items-center gap-2 rounded-[6px] pr-2 pl-7 text-left text-[12px] transition-colors duration-150 ${
                      active
                        ? "bg-[var(--accent-soft)] text-[var(--accent-ink)]"
                        : "text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)]"
                    }`}
                  >
                    <Icon aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--muted)]" />
                    <span className="truncate">{fileName(file.path)}</span>
                  </button>
                );
              })}
            </div>
          );
        })}
      </nav>
      {selected ? (
        <CodeViewer artifact={selected} />
      ) : (
        <div className="flex items-center justify-center p-16 text-center text-[13px] text-[var(--muted)]">
          No harness files yet — real deterministic code, skills, and evals authored by this crew
          appear here as it runs.
        </div>
      )}
    </div>
  );
}

function CodeViewer({ artifact }: { readonly artifact: HarnessArtifact }) {
  const lines = artifact.content.split("\n");
  return (
    <section aria-label={artifact.path} className="min-w-0" key={artifact.id}>
      <div className="border-b border-[var(--border)] px-5 py-4">
        <div className="font-mono-code text-[12.5px] text-[var(--ink)]">{artifact.path}</div>
        <p className="mt-1.5 max-w-[80ch] text-[13px] text-[var(--ink-secondary)]">
          {artifact.summary}
        </p>
        <div className="tabular-nums mt-2.5 flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-[var(--muted)]">
          <span>{AUTHOR_COPY[artifact.authoredBy]}</span>
          <span>Updated {artifact.updatedAt}</span>
          <span>{artifact.runsLast7d.toLocaleString()} runs in 7d</span>
          <span>${artifact.tokenCostUsd.toFixed(2)} tokens</span>
        </div>
      </div>
      <pre className="font-mono-code overflow-x-auto bg-[var(--surface-subtle)] py-3 text-[12.5px] leading-[1.65]">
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
