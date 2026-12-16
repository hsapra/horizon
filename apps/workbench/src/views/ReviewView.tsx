import type { InboxItem, InboxResolutionInput, MetaProposal } from "@horizon/core";
import { Inbox } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "../components/Button";
import { DiffReview, parseDiff } from "../components/DiffReview";
import { ExpandableText } from "../components/ExpandableText";

type Filter = "open" | "approvals" | "questions" | "cleared";

const FILTERS: readonly { readonly id: Filter; readonly label: string }[] = [
  { id: "open", label: "Open" },
  { id: "approvals", label: "Approvals" },
  { id: "questions", label: "Questions" },
  { id: "cleared", label: "Cleared" },
];

function matches(item: InboxItem, filter: Filter): boolean {
  if (filter === "cleared") {
    return item.status === "resolved";
  }
  if (item.status !== "open") {
    return false;
  }
  if (filter === "approvals") {
    return item.category === "approval" || item.category === "meta_proposal";
  }
  return filter === "questions" ? item.category === "known_unknown" : true;
}

interface ReviewViewProps {
  readonly items: readonly InboxItem[];
  readonly proposals: readonly MetaProposal[];
  readonly selectedId: string | null;
  readonly onSelect: (itemId: string) => void;
  readonly onResolve: (input: InboxResolutionInput) => void;
}

