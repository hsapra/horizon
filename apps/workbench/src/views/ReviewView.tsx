import type { Crew, InboxItem, InboxResolutionInput, MetaProposal, OrgMember } from "@horizon/core";
import { ArrowUpRight, Inbox, Search } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "../components/Button";
import { DiffReview, parseDiff } from "../components/DiffReview";
import { ExpandableText } from "../components/ExpandableText";
import { LiveSpinner } from "../components/LiveSpinner";

type Filter = "open" | "approvals" | "questions" | "cleared";
type AssigneeFilter = "all" | "mine";

export interface InboxResolveResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly executedSummary?: string;
}

const FILTERS: readonly { readonly id: Filter; readonly label: string }[] = [
  { id: "open", label: "Open" },
  { id: "approvals", label: "Approvals" },
  { id: "questions", label: "Questions" },
  { id: "cleared", label: "Cleared" },
];

const URL_SPLIT_RE = /(https?:\/\/[^\s)<>]+)/g;

function renderTextWithLinks(text: string) {
  const parts = text.split(URL_SPLIT_RE);
  return parts.map((part, idx) =>
    /^https?:\/\//.test(part) ? (
      <a
        // biome-ignore lint/suspicious/noArrayIndexKey: deterministic tokenized parts of a static string
        key={idx}
        href={part}
        target="_blank"
        rel="noopener noreferrer"
        className="text-[var(--ink)] underline underline-offset-2 hover:text-[var(--accent)]"
      >
        {part}
      </a>
    ) : (
      part
    ),
  );
}

