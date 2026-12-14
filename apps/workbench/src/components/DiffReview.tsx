type DiffLineKind = "added" | "removed" | "context";

interface DiffLine {
  readonly kind: DiffLineKind;
  readonly content: string;
}

export function parseDiff(text: string): readonly DiffLine[] {
  return text.split("\n").map((raw) => {
    if (raw.startsWith("+")) {
      return { kind: "added", content: raw.slice(1).replace(/^ /, "") };
    }
    if (raw.startsWith("-")) {
      return { kind: "removed", content: raw.slice(1).replace(/^ /, "") };
    }
    return { kind: "context", content: raw.replace(/^ {2}/, "") };
  });
}

const LINE: Record<
  DiffLineKind,
  { readonly sign: string; readonly row: string; readonly ink: string }
> = {
  added: { sign: "+", row: "bg-[var(--diff-add)]", ink: "text-[var(--diff-add-ink)]" },
  removed: { sign: "-", row: "bg-[var(--diff-del)]", ink: "text-[var(--diff-del-ink)]" },
  context: { sign: " ", row: "", ink: "text-[var(--faint)]" },
};

export function DiffReview({
  title,
  lines,
}: { readonly title: string; readonly lines: readonly DiffLine[] }) {
  const added = lines.filter((l) => l.kind === "added").length;
  const removed = lines.filter((l) => l.kind === "removed").length;
  return (
    <div className="overflow-hidden rounded-[10px] border border-[var(--border)]">
      <div className="flex items-center gap-3 border-b border-[var(--border)] px-3 py-2">
        <span className="font-mono-code min-w-0 truncate text-[12px] text-[var(--ink)]">
          {title}
        </span>
        <span className="tabular-nums ml-auto flex shrink-0 gap-1.5 text-[12px]">
          <span className="text-[var(--diff-add-ink)]">+{added}</span>
          <span className="text-[var(--diff-del-ink)]">-{removed}</span>
        </span>
      </div>
      <pre className="font-mono-code py-1.5 text-[12px] leading-[1.7]">
        {lines.map((line, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: diff lines are positional and may repeat
          <div key={i} className={`flex gap-3 px-3 ${LINE[line.kind].row}`}>
            <span aria-hidden="true" className={`w-2 shrink-0 select-none ${LINE[line.kind].ink}`}>
              {LINE[line.kind].sign}
            </span>
            <span className="sr-only">{line.kind === "context" ? "" : `${line.kind}: `}</span>
            <span className="min-w-0 break-words whitespace-pre-wrap text-[var(--ink)]">
              {line.content || " "}
            </span>
          </div>
        ))}
      </pre>
    </div>
  );
}