export function ReviewView({ items, proposals, selectedId, onSelect, onResolve }: ReviewViewProps) {
  const [filter, setFilter] = useState<Filter>("open");
  const visible = items.filter((i) => matches(i, filter));
  const current = visible.find((i) => i.id === selectedId) ?? visible[0];
  const index = current ? visible.indexOf(current) : -1;

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      const target = event.target as HTMLElement;
      if (target.closest("input, textarea, select") || event.metaKey || event.ctrlKey) {
        return;
      }
      const down = event.key === "j" || event.key === "ArrowDown";
      const up = event.key === "k" || event.key === "ArrowUp";
      const next = down ? visible[index + 1] : up ? visible[index - 1] : undefined;
      if (next) {
        event.preventDefault();
        onSelect(next.id);
      }
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [visible, index, onSelect]);

  function resolve(input: InboxResolutionInput) {
    const next = visible[index + 1] ?? visible[index - 1];
    onResolve(input);
    if (next) {
      onSelect(next.id);
    }
  }

  function skip() {
    const next = visible[index + 1] ?? visible[0];
    if (next) {
      onSelect(next.id);
    }
  }

  return (
    <div className="flex h-[calc(100vh-44px)] min-h-[520px]">
      <section
        aria-label="Messages"
        className="flex w-[360px] shrink-0 flex-col border-r border-[var(--border)]"
      >
        <div className="flex items-center justify-between px-4 pt-4">
          <h1 className="text-[15px] font-semibold">Inbox</h1>
          <span className="text-[11.5px] text-[var(--muted)]">
            <kbd className="font-mono-code">j</kbd> / <kbd className="font-mono-code">k</kbd> to
            move
          </span>
        </div>
        <div
          role="tablist"
          aria-label="Filter messages"
          className="flex gap-4 border-b border-[var(--border)] px-4 pt-3"
        >
          {FILTERS.map((f) => (
            <button
              key={f.id}
              type="button"
              role="tab"
              aria-selected={filter === f.id}
              onClick={() => setFilter(f.id)}
              className={`-mb-px border-b-[1.5px] pb-2 text-[12.5px] transition-[color,border-color] duration-150 ${
                filter === f.id
                  ? "border-[var(--accent)] font-medium text-[var(--ink)]"
                  : "border-transparent text-[var(--muted)] hover:text-[var(--ink)]"
              }`}
            >
              {f.label}
              <span className="tabular-nums ml-1 font-normal text-[var(--muted)]">
                {items.filter((i) => matches(i, f.id)).length}
              </span>
            </button>
          ))}
        </div>
        <ul className="min-h-0 flex-1 divide-y divide-[var(--border)] overflow-y-auto">
          {visible.map((item) => {
            const active = item.id === current?.id;
            return (
              <li key={item.id}>
                <button
                  type="button"
                  aria-current={active ? "true" : undefined}
                  onClick={() => onSelect(item.id)}
                  className={`flex w-full gap-2.5 px-4 py-3 text-left transition-colors duration-150 ${
                    active ? "bg-[var(--accent-soft)]" : "hover:bg-[var(--surface-hover)]"
                  }`}
                >
                  <span
                    className={`mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full ${item.status === "open" ? "bg-[var(--accent)]" : ""}`}
                  >
                    {item.status === "open" ? <span className="sr-only">Unread</span> : null}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-baseline justify-between gap-2">
                      <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-[var(--ink)]">
                        {item.crewName}
                      </span>
                      <span className="tabular-nums shrink-0 text-[11.5px] text-[var(--muted)]">
                        {item.createdAt.replace(" ago", "")}
                      </span>
                    </span>
                    <span
                      title={item.title}
                      className="mt-0.5 line-clamp-2 break-words text-[13px] leading-[1.4] text-[var(--ink)]"
                    >
                      {item.title}
                    </span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      </section>

      <section aria-label="Message" className="min-w-0 flex-1 overflow-y-auto">
        {current ? (
          <Message
            key={current.id}
            item={current}
            patch={
              current.category === "meta_proposal"
                ? (proposals.find((p) => p.id === current.proposalId) ??
                  proposals.find((p) => current.contextEntity.includes(p.targetPath)))
                : undefined
            }
            onResolve={resolve}
            onSkip={skip}
          />
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-1.5 text-center">
            <Inbox aria-hidden="true" className="h-5 w-5 text-[var(--muted)]" strokeWidth={1.75} />
            <p className="text-[14px] font-medium text-[var(--ink)]">Inbox zero</p>
            <p className="text-[13px] text-[var(--muted)]">Crews are running cleanly.</p>
          </div>
        )}
      </section>
    </div>
  );
}

function Message({
  item,
  patch,
  onResolve,
  onSkip,
}: {
  readonly item: InboxItem;
  readonly patch: MetaProposal | undefined;
  readonly onResolve: (input: InboxResolutionInput) => void;
  readonly onSkip: () => void;
}) {
  const question = item.category === "known_unknown";
  const [reply, setReply] = useState(question ? "" : item.proposedAction);
  const [saveRule, setSaveRule] = useState(true);
  const edited = !question && reply.trim() !== item.proposedAction;

  function send(declined: boolean) {
    const text = reply.trim();
    const note = declined
      ? `Declined${text && text !== item.proposedAction ? `: ${text}` : ""}`
      : question
        ? text
        : edited
          ? `Approved with edits: ${text}`
          : `Approved: ${item.proposedAction}`;
    onResolve({
      itemId: item.id,
      decision: declined ? "reject" : "approve",
      resolutionNote: note,
      crystallizeToMemory: saveRule,
      addToEvalSuite: saveRule,
    });
  }

  return (
    <article className="mx-auto max-w-[720px] px-8 pt-7 pb-10">
      <h2 className="text-[19px] font-semibold tracking-[-0.01em] text-[var(--ink)]">
        {item.title}
      </h2>
      <p className="mt-2 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[12.5px] text-[var(--muted)]">
        <span>
          From <span className="text-[var(--ink)]">{item.crewName}</span>
        </span>
        <span aria-hidden="true">·</span>
        <span>
          To <span className="text-[var(--ink)]">{item.assignedTo}</span>, {item.assignedRole}
        </span>
        <span aria-hidden="true">·</span>
        <span className="tabular-nums">{item.createdAt}</span>
      </p>
      {item.pausedBy ? (
        <div className="mt-2 flex flex-wrap items-baseline gap-x-1.5 text-[12.5px] leading-[1.5] text-[var(--muted)]">
          <span className="shrink-0">Paused by guardrail</span>
          <div className="min-w-0 flex-1">
            <ExpandableText text={item.pausedBy} maxLines={3} className="text-[var(--ink)]" />
          </div>
        </div>
      ) : null}

      <div className="mt-6 space-y-4 text-[14px] leading-[1.6] text-[var(--ink)]">
        {item.summary
          .split(/\n{2,}/)
          .filter((p) => p.trim().length > 0)
          .map((paragraph, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: static ordered paragraphs in a message
            <p key={i} className="whitespace-pre-line">
              {paragraph}
            </p>
          ))}
        {!patch && item.previewDiff ? (
          <DiffReview title={item.previewDiff.title} lines={parseDiff(item.previewDiff.content)} />
        ) : null}
        {patch ? (
          <div className="space-y-2">
            <DiffReview title={patch.targetPath} lines={parseDiff(patch.diffPreview)} />
            {patch.replayVerdict ? (
              <p className="tabular-nums text-[12px] text-[var(--muted)]">
                Replay ({patch.replayVerdict.runsPerCase} trials per case):{" "}
                {Math.round(patch.replayVerdict.targetPassRate * 100)}% target pass ·{" "}
                {Math.round(patch.replayVerdict.guardPassRate * 100)}% past checks held (baseline{" "}
                {Math.round(patch.replayVerdict.controlGuardPassRate * 100)}%)
                {patch.replayVerdict.holdout
                  ? ` · ${Math.round(patch.replayVerdict.holdout.fieldAccuracy * 100)}% mock accuracy`
                  : ""}
                {patch.replayVerdict.inferredFieldRatio > 0
                  ? ` · ${Math.round(patch.replayVerdict.inferredFieldRatio * 100)}% estimated fields`
                  : ""}
              </p>
            ) : null}
          </div>
        ) : null}
      </div>

      {item.status === "resolved" ? (
        <div className="mt-8 border-t border-[var(--border)] pt-4 text-[13px] leading-[1.55] text-[var(--ink-secondary)]">
          <ExpandableText
            text={`Cleared · ${item.resolutionNote ?? "Resolved"}`}
            maxLines={4}
            className="text-[var(--ink-secondary)]"
          />
        </div>
      ) : (
        <form
          className="mt-8 border-t border-[var(--border)] pt-5"
          onSubmit={(e) => {
            e.preventDefault();
            send(false);
          }}
        >
          <label className="block">
            <span className="sr-only">{question ? "Your answer" : "Reply or edit the action"}</span>
            <textarea
              value={reply}
              onChange={(e) => setReply(e.target.value)}
              rows={4}
              placeholder={
                question
                  ? "Answer in plain English. The crew follows it from now on."
                  : "Edit what the crew should do"
              }
              className="w-full resize-y rounded-[10px] border border-[var(--border)] px-3 py-2.5 text-[14px] leading-[1.55] outline-none transition-[border-color] duration-150 placeholder:text-[var(--faint)] focus:border-[var(--accent)]"
            />
          </label>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <label className="mr-auto flex cursor-pointer items-center gap-2 text-[13px] text-[var(--ink-secondary)]">
              <input
                type="checkbox"
                checked={saveRule}
                onChange={(e) => setSaveRule(e.target.checked)}
                className="h-3.5 w-3.5 accent-[var(--accent)]"
              />
              Save as guardrail / playbook rule
            </label>
            <Button variant="ghost" onClick={onSkip}>
              Skip
            </Button>
            <Button onClick={() => send(true)}>Decline</Button>
            <Button variant="primary" type="submit" disabled={question && !reply.trim()}>
              {question ? "Send reply" : "Approve & send"}
            </Button>
          </div>
        </form>
      )}
    </article>
  );
}
