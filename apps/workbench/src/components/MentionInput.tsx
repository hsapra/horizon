import {
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

export interface MentionOption {
  readonly id: string;
  readonly label: string;
  readonly detail: string;
  readonly kind: "person" | "team" | "crew";
}

interface MentionInputProps {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly options: readonly MentionOption[];
  readonly placeholder?: string;
  readonly ariaLabel: string;
  readonly className?: string;
  readonly autoFocus?: boolean;
  readonly onEscape?: () => void;
}

const MENTION_PATTERN = /(@[A-Z][a-zA-Z0-9._-]*(?:\s+[A-Z][a-zA-Z0-9._-]*)?|@[a-z0-9._-]+)/g;

const CHIP_CLASS =
  "mx-[1px] inline-flex items-center rounded-[5px] bg-[var(--accent-soft)] px-1.5 py-[1px] align-baseline text-[12.5px] font-medium leading-[1.3] text-[var(--accent-ink)] select-none";

function createChipElement(label: string): HTMLSpanElement {
  const span = document.createElement("span");
  span.contentEditable = "false";
  span.dataset.mention = label;
  span.className = CHIP_CLASS;
  span.textContent = label;
  return span;
}

function serializeEditor(root: HTMLElement): string {
  let out = "";
  for (const node of Array.from(root.childNodes)) {
    if (node.nodeType === Node.TEXT_NODE) {
      out += (node.textContent ?? "").replace(/\u00A0/g, " ");
    } else if (node instanceof HTMLElement) {
      if (node.dataset.mention) {
        out += `@${node.dataset.mention}`;
      } else if (node.tagName === "BR") {
        // Ignore trailing browser <br> inside single-line editor
      } else {
        out += serializeEditor(node);
      }
    }
  }
  return out;
}

function populateEditor(root: HTMLElement, value: string): void {
  root.replaceChildren();
  if (!value) {
    return;
  }
  const parts = value.split(MENTION_PATTERN);
  for (const part of parts) {
    if (!part) {
      continue;
    }
    if (part.startsWith("@") && part.length > 1) {
      root.appendChild(createChipElement(part.slice(1)));
    } else {
      root.appendChild(document.createTextNode(part));
    }
  }
}

interface CaretMention {
  readonly node: Text;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly query: string;
}

function readCaretMention(root: HTMLElement): CaretMention | null {
  const sel = window.getSelection();
  if (!sel || !sel.isCollapsed || sel.rangeCount === 0) {
    return null;
  }
  const range = sel.getRangeAt(0);
  if (!root.contains(range.startContainer) || range.startContainer.nodeType !== Node.TEXT_NODE) {
    return null;
  }
  const node = range.startContainer as Text;
  const before = (node.textContent ?? "").slice(0, range.startOffset).replace(/\u00A0/g, " ");
  const match = /(?:^|\s)@([a-zA-Z0-9._-]*)$/.exec(before);
  if (!match) {
    return null;
  }
  const query = match[1] ?? "";
  return {
    node,
    startOffset: range.startOffset - query.length - 1,
    endOffset: range.startOffset,
    query,
  };
}

export function MentionInput({
  value,
  onChange,
  options,
  placeholder,
  ariaLabel,
  className,
  autoFocus,
  onEscape,
}: MentionInputProps) {
  const editorRef = useRef<HTMLDivElement>(null);
  const lastEmittedRef = useRef<string | null>(null);
  const [caretMention, setCaretMention] = useState<CaretMention | null>(null);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [dismissed, setDismissed] = useState(false);

  // Sync external value changes (initial render, form clear, editing a different row) into the editor DOM.
  useEffect(() => {
    const el = editorRef.current;
    if (!el) {
      return;
    }
    if (lastEmittedRef.current === value && serializeEditor(el) === value) {
      return;
    }
    populateEditor(el, value);
    lastEmittedRef.current = value;
  }, [value]);

  useEffect(() => {
    if (!autoFocus) {
      return;
    }
    const el = editorRef.current;
    if (!el) {
      return;
    }
    el.focus();
    const sel = window.getSelection();
    if (sel) {
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    }
  }, [autoFocus]);

  const matches = useMemo(() => {
    if (dismissed || !caretMention) {
      return [];
    }
    const q = caretMention.query.toLowerCase();
    return options
      .filter((o) => !q || o.label.toLowerCase().includes(q) || o.detail.toLowerCase().includes(q))
      .slice(0, 6);
  }, [options, caretMention, dismissed]);

  const menuOpen = !dismissed && caretMention !== null && matches.length > 0;
  const activeIdx = Math.min(selectedIdx, Math.max(0, matches.length - 1));

  function syncFromDom() {
    const el = editorRef.current;
    if (!el) {
      return;
    }
    const next = serializeEditor(el);
    lastEmittedRef.current = next;
    onChange(next);
    setCaretMention(readCaretMention(el));
    setSelectedIdx(0);
    setDismissed(false);
  }

  function insert(option: MentionOption) {
    const el = editorRef.current;
    const target = caretMention ?? (el ? readCaretMention(el) : null);
    if (!el || !target) {
      return;
    }
    const text = target.node.textContent ?? "";
    const before = text.slice(0, target.startOffset);
    const after = text.slice(target.endOffset);
    const parent = target.node.parentNode ?? el;

    const chip = createChipElement(option.label);
    const trailing = document.createTextNode(`\u00A0${after}`);

    if (before) {
      target.node.textContent = before;
      parent.insertBefore(chip, target.node.nextSibling);
      parent.insertBefore(trailing, chip.nextSibling);
    } else {
      parent.insertBefore(chip, target.node);
      parent.insertBefore(trailing, chip.nextSibling);
      parent.removeChild(target.node);
    }

    const sel = window.getSelection();
    if (sel) {
      const range = document.createRange();
      range.setStart(trailing, 1);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
    }

    const next = serializeEditor(el);
    lastEmittedRef.current = next;
    onChange(next);
    setCaretMention(null);
    setDismissed(true);
    el.focus();
  }

  function handleKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (menuOpen) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSelectedIdx((i) => (i + 1) % matches.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSelectedIdx((i) => (i - 1 + matches.length) % matches.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        const hit = matches[activeIdx];
        if (hit) {
          e.preventDefault();
          insert(hit);
          return;
        }
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setDismissed(true);
        return;
      }
    } else if (e.key === "Enter") {
      e.preventDefault();
      e.currentTarget.closest("form")?.requestSubmit();
      return;
    } else if (e.key === "Escape" && onEscape) {
      e.preventDefault();
      onEscape();
    }
  }

  function handlePaste(e: ClipboardEvent<HTMLDivElement>) {
    e.preventDefault();
    const plain = e.clipboardData.getData("text/plain").replace(/\r?\n/g, " ");
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) {
      return;
    }
    const range = sel.getRangeAt(0);
    range.deleteContents();
    const textNode = document.createTextNode(plain);
    range.insertNode(textNode);
    range.setStartAfter(textNode);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
    syncFromDom();
  }

  return (
    <div className="relative min-w-0 flex-1">
      {!value && placeholder ? (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 left-0 flex items-center truncate text-[13px] text-[var(--faint)]"
        >
          {placeholder}
        </span>
      ) : null}
      <div
        ref={editorRef}
        role="textbox"
        tabIndex={0}
        aria-label={ariaLabel}
        aria-multiline={false}
        contentEditable
        suppressContentEditableWarning
        onInput={syncFromDom}
        onClick={() => {
          if (editorRef.current) {
            setCaretMention(readCaretMention(editorRef.current));
          }
        }}
        onKeyUp={() => {
          if (editorRef.current) {
            setCaretMention(readCaretMention(editorRef.current));
          }
        }}
        onKeyDown={handleKeyDown}
        onPaste={handlePaste}
        onBlur={() => {
          window.setTimeout(() => setDismissed(true), 120);
        }}
        className={`block min-h-[28px] py-[4px] leading-[1.45] whitespace-pre-wrap break-words outline-none ${className ?? ""}`}
      />
      {menuOpen ? (
        <ul
          aria-label="Tag person, team, or crew"
          className="fade-in absolute bottom-full left-0 z-[var(--z-dropdown)] mb-1.5 w-[min(280px,100%)] overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--bg)] p-1 shadow-[var(--shadow-pop)]"
        >
          {matches.map((opt, idx) => (
            <li key={opt.id}>
              <button
                type="button"
                onMouseDown={(e) => {
                  e.preventDefault();
                  insert(opt);
                }}
                className={`flex w-full items-baseline justify-between gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] transition-colors duration-150 ${
                  idx === activeIdx
                    ? "bg-[var(--accent-soft)] text-[var(--ink)]"
                    : "text-[var(--ink)] hover:bg-[var(--surface-hover)]"
                }`}
              >
                <span className="truncate font-medium">{opt.label}</span>
                <span className="shrink-0 text-[11.5px] text-[var(--muted)]">{opt.detail}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/**
 * Renders `@Name` mentions as clean inline chips with the `@` removed.
 */
export function renderWithMentions(text: string): ReactNode {
  const parts = text.split(MENTION_PATTERN);
  if (parts.length === 1) {
    return text;
  }
  return parts.map((part, i) =>
    part.startsWith("@") && part.length > 1 ? (
      // biome-ignore lint/suspicious/noArrayIndexKey: ordered static token segments
      <span key={i} className={CHIP_CLASS}>
        {part.slice(1)}
      </span>
    ) : (
      part
    ),
  );
}
