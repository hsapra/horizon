import type { Crew } from "@horizon/core";
import { ArrowUp, Check, ChevronDown, FileText, Layers, Paperclip, X } from "lucide-react";
import { type ChangeEvent, type RefObject, useCallback, useEffect, useRef, useState } from "react";
import type { WorkspaceChatAttachment, WorkspaceChatMode } from "../../api/controlPlane";
import { CrewEmblem } from "../../components/CrewEmblem";
import { LiveSpinner } from "../../components/LiveSpinner";
import { useDismiss } from "../../components/useDismiss";

const MAX_FILES = 5;
const MAX_FILE_BYTES = 24 * 1024;
const ACCEPTED_FILES = ".txt,.md,.json,.log,.ts,.tsx,.js,.py,.csv,.yaml,.yml";

const MODES: readonly {
  readonly id: WorkspaceChatMode;
  readonly label: string;
  readonly hint: string;
}[] = [
  { id: "inspect", label: "Inspect", hint: "Read-only live state & traces" },
  { id: "guide", label: "Guide", hint: "Nudge crews, run cycles & resolve Inbox" },
  {
    id: "configure",
    label: "Configure",
    hint: "Edit budgets, guardrails, autonomy & org settings",
  },
];

function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  return `${(bytes / 1024).toFixed(1)} KB`;
}

export interface ChatComposerProps {
  readonly value: string;
  readonly onChange: (next: string) => void;
  readonly onSubmit: () => void;
  readonly crews: readonly Crew[];
  readonly crewId: string | null;
  readonly onCrewChange: (crewId: string | null) => void;
  readonly mode: WorkspaceChatMode;
  readonly onModeChange: (mode: WorkspaceChatMode) => void;
  readonly canSteerScopedCrew?: boolean;
  readonly scopedOwnerName?: string;
  readonly isAdmin?: boolean;
  readonly attachments: readonly WorkspaceChatAttachment[];
  readonly onAttachmentsChange: (next: readonly WorkspaceChatAttachment[]) => void;
  readonly pending: boolean;
  readonly offline: boolean;
  readonly compact?: boolean;
  readonly textareaRef?: RefObject<HTMLTextAreaElement | null>;
}

