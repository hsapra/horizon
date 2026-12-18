import type { Crew, OrgMember, SessionThread } from "@horizon/core";
import { ArrowUp, Lock, Users } from "lucide-react";
import { type ReactNode, useState } from "react";
import { LiveSpinner } from "../components/LiveSpinner";

const STARTER_PROMPTS: readonly string[] = [
  "Where are you right now?",
  "What's blocked or waiting on me?",
  "Summarize recent findings & PRs",
];

const URL_RE = /(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g;

function renderLinkedParagraph(text: string): readonly ReactNode[] {
  const parts = text.split(URL_RE);
  return parts.map((part, idx) => {
    if (part.startsWith("http://") || part.startsWith("https://")) {
      return (
        <a
          key={`${idx}-${part}`}
          href={part}
          target="_blank"
          rel="noreferrer"
          className="underline decoration-[var(--border-strong)] underline-offset-2 transition-colors duration-150 hover:decoration-[var(--ink)]"
        >
          {part}
        </a>
      );
    }
    return part;
  });
}

function RichMessageBody({ text }: { readonly text: string }) {
  const paragraphs = text
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (paragraphs.length === 0) {
    return null;
  }
  return (
    <div className="mt-1 space-y-2.5 text-[14px] leading-[1.6] text-[var(--ink)]">
      {paragraphs.map((para, idx) => (
        <p key={`${idx}-${para.slice(0, 24)}`} className="whitespace-pre-wrap">
          {renderLinkedParagraph(para)}
        </p>
      ))}
    </div>
  );
}

interface ThreadViewProps {
  readonly thread: SessionThread;
  readonly crew: Crew | undefined;
  readonly owner: OrgMember | undefined;
  readonly canSteer?: boolean;
  readonly runningLabel?: string;
  readonly pending?: boolean;
  readonly appliedNudges?: Readonly<Record<string, string>>;
  readonly onSend: (text: string, options?: { readonly steer?: boolean }) => void | Promise<void>;
}

export function ThreadView({
  thread,
  crew,
  owner,
  canSteer = true,
  runningLabel,
  pending = false,
  appliedNudges,
  onSend,
}: ThreadViewProps) {
  const [draft, setDraft] = useState("");
  const [steerNext, setSteerNext] = useState(false);
  const personal = thread.scope === "personal";

  function sendText(raw: string, steerFlag = steerNext) {
    const clean = raw.trim();
    if (!clean || pending) {
      return;
    }
    setDraft("");
    setSteerNext(false);
    void onSend(clean, canSteer && steerFlag ? { steer: true } : undefined);
  }

  return (
    <div className="mx-auto flex min-h-[calc(100vh-48px)] w-full max-w-[720px] flex-col px-8 pt-8 pb-6">
      <div className="flex items-center justify-between gap-3 border-b border-[var(--border-subtle)] pb-3 text-[12px] text-[var(--muted)]">
        <div className="flex min-w-0 shrink-0 items-center gap-1.5">
          {personal ? (
            <Lock aria-hidden="true" className="h-3 w-3 shrink-0" strokeWidth={1.75} />
          ) : (
            <Users aria-hidden="true" className="h-3 w-3 shrink-0" strokeWidth={1.75} />
          )}
          <span className="truncate">
            {personal
              ? `Personal thread · visible only to ${owner?.name ?? "the owner"}`
              : `Shared with ${crew?.name ?? "this crew"}`}
          </span>
        </div>
        {runningLabel ? (
          <div
            title={runningLabel}
            className="flex min-w-0 max-w-[340px] items-center gap-1.5 text-[12px] text-[var(--ink-secondary)]"
          >
            <LiveSpinner />
            <span className="min-w-0 truncate">{runningLabel}</span>
          </div>
        ) : null}
      </div>

      <ol className="mt-6 flex-1 space-y-5">
        {thread.messages.map((m) =>
          m.author === "user" ? (
            <li key={m.id} className="flex flex-col items-end">
              <div className="glass-panel-strong max-w-[85%] rounded-[12px] border border-[var(--border-chrome)] px-3.5 py-2 text-[14px] leading-[1.55] whitespace-pre-wrap text-[var(--ink)]">
                {m.text}
              </div>
              <div className="tabular-nums mt-1 text-[11.5px] text-[var(--muted)]">
                {m.authorName} · {m.at}
              </div>
            </li>
          ) : (
            <li key={m.id} className="glass-sheet">
              <div className="tabular-nums text-[11.5px] text-[var(--muted)]">
                {m.authorName} · {m.at}
              </div>
              <RichMessageBody text={m.text} />
              {appliedNudges?.[m.id] ? (
                <div className="mt-2 inline-flex max-w-full items-start gap-1.5 rounded-[12px] border border-[var(--border)] px-2.5 py-1 text-[12px] leading-snug text-[var(--ink-secondary)]">
                  <span className="break-words">Live steering applied: {appliedNudges[m.id]}</span>
                </div>
              ) : null}
            </li>
          ),
        )}
        {pending ? (
          <li className="flex items-center gap-2 text-[13px] text-[var(--muted)]">
            <LiveSpinner />
            <span>Checking live run…</span>
          </li>
        ) : null}
        {thread.messages.length === 0 && !pending ? (
          <li className="space-y-4">
            <p className="text-[13.5px] text-[var(--muted)]">
              Ask {crew?.name ?? "this crew"} about its current step, active workers, blockers, or
              recent findings — replies arrive without pausing the run.
            </p>
            <div className="flex flex-wrap gap-2">
              {STARTER_PROMPTS.map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  onClick={() => sendText(prompt, false)}
                  className="glass-panel rounded-full border border-[var(--border-chrome)] px-3 py-1.5 text-[12.5px] text-[var(--ink-secondary)] transition-colors duration-150 hover:border-[var(--border-strong)] hover:bg-[var(--surface-panel-strong)] hover:text-[var(--ink)]"
                >
                  {prompt}
                </button>
              ))}
            </div>
          </li>
        ) : null}
      </ol>

      <div className="sticky bottom-6 mt-8 pt-2">
        <form
          className="glass-panel-strong flex items-end gap-2 rounded-[12px] border border-[var(--border-chrome)] p-2 pl-3.5 transition-[border-color] duration-150 focus-within:border-[var(--accent)]"
          onSubmit={(e) => {
            e.preventDefault();
            sendText(draft);
          }}
        >
          <label className="min-w-0 flex-1">
            <span className="sr-only">Message</span>
            <textarea
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  sendText(draft);
                }
              }}
              rows={1}
              disabled={pending}
              placeholder={`Ask ${crew?.name ?? "the crew"} anything about its live progress…`}
              className="max-h-40 w-full resize-none bg-transparent py-1 text-[14px] outline-none placeholder:text-[var(--faint)] disabled:opacity-50"
            />
          </label>
          <button
            type="submit"
            aria-label="Send message"
            disabled={!draft.trim() || pending}
            className="pressable flex h-7 w-7 shrink-0 items-center justify-center rounded-[7px] bg-[var(--primary)] text-[var(--on-primary)] disabled:opacity-25"
          >
            <ArrowUp className="h-3.5 w-3.5" />
          </button>
        </form>
        <div className="mt-2 flex items-center justify-between px-1 text-[12px] text-[var(--muted)]">
          {canSteer ? (
            <label className="inline-flex cursor-pointer items-center gap-1.5 select-none">
              <input
                type="checkbox"
                checked={steerNext}
                onChange={(e) => setSteerNext(e.target.checked)}
                disabled={pending}
                className="h-3.5 w-3.5 accent-[var(--accent)]"
              />
              <span>Also steer running crew on next turn</span>
            </label>
          ) : (
            <span>Read-only ask thread</span>
          )}
          <span>Replies from live run &amp; memory</span>
        </div>
      </div>
    </div>
  );
}
