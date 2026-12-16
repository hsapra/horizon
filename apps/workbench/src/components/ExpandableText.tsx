import { Check, Copy } from "lucide-react";
import { type ReactNode, useState } from "react";

export type ClampLines = 2 | 3 | 4;

const CLAMP_CLASS: Record<ClampLines, string> = {
  2: "line-clamp-2",
  3: "line-clamp-3",
  4: "line-clamp-4",
};

const DEFAULT_CHAR_THRESHOLD: Record<ClampLines, number> = {
  2: 140,
  3: 220,
  4: 300,
};

/**
 * Pure heuristic deciding whether a block of text is long enough to warrant a
 * Show more / Show less toggle. Kept deterministic so unit tests and SSR stay stable.
 */
export function shouldTruncateText(
  text: string,
  maxLines: ClampLines = 3,
  maxChars?: number,
): boolean {
  const normalized = text.trim();
  if (!normalized) {
    return false;
  }
  const threshold = maxChars ?? DEFAULT_CHAR_THRESHOLD[maxLines];
  if (normalized.length > threshold) {
    return true;
  }
  return normalized.split("\n").length > maxLines;
}

/**
 * Pure helper deciding whether a code/JSON output block should offer an
 * Expand full output / Collapse toggle.
 */
export function shouldCollapseCode(
  content: string,
  maxLines = 18,
  maxChars = 1_400,
): { readonly collapsible: boolean; readonly lineCount: number } {
  const normalized = content.replace(/\r\n/g, "\n");
  const lineCount = normalized ? normalized.split("\n").length : 0;
  return {
    collapsible: lineCount > maxLines || normalized.length > maxChars,
    lineCount,
  };
}

interface ExpandableTextProps {
  readonly text: string;
  readonly renderContent?: (text: string) => ReactNode;
  readonly maxLines?: ClampLines;
  readonly maxChars?: number;
  readonly className?: string;
  readonly mono?: boolean;
  readonly expandLabel?: string;
  readonly collapseLabel?: string;
}

export function ExpandableText({
  text,
  renderContent,
  maxLines = 3,
  maxChars,
  className = "",
  mono = false,
  expandLabel = "Show more",
  collapseLabel = "Show less",
}: ExpandableTextProps) {
  const [expanded, setExpanded] = useState(false);
  const canExpand = shouldTruncateText(text, maxLines, maxChars);

  return (
    <div className="min-w-0">
      <div
        className={`break-words ${mono ? "font-mono-code whitespace-pre-wrap" : "whitespace-pre-line"} ${
          canExpand && !expanded ? CLAMP_CLASS[maxLines] : ""
        } ${className}`.trim()}
      >
        {renderContent ? renderContent(text) : text}
      </div>
      {canExpand ? (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={(e) => {
            e.stopPropagation();
            setExpanded((v) => !v);
          }}
          className="mt-1 inline-flex items-center text-[12px] font-medium text-[var(--ink-secondary)] underline-offset-2 transition-colors duration-150 hover:text-[var(--ink)] hover:underline"
        >
          {expanded ? collapseLabel : expandLabel}
        </button>
      ) : null}
    </div>
  );
}

interface ExpandableCodeBlockProps {
  readonly content: string;
  readonly label?: string;
  readonly defaultMaxLines?: number;
  readonly defaultMaxChars?: number;
  readonly collapsedMaxHeightClass?: string;
  readonly mono?: boolean;
  readonly showCopy?: boolean;
  readonly className?: string;
  readonly contentClassName?: string;
}

export function ExpandableCodeBlock({
  content,
  label,
  defaultMaxLines = 18,
  defaultMaxChars = 1_400,
  collapsedMaxHeightClass = "max-h-[360px]",
  mono = true,
  showCopy = true,
  className = "",
  contentClassName = "",
}: ExpandableCodeBlockProps) {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const { collapsible, lineCount } = shouldCollapseCode(content, defaultMaxLines, defaultMaxChars);

  function copyContent() {
    void navigator.clipboard?.writeText(content);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  }

  return (
    <div className={`min-w-0 ${className}`.trim()}>
      {label || showCopy || collapsible ? (
        <div className="flex items-center justify-between gap-2 pb-1">
          {label ? (
            <span className="text-[11px] font-medium text-[var(--muted)]">{label}</span>
          ) : (
            <span className="tabular-nums text-[11px] text-[var(--muted)]">
              {lineCount} {lineCount === 1 ? "line" : "lines"}
            </span>
          )}
          <div className="flex shrink-0 items-center gap-2">
            {collapsible ? (
              <button
                type="button"
                aria-expanded={expanded}
                onClick={(e) => {
                  e.stopPropagation();
                  setExpanded((v) => !v);
                }}
                className="tabular-nums text-[11.5px] font-medium text-[var(--ink-secondary)] underline-offset-2 transition-colors duration-150 hover:text-[var(--ink)] hover:underline"
              >
                {expanded ? "Collapse" : `Expand full output (${lineCount} lines)`}
              </button>
            ) : null}
            {showCopy ? (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  copyContent();
                }}
                title="Copy output"
                aria-label={label ? `Copy ${label}` : "Copy output"}
                className="inline-flex items-center gap-1 rounded-[5px] px-1.5 py-0.5 text-[11px] text-[var(--muted)] transition-colors duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
              >
                {copied ? (
                  <>
                    <Check className="h-3 w-3" />
                    <span>Copied</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3 w-3" />
                    <span>Copy</span>
                  </>
                )}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
      <pre
        className={`${mono ? "font-mono-code" : "font-sans"} break-words whitespace-pre-wrap text-[11.5px] leading-[1.6] text-[var(--ink)] ${
          collapsible && !expanded ? `${collapsedMaxHeightClass} overflow-y-auto` : ""
        } ${contentClassName}`.trim()}
      >
        {content}
      </pre>
      {collapsible && !expanded ? (
        <div className="mt-1.5 border-t border-[var(--border)] pt-1.5">
          <button
            type="button"
            aria-expanded={false}
            onClick={(e) => {
              e.stopPropagation();
              setExpanded(true);
            }}
            className="text-[11.5px] font-medium text-[var(--ink-secondary)] underline-offset-2 transition-colors duration-150 hover:text-[var(--ink)] hover:underline"
          >
            Expand full output
          </button>
        </div>
      ) : null}
    </div>
  );
}