export function ChatComposer(props: ChatComposerProps) {
  const {
    value,
    onChange,
    onSubmit,
    crews,
    crewId,
    onCrewChange,
    mode,
    onModeChange,
    canSteerScopedCrew = true,
    scopedOwnerName,
    isAdmin = false,
    attachments,
    onAttachmentsChange,
    pending,
    offline,
    compact = false,
  } = props;
  const fallbackRef = useRef<HTMLTextAreaElement>(null);
  const inputRef = props.textareaRef ?? fallbackRef;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [fileError, setFileError] = useState<string | null>(null);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) {
      return;
    }
    el.style.height = "auto";
    const maxHeight = compact ? 152 : 200;
    const minHeight = compact ? 42 : 68;
    const measured = value.length === 0 ? minHeight : el.scrollHeight;
    el.style.height = `${Math.max(minHeight, Math.min(measured, maxHeight))}px`;
  }, [value, compact, inputRef]);

  async function handleFilesSelected(e: ChangeEvent<HTMLInputElement>) {
    setFileError(null);
    const selected = Array.from(e.target.files ?? []);
    e.target.value = "";
    if (selected.length === 0) {
      return;
    }

    const next = [...attachments];
    const errors: string[] = [];

    for (const file of selected) {
      if (next.length >= MAX_FILES) {
        errors.push(`Maximum ${MAX_FILES} files attached.`);
        break;
      }
      if (file.size > MAX_FILE_BYTES) {
        errors.push(`${file.name} exceeds the 24 KB per-file limit.`);
        continue;
      }
      try {
        const content = await file.text();
        const existingIdx = next.findIndex((a) => a.name === file.name);
        if (existingIdx >= 0) {
          next[existingIdx] = { name: file.name, content };
        } else {
          next.push({ name: file.name, content });
        }
      } catch {
        errors.push(`Could not read ${file.name}.`);
      }
    }

    onAttachmentsChange(next);
    if (errors.length > 0) {
      setFileError(errors.join(" "));
    }
  }

  function removeAttachment(name: string) {
    setFileError(null);
    onAttachmentsChange(attachments.filter((a) => a.name !== name));
  }

  const scopedCrew = crewId ? crews.find((c) => c.id === crewId) : undefined;
  const nonOwnerScoped = Boolean(scopedCrew && !canSteerScopedCrew);
  const unownedReadOnly = nonOwnerScoped && !scopedOwnerName && !isAdmin;
  const placeholder =
    mode === "inspect"
      ? scopedCrew
        ? `Ask about ${scopedCrew.name}'s live run, traces, backlog, or spend…`
        : "Ask what any crew is doing, inspect traces, check spend, or review blockers…"
      : nonOwnerScoped
        ? scopedOwnerName
          ? `Suggest a change to ${scopedOwnerName} for ${scopedCrew?.name ?? "this crew"} (sent to their Inbox)…`
          : isAdmin
            ? `Pause ${scopedCrew?.name ?? "this crew"} as admin, or ask about its status…`
            : `Ask about ${scopedCrew?.name ?? "this crew"}'s live run, traces, or spend…`
        : mode === "guide"
          ? scopedCrew
            ? `Steer ${scopedCrew.name}, trigger a run, or resolve its open Inbox items…`
            : "Nudge a crew, trigger a cycle, pause/resume, or resolve an Inbox item…"
          : scopedCrew
            ? `Change ${scopedCrew.name}'s budget, guardrails, autonomy, or roll back a patch…`
            : "Update crew budgets, guardrails, autonomy, org spend cap, or model settings…";

  const canSend = Boolean(value.trim()) && !pending && !offline;

  return (
    <div className="w-full">
      <div className="glass-panel rounded-[12px] border border-[var(--border-chrome)] transition-[border-color,box-shadow] duration-150 focus-within:border-[var(--accent)] focus-within:ring-2 focus-within:ring-[var(--ring)]">
        {attachments.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5 border-b border-[var(--border-subtle)] px-3.5 py-2">
            {attachments.map((file) => (
              <span
                key={file.name}
                className="inline-flex items-center gap-1.5 rounded-[7px] bg-[var(--surface-subtle)] py-1 pr-1 pl-2 text-[12px] text-[var(--ink)]"
              >
                <FileText aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--muted)]" />
                <span className="max-w-[160px] truncate">{file.name}</span>
                <span className="tabular-nums text-[11px] text-[var(--muted)]">
                  {formatBytes(new TextEncoder().encode(file.content).byteLength)}
                </span>
                <button
                  type="button"
                  aria-label={`Remove ${file.name}`}
                  onClick={() => removeAttachment(file.name)}
                  className="flex h-4 w-4 items-center justify-center rounded-full text-[var(--muted)] transition-colors duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
          </div>
        ) : null}

        <div className={compact ? "px-3.5 pt-2.5 pb-1" : "px-4 pt-3.5 pb-2"}>
          <textarea
            ref={inputRef}
            value={value}
            disabled={pending || offline}
            rows={compact ? 1 : 2}
            aria-label="Command Chat message"
            placeholder={
              offline ? "Start the Horizon control plane to use Command Chat…" : placeholder
            }
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                if (canSend) {
                  onSubmit();
                }
              }
            }}
            className="block w-full resize-none bg-transparent text-[14px] leading-[1.55] text-[var(--ink)] outline-none placeholder:text-[var(--muted)] disabled:cursor-not-allowed disabled:opacity-50"
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 px-3 pb-2.5 pt-1">
          <div className="flex flex-wrap items-center gap-2">
            <ScopeDropdown
              crews={crews}
              crewId={crewId}
              disabled={pending}
              onChange={onCrewChange}
            />
            <fieldset
              aria-label="Chat mode"
              className="inline-flex items-center rounded-[8px] border-0 bg-[var(--surface-subtle)] p-0.5 text-[12px]"
            >
              {MODES.map((m) => {
                const active = mode === m.id;
                const modeDisabled = pending || (unownedReadOnly && m.id !== "inspect");
                const modeHint =
                  nonOwnerScoped && m.id !== "inspect" && scopedOwnerName
                    ? `Send a suggestion to ${scopedOwnerName}'s Inbox`
                    : m.hint;
                return (
                  <button
                    key={m.id}
                    type="button"
                    aria-pressed={active}
                    title={modeHint}
                    disabled={modeDisabled}
                    onClick={() => onModeChange(m.id)}
                    className={`rounded-[6px] px-2.5 py-1 transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-40 ${
                      active
                        ? "bg-[var(--accent-soft)] font-medium text-[var(--accent-ink)]"
                        : "text-[var(--muted)] hover:text-[var(--ink)]"
                    }`}
                  >
                    {m.label}
                  </button>
                );
              })}
            </fieldset>
          </div>

          <div className="flex items-center gap-1.5">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept={ACCEPTED_FILES}
              aria-label="Attach text files"
              onChange={(e) => void handleFilesSelected(e)}
              className="hidden"
            />
            <button
              type="button"
              aria-label="Attach files"
              title={`Attach context files (max ${MAX_FILES}, 24 KB each)`}
              disabled={pending || offline || attachments.length >= MAX_FILES}
              onClick={() => fileInputRef.current?.click()}
              className="pressable flex h-8 w-8 items-center justify-center rounded-[8px] text-[var(--muted)] transition-colors duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--ink)] disabled:cursor-not-allowed disabled:opacity-35"
            >
              <Paperclip className="h-4 w-4" strokeWidth={1.75} />
            </button>
            <button
              type="button"
              aria-label="Send message"
              title="Send (Enter)"
              disabled={!canSend}
              onClick={onSubmit}
              className="pressable flex h-8 w-8 items-center justify-center rounded-full bg-[var(--primary)] text-[var(--on-primary)] transition-[background-color,opacity,transform] duration-150 hover:bg-[var(--primary-hover)] disabled:cursor-not-allowed disabled:opacity-30"
            >
              {pending ? (
                <LiveSpinner size={13} />
              ) : (
                <ArrowUp className="h-4 w-4" strokeWidth={2} />
              )}
            </button>
          </div>
        </div>
      </div>

      {fileError ? (
        <p role="alert" className="mt-1.5 px-1 text-[12px] text-[var(--danger)]">
          {fileError}
        </p>
      ) : null}
    </div>
  );
}

