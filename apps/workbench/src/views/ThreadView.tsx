import type { Crew, OrgMember, SessionThread } from "@horizon/core";
import { ArrowUp, Lock, Users } from "lucide-react";
import { useState } from "react";

interface ThreadViewProps {
  readonly thread: SessionThread;
  readonly crew: Crew | undefined;
  readonly owner: OrgMember | undefined;
  readonly onSend: (text: string) => void;
}

export function ThreadView({ thread, crew, owner, onSend }: ThreadViewProps) {
  const [draft, setDraft] = useState("");
  const personal = thread.scope === "personal";

  function send() {
    if (!draft.trim()) {
      return;
    }
    onSend(draft);
    setDraft("");
  }

  return (
    <div className="mx-auto flex min-h-[calc(100vh-44px)] w-full max-w-[720px] flex-col px-8 pt-8 pb-6">
      <div className="flex items-center gap-1.5 text-[12px] text-[var(--muted)]">
        {personal ? (
          <Lock aria-hidden="true" className="h-3 w-3" strokeWidth={1.75} />
        ) : (
          <Users aria-hidden="true" className="h-3 w-3" strokeWidth={1.75} />
        )}
        {personal
          ? `Personal sub-session · visible only to ${owner?.name ?? "the owner"}`
          : `Shared with ${crew?.name ?? "this crew"}`}
      </div>

      <ol className="mt-6 flex-1 space-y-5">
        {thread.messages.map((m) =>
          m.author === "user" ? (
            <li key={m.id} className="flex flex-col items-end">
              <div className="max-w-[85%] rounded-[12px] bg-[var(--surface-hover)] px-3.5 py-2 text-[14px] leading-[1.55] text-[var(--ink)]">
                {m.text}
              </div>
              <div className="mt-1 text-[11.5px] text-[var(--muted)]">
                {m.authorName} · {m.at}
              </div>
            </li>
          ) : (
            <li key={m.id}>
              <div className="text-[11.5px] text-[var(--muted)]">
                {m.authorName} · {m.at}
              </div>
              <p className="mt-1 text-[14px] leading-[1.6] text-[var(--ink)]">{m.text}</p>
            </li>
          ),
        )}
        {thread.messages.length === 0 ? (
          <li className="text-[13px] text-[var(--muted)]">
            {crew?.name ?? "The crew"} answers from the record
            {personal ? " and your personal connectors" : ""}.
          </li>
        ) : null}
      </ol>

      <form
        className="sticky bottom-6 mt-8 flex items-end gap-2 rounded-[12px] border border-[var(--border-strong)] bg-[var(--bg)] p-2 pl-3.5 transition-[border-color] duration-150 focus-within:border-[var(--ink-secondary)]"
        onSubmit={(e) => {
          e.preventDefault();
          send();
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
                send();
              }
            }}
            rows={1}
            placeholder={`Reply to ${crew?.name ?? "the crew"}`}
            className="max-h-40 w-full resize-none bg-transparent py-1 text-[14px] outline-none placeholder:text-[var(--faint)]"
          />
        </label>
        <button
          type="submit"
          aria-label="Send message"
          disabled={!draft.trim()}
          className="pressable flex h-7 w-7 shrink-0 items-center justify-center rounded-[7px] bg-[var(--primary)] text-[var(--on-primary)] disabled:opacity-25"
        >
          <ArrowUp className="h-3.5 w-3.5" />
        </button>
      </form>
    </div>
  );
}
