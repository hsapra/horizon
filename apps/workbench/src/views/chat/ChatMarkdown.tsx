import { Check, Copy } from "lucide-react";
import { Fragment, type ReactNode, useState } from "react";

function renderInline(text: string): ReactNode[] {
  // Split strictly on **bold** and `inline code` tokens; returns pure React nodes (zero innerHTML).
  const nodes: ReactNode[] = [];
  const tokenRe = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  let lastIndex = 0;
  let match = tokenRe.exec(text);
  let keyIdx = 0;

  while (match !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith("**") && token.endsWith("**")) {
      nodes.push(
        <strong key={`b-${keyIdx}`} className="font-semibold text-[var(--ink)]">
          {token.slice(2, -2)}
        </strong>,
      );
    } else if (token.startsWith("`") && token.endsWith("`")) {
      nodes.push(
        <code
          key={`c-${keyIdx}`}
          className="font-mono-code break-words rounded-[4px] bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[12px] text-[var(--ink)]"
        >
          {token.slice(1, -1)}
        </code>,
      );
    }
    keyIdx += 1;
    lastIndex = match.index + token.length;
    match = tokenRe.exec(text);
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

function CodeBlock({ language, code }: { readonly language: string; readonly code: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="my-2.5 overflow-hidden rounded-[8px] border border-[var(--border)] bg-[var(--surface-subtle)]">
      <div className="flex items-center justify-between border-b border-[var(--border)] px-3 py-1.5">
        <span className="font-mono-code text-[11px] text-[var(--muted)]">{language || "text"}</span>
        <button
          type="button"
          onClick={() => {
            void navigator.clipboard?.writeText(code);
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1600);
          }}
          className="inline-flex cursor-pointer items-center gap-1 rounded-[5px] px-1.5 py-0.5 text-[11.5px] text-[var(--muted)] transition-colors duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
        >
          {copied ? (
            <>
              <Check aria-hidden="true" className="h-3 w-3 text-[var(--ink-secondary)]" />
              Copied
            </>
          ) : (
            <>
              <Copy aria-hidden="true" className="h-3 w-3" />
              Copy
            </>
          )}
        </button>
      </div>
      <pre className="font-mono-code overflow-x-auto p-3 text-[12px] leading-[1.55] text-[var(--ink)]">
        <code>{code}</code>
      </pre>
    </div>
  );
}

interface TextItem {
  readonly id: string;
  readonly text: string;
}

type Block =
  | { readonly id: string; readonly kind: "code"; readonly language: string; readonly code: string }
  | {
      readonly id: string;
      readonly kind: "heading";
      readonly level: 1 | 2 | 3;
      readonly text: string;
    }
  | { readonly id: string; readonly kind: "ul"; readonly items: readonly TextItem[] }
  | { readonly id: string; readonly kind: "ol"; readonly items: readonly TextItem[] }
  | { readonly id: string; readonly kind: "hr" }
  | { readonly id: string; readonly kind: "p"; readonly lines: readonly TextItem[] };

function parseBlocks(markdown: string): readonly Block[] {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const startLine = i;
    const raw = lines[i] ?? "";
    const trimmed = raw.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    if (trimmed.startsWith("```")) {
      const language = trimmed.slice(3).trim();
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? "").trim().startsWith("```")) {
        codeLines.push(lines[i] ?? "");
        i += 1;
      }
      if (i < lines.length) {
        i += 1;
      }
      blocks.push({ id: `code-${startLine}`, kind: "code", language, code: codeLines.join("\n") });
      continue;
    }

    if (/^-{3,}$/.test(trimmed) || /^\*{3,}$/.test(trimmed)) {
      blocks.push({ id: `hr-${startLine}`, kind: "hr" });
      i += 1;
      continue;
    }

    const headingMatch = /^(#{1,3})\s+(.+)$/.exec(trimmed);
    if (headingMatch?.[1] && headingMatch[2]) {
      blocks.push({
        id: `h-${startLine}`,
        kind: "heading",
        level: headingMatch[1].length as 1 | 2 | 3,
        text: headingMatch[2].trim(),
      });
      i += 1;
      continue;
    }

    if (/^[-*]\s+/.test(trimmed)) {
      const items: TextItem[] = [];
      while (i < lines.length && /^[-*]\s+/.test((lines[i] ?? "").trim())) {
        items.push({ id: `u-${i}`, text: (lines[i] ?? "").trim().replace(/^[-*]\s+/, "") });
        i += 1;
      }
      blocks.push({ id: `ul-${startLine}`, kind: "ul", items });
      continue;
    }

    if (/^\d+\.\s+/.test(trimmed)) {
      const items: TextItem[] = [];
      while (i < lines.length && /^\d+\.\s+/.test((lines[i] ?? "").trim())) {
        items.push({ id: `o-${i}`, text: (lines[i] ?? "").trim().replace(/^\d+\.\s+/, "") });
        i += 1;
      }
      blocks.push({ id: `ol-${startLine}`, kind: "ol", items });
      continue;
    }

    const paraLines: TextItem[] = [];
    while (i < lines.length) {
      const cur = (lines[i] ?? "").trim();
      if (
        !cur ||
        cur.startsWith("```") ||
        /^#{1,3}\s+/.test(cur) ||
        /^[-*]\s+/.test(cur) ||
        /^\d+\.\s+/.test(cur) ||
        /^-{3,}$/.test(cur)
      ) {
        break;
      }
      paraLines.push({ id: `l-${i}`, text: lines[i] ?? "" });
      i += 1;
    }
    if (paraLines.length > 0) {
      blocks.push({ id: `p-${startLine}`, kind: "p", lines: paraLines });
    } else {
      i += 1;
    }
  }

  return blocks;
}

export function ChatMarkdown({ content }: { readonly content: string }) {
  const blocks = parseBlocks(content);
  return (
    <div className="min-w-0 space-y-2.5 break-words text-[13.5px] leading-[1.6] text-[var(--ink)]">
      {blocks.map((block) => {
        if (block.kind === "code") {
          return <CodeBlock key={block.id} language={block.language} code={block.code} />;
        }
        if (block.kind === "hr") {
          return <hr key={block.id} className="my-3 border-[var(--border)]" />;
        }
        if (block.kind === "heading") {
          const cls =
            block.level === 1
              ? "text-[16px] font-semibold tracking-[-0.01em] text-[var(--ink)] pt-1"
              : block.level === 2
                ? "text-[14.5px] font-semibold tracking-[-0.01em] text-[var(--ink)] pt-1"
                : "text-[13.5px] font-semibold text-[var(--ink)] pt-0.5";
          return (
            <h3 key={block.id} className={cls}>
              {renderInline(block.text)}
            </h3>
          );
        }
        if (block.kind === "ul") {
          return (
            <ul key={block.id} className="list-disc space-y-1 pl-5 text-[var(--ink)]">
              {block.items.map((item) => (
                <li key={item.id} className="leading-[1.55]">
                  {renderInline(item.text)}
                </li>
              ))}
            </ul>
          );
        }
        if (block.kind === "ol") {
          return (
            <ol key={block.id} className="list-decimal space-y-1 pl-5 text-[var(--ink)]">
              {block.items.map((item) => (
                <li key={item.id} className="leading-[1.55]">
                  {renderInline(item.text)}
                </li>
              ))}
            </ol>
          );
        }
        return (
          <p key={block.id} className="leading-[1.6] text-[var(--ink)]">
            {block.lines.map((line, j) => (
              <Fragment key={line.id}>
                {j > 0 ? <br /> : null}
                {renderInline(line.text)}
              </Fragment>
            ))}
          </p>
        );
      })}
    </div>
  );
}