function ScopeDropdown({
  crews,
  crewId,
  disabled,
  onChange,
}: {
  readonly crews: readonly Crew[];
  readonly crewId: string | null;
  readonly disabled: boolean;
  readonly onChange: (crewId: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(ref, open, close);
  const activeCrew = crewId ? crews.find((c) => c.id === crewId) : undefined;

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        disabled={disabled}
        aria-haspopup="true"
        aria-expanded={open}
        aria-label="Chat scope"
        onClick={() => setOpen((v) => !v)}
        className="pressable inline-flex h-7 items-center gap-1.5 rounded-[8px] bg-[var(--surface-subtle)] px-2.5 text-[12px] font-medium text-[var(--ink-secondary)] transition-colors duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--ink)] disabled:opacity-50"
      >
        {activeCrew ? (
          <CrewEmblem crew={activeCrew} size={15} />
        ) : (
          <Layers aria-hidden="true" className="h-3.5 w-3.5 text-[var(--muted)]" />
        )}
        <span className="max-w-[160px] truncate">
          {activeCrew ? activeCrew.name : "All workspace"}
        </span>
        <ChevronDown aria-hidden="true" className="h-3 w-3 text-[var(--muted)]" />
      </button>

      {open ? (
        <div
          aria-label="Select chat scope"
          className="fade-in absolute bottom-9 left-0 z-[var(--z-dropdown)] w-[248px] max-h-[280px] overflow-y-auto rounded-[10px] border border-[var(--border)] bg-[var(--bg)] p-1 shadow-[var(--shadow-pop)]"
        >
          <button
            type="button"
            aria-pressed={crewId === null}
            onClick={() => {
              onChange(null);
              setOpen(false);
            }}
            className="flex w-full items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] transition-colors duration-150 hover:bg-[var(--surface-hover)]"
          >
            <Layers aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--muted)]" />
            <span className="flex-1 truncate text-[var(--ink)]">All workspace</span>
            {crewId === null ? <Check className="h-3.5 w-3.5 text-[var(--accent-ink)]" /> : null}
          </button>
          {crews.length > 0 ? <div className="my-1 h-px bg-[var(--border)]" /> : null}
          {crews.map((crew) => {
            const selected = crewId === crew.id;
            return (
              <button
                key={crew.id}
                type="button"
                aria-pressed={selected}
                onClick={() => {
                  onChange(crew.id);
                  setOpen(false);
                }}
                className="flex w-full items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] transition-colors duration-150 hover:bg-[var(--surface-hover)]"
              >
                <CrewEmblem crew={crew} size={18} />
                <span className="flex-1 truncate text-[var(--ink)]">{crew.name}</span>
                {selected ? <Check className="h-3.5 w-3.5 text-[var(--accent-ink)]" /> : null}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