function matchesCategory(item: InboxItem, filter: Filter): boolean {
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

function matchesAssignee(
  item: InboxItem,
  assigneeFilter: AssigneeFilter,
  activeUserName?: string,
  activeUserTeams?: readonly string[],
): boolean {
  if (assigneeFilter === "all") {
    return true;
  }
  const assigned = item.assignedTo.trim().toLowerCase();
  const role = item.assignedRole.trim().toLowerCase();
  const nameLower = activeUserName?.trim().toLowerCase();
  if (nameLower && (assigned === nameLower || assigned.includes(nameLower))) {
    return true;
  }
  for (const team of activeUserTeams ?? []) {
    const t = team.trim().toLowerCase();
    if (t && (assigned.includes(t) || role.includes(t))) {
      return true;
    }
  }
  return false;
}

function matchesQuery(item: InboxItem, needle: string): boolean {
  if (!needle) {
    return true;
  }
  return (
    item.title.toLowerCase().includes(needle) ||
    item.crewName.toLowerCase().includes(needle) ||
    item.summary.toLowerCase().includes(needle) ||
    item.contextEntity.toLowerCase().includes(needle) ||
    item.assignedTo.toLowerCase().includes(needle)
  );
}

interface ReviewViewProps {
  readonly items: readonly InboxItem[];
  readonly proposals: readonly MetaProposal[];
  readonly crews?: readonly Crew[];
  readonly members?: readonly OrgMember[];
  readonly selectedId: string | null;
  readonly activeUserId?: string;
  readonly activeUserName?: string;
  readonly activeUserTeams?: readonly string[];
  readonly onSelect: (itemId: string) => void;
  readonly onOpenCrew?: (crewId: string) => void;
  readonly onResolve: (input: InboxResolutionInput) => Promise<InboxResolveResult>;
}

export function ReviewView({
  items,
  proposals,
  crews = [],
  members = [],
  selectedId,
  activeUserId,
  activeUserName,
  activeUserTeams,
  onSelect,
  onOpenCrew,
  onResolve,
}: ReviewViewProps) {
  const [filter, setFilter] = useState<Filter>("open");
  const [assigneeFilter, setAssigneeFilter] = useState<AssigneeFilter>("all");
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const scopedItems = items.filter(
    (i) =>
      matchesAssignee(i, assigneeFilter, activeUserName, activeUserTeams) &&
      matchesQuery(i, needle),
  );
  const visible = scopedItems.filter((i) => matchesCategory(i, filter));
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

  async function resolve(input: InboxResolutionInput): Promise<InboxResolveResult> {
    const next = visible[index + 1] ?? visible[index - 1];
    const result = await onResolve(input);
    if (result.ok && next) {
      onSelect(next.id);
    }
    return result;
  }

  function skip() {
    const next = visible[index + 1] ?? visible[0];
    if (next) {
      onSelect(next.id);
    }
  }

  return (
    <div className="flex flex-col md:h-[calc(100vh-48px)] md:min-h-[520px] md:flex-row">
      <section
        aria-label="Messages"
        className="glass-pane-list flex max-h-[38vh] w-full shrink-0 flex-col border-b border-[var(--border-chrome)] md:max-h-none md:w-[360px] md:border-r md:border-b-0"
      >
        <div className="flex items-center justify-between gap-2 px-4 pt-4">
          <h1 className="text-[15px] font-semibold">Inbox</h1>
          <div className="flex items-center gap-2">
            {activeUserName ? (
              <fieldset
                aria-label="Assignee filter"
                className="m-0 inline-flex rounded-[6px] border border-[var(--border)] p-0.5 text-[11.5px]"
              >
                <button
                  type="button"
                  aria-pressed={assigneeFilter === "all"}
                  onClick={() => setAssigneeFilter("all")}
                  className={`rounded-[4px] px-2 py-0.5 transition-colors duration-150 ${
                    assigneeFilter === "all"
                      ? "bg-[var(--accent-soft)] font-medium text-[var(--ink)]"
                      : "text-[var(--muted)] hover:text-[var(--ink)]"
                  }`}
                >
                  All
                </button>
                <button
                  type="button"
                  aria-pressed={assigneeFilter === "mine"}
                  onClick={() => setAssigneeFilter("mine")}
                  className={`rounded-[4px] px-2 py-0.5 transition-colors duration-150 ${
                    assigneeFilter === "mine"
                      ? "bg-[var(--accent-soft)] font-medium text-[var(--ink)]"
                      : "text-[var(--muted)] hover:text-[var(--ink)]"
                  }`}
                >
                  Mine
                </button>
              </fieldset>
            ) : null}
            <span className="text-[11.5px] text-[var(--muted)]">
              <kbd className="font-mono-code">j</kbd>/<kbd className="font-mono-code">k</kbd>
            </span>
          </div>
        </div>
        <div className="px-4 pt-2.5">
          <label className="glass-panel-strong flex h-7 items-center gap-2 rounded-[7px] border border-[var(--border-chrome)] px-2.5 text-[12.5px] focus-within:border-[var(--accent)]">
            <Search aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--muted)]" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter messages"
              aria-label="Filter inbox messages"
              className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-[var(--muted)]"
            />
          </label>
        </div>
        <div
          role="tablist"
          aria-label="Filter messages"
          className="flex gap-4 overflow-x-auto border-b border-[var(--border)] px-4 pt-3"
        >
          {FILTERS.map((f) => (
            <button
              key={f.id}
              type="button"
              role="tab"
              aria-selected={filter === f.id}
              onClick={() => setFilter(f.id)}
              className={`-mb-px shrink-0 border-b-[1.5px] pb-2 text-[12.5px] whitespace-nowrap transition-[color,border-color] duration-150 ${
                filter === f.id
                  ? "border-[var(--accent)] font-medium text-[var(--ink)]"
                  : "border-transparent text-[var(--muted)] hover:text-[var(--ink)]"
              }`}
            >
              {f.label}
              <span className="tabular-nums ml-1 font-normal text-[var(--muted)]">
                {scopedItems.filter((i) => matchesCategory(i, f.id)).length}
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

      <section aria-label="Message" className="min-w-0 flex-1 overflow-y-auto px-4 py-4">
        {current ? (
          (() => {
            const currentCrew = crews.find((c) => c.id === current.crewId);
            const crewOwner = currentCrew?.ownerId
              ? members.find((m) => m.id === currentCrew.ownerId)
              : undefined;
            const canResolve =
              !currentCrew ||
              !activeUserId ||
              Boolean(currentCrew.ownerId && currentCrew.ownerId === activeUserId);
            return (
              <Message
                key={current.id}
                item={current}
                patch={
                  current.category === "meta_proposal"
                    ? (proposals.find((p) => p.id === current.proposalId) ??
                      proposals.find((p) => current.contextEntity.includes(p.targetPath)))
                    : undefined
                }
                canResolve={canResolve}
                {...(crewOwner ? { ownerName: crewOwner.name } : {})}
                onOpenCrew={onOpenCrew}
                onResolve={resolve}
                onSkip={skip}
              />
            );
          })()
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-1.5 text-center">
            <Inbox aria-hidden="true" className="h-5 w-5 text-[var(--muted)]" strokeWidth={1.75} />
            <p className="text-[14px] font-medium text-[var(--ink)]">
              {needle || assigneeFilter === "mine" ? "No matching messages" : "Inbox zero"}
            </p>
            <p className="text-[13px] text-[var(--muted)]">
              {needle || assigneeFilter === "mine"
                ? "Try clearing your filter or switching to All."
                : "Crews are running cleanly."}
            </p>
          </div>
        )}
      </section>
    </div>
  );
}

function Message({
  item,
  patch,
  canResolve = true,
  ownerName,
  onOpenCrew,
  onResolve,
  onSkip,
}: {
  readonly item: InboxItem;
  readonly patch: MetaProposal | undefined;
  readonly canResolve?: boolean;
  readonly ownerName?: string;
  readonly onOpenCrew?: (crewId: string) => void;
  readonly onResolve: (input: InboxResolutionInput) => Promise<InboxResolveResult>;
  readonly onSkip: () => void;
}) {
  const question = item.category === "known_unknown";
  const [reply, setReply] = useState(question ? "" : item.proposedAction);
  const [saveRule, setSaveRule] = useState(question);
  const [submitting, setSubmitting] = useState<"approve" | "reject" | null>(null);
  const [resolveError, setResolveError] = useState<string | null>(null);
  const edited = !question && reply.trim() !== item.proposedAction;

  async function send(declined: boolean) {
    if (submitting) {
      return;
    }
    if (!declined && question && !reply.trim()) {
      return;
    }
    setResolveError(null);
    setSubmitting(declined ? "reject" : "approve");
    const text = reply.trim();
    const note = declined
      ? `Declined${text && text !== item.proposedAction ? `: ${text}` : ""}`
      : question
        ? text
        : edited
          ? `Approved with edits: ${text}`
          : `Approved: ${item.proposedAction}`;
    try {
      const result = await onResolve({
        itemId: item.id,
        decision: declined ? "reject" : "approve",
        resolutionNote: note,
        crystallizeToMemory: saveRule,
        addToEvalSuite: saveRule,
      });
      if (!result.ok) {
        setResolveError(result.error ?? "Couldn't complete this action. Check details and retry.");
      }
    } finally {
      setSubmitting(null);
    }
  }

  return (
    <article className="glass-sheet mx-auto max-w-[720px] px-4 pt-5 pb-8 sm:px-8 sm:pt-7 sm:pb-10">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <h2 className="min-w-0 flex-1 text-[19px] font-semibold tracking-[-0.01em] text-[var(--ink)]">
          {item.title}
        </h2>
        {onOpenCrew ? (
          <button
            type="button"
            onClick={() => onOpenCrew(item.crewId)}
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-[7px] border border-[var(--border)] px-2.5 text-[12px] text-[var(--ink-secondary)] transition-colors duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
          >
            Open crew
            <ArrowUpRight aria-hidden="true" className="h-3.5 w-3.5" />
          </button>
        ) : null}
      </div>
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
            renderContent={renderTextWithLinks}
            maxLines={4}
            className="text-[var(--ink-secondary)]"
          />
        </div>
      ) : !canResolve ? (
        <div className="mt-8 border-t border-[var(--border)] pt-4 text-[13px] leading-[1.55] text-[var(--muted)]">
          {ownerName
            ? `Owned by ${ownerName}. Only the crew owner can approve or decline this item.`
            : "This crew has no owner assigned. Assign an owner before resolving Inbox items."}
        </div>
      ) : (
        <form
          className="mt-8 border-t border-[var(--border)] pt-5"
          onSubmit={(e) => {
            e.preventDefault();
            void send(false);
          }}
        >
          <label className="block">
            <span className="sr-only">{question ? "Your answer" : "Reply or edit the action"}</span>
            <textarea
              value={reply}
              disabled={submitting !== null}
              onChange={(e) => setReply(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  void send(false);
                }
              }}
              rows={4}
              placeholder={
                question
                  ? "Answer in plain English. The crew follows it from now on."
                  : "Edit what the crew should do"
              }
              className="w-full resize-y rounded-[10px] border border-[var(--border)] bg-[var(--surface-panel-strong)] px-3 py-2.5 text-[14px] leading-[1.55] outline-none transition-[border-color] duration-150 placeholder:text-[var(--faint)] focus:border-[var(--accent)] disabled:opacity-60"
            />
          </label>
          {resolveError ? (
            <p role="alert" className="mt-3 text-[13px] text-[var(--danger)]">
              {resolveError}
            </p>
          ) : null}
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <label className="mr-auto flex cursor-pointer items-center gap-2 text-[13px] text-[var(--ink-secondary)]">
              <input
                type="checkbox"
                checked={saveRule}
                disabled={submitting !== null}
                onChange={(e) => setSaveRule(e.target.checked)}
                className="h-3.5 w-3.5 accent-[var(--accent)]"
              />
              Save as guardrail / playbook rule
            </label>
            <Button variant="ghost" disabled={submitting !== null} onClick={onSkip}>
              Skip
            </Button>
            <Button disabled={submitting !== null} onClick={() => void send(true)}>
              {submitting === "reject" ? (
                <span className="inline-flex items-center gap-1.5">
                  <LiveSpinner size={12} />
                  Saving…
                </span>
              ) : (
                "Decline"
              )}
            </Button>
            <Button
              variant="primary"
              type="submit"
              disabled={submitting !== null || (question && !reply.trim())}
            >
              {submitting === "approve" ? (
                <span className="inline-flex items-center gap-1.5">
                  <LiveSpinner size={12} />
                  {question ? "Saving…" : "Executing…"}
                </span>
              ) : question ? (
                "Send reply"
              ) : (
                "Approve & send"
              )}
            </Button>
          </div>
          <p className="mt-2 text-right text-[11.5px] text-[var(--muted)]">
            Press <kbd className="font-mono-code">⌘Enter</kbd> to send
          </p>
        </form>
      )}
    </article>
  );
}
