import type { HorizonWorkbenchState } from "@horizon/core";
import {
  AlertCircle,
  ArrowUpRight,
  Check,
  Compass,
  FileText,
  RotateCcw,
  Search,
  SlidersHorizontal,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type {
  ApiError,
  InviteRole,
  WorkspaceChatActionReceipt,
  WorkspaceChatAttachment,
  WorkspaceChatMode,
  WorkspaceChatReference,
} from "../../api/controlPlane";
import { HorizonLogo } from "../../components/HorizonLogo";
import { LiveSpinner } from "../../components/LiveSpinner";
import { ChatComposer } from "./ChatComposer";
import { ChatMarkdown } from "./ChatMarkdown";
import {
  COMMAND_CATEGORIES,
  type CommandCategoryId,
  buildCategorySuggestions,
} from "./chatSuggestions";

export interface CommandChatMessage {
  readonly id: string;
  readonly role: "user" | "assistant" | "error";
  readonly content: string;
  readonly at: string;
  readonly mode?: WorkspaceChatMode;
  readonly model?: string;
  readonly errorCode?: ApiError;
  readonly attachmentNames?: readonly string[];
  readonly executedActions?: readonly WorkspaceChatActionReceipt[];
  readonly references?: readonly WorkspaceChatReference[];
}

interface CommandChatViewProps {
  readonly state: HorizonWorkbenchState;
  readonly crewId: string | null;
  readonly activeUserId?: string;
  readonly activeUserRole?: InviteRole;
  readonly onCrewChange: (crewId: string | null) => void;
  readonly messages: readonly CommandChatMessage[];
  readonly pending: boolean;
  readonly offline: boolean;
  readonly onSend: (input: {
    readonly message: string;
    readonly crewId: string | null;
    readonly mode: WorkspaceChatMode;
    readonly attachments: readonly WorkspaceChatAttachment[];
  }) => Promise<void> | void;
  readonly onClearChat: () => void;
  readonly onNavigateHash: (hash: string) => void;
}

const MODE_LABEL: Record<WorkspaceChatMode, string> = {
  inspect: "Inspect",
  guide: "Guide",
  configure: "Configure",
};

function categoryIcon(id: CommandCategoryId) {
  if (id === "inspect") {
    return <Search aria-hidden="true" className="h-4 w-4" strokeWidth={1.75} />;
  }
  if (id === "steer") {
    return <Compass aria-hidden="true" className="h-4 w-4" strokeWidth={1.75} />;
  }
  return <SlidersHorizontal aria-hidden="true" className="h-4 w-4" strokeWidth={1.75} />;
}

export function CommandChatView(props: CommandChatViewProps) {
  const { state, crewId, onCrewChange, messages, pending, offline, onSend, onClearChat } = props;
  const [draft, setDraft] = useState("");
  const [mode, setMode] = useState<WorkspaceChatMode>("inspect");
  const [attachments, setAttachments] = useState<readonly WorkspaceChatAttachment[]>([]);
  const [selectedCategory, setSelectedCategory] = useState<CommandCategoryId>("inspect");
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const scrollEndRef = useRef<HTMLDivElement>(null);

  const scopedCrew = crewId ? state.crews.find((c) => c.id === crewId) : undefined;
  const scopedOwner = scopedCrew?.ownerId
    ? state.orgMembers.find((m) => m.id === scopedCrew.ownerId)
    : undefined;
  const canSteerScopedCrew =
    !scopedCrew ||
    !props.activeUserId ||
    Boolean(scopedCrew.ownerId && scopedCrew.ownerId === props.activeUserId);
  const isAdmin = props.activeUserRole === "admin";
  const runningCrewsCount = useMemo(() => {
    const ids = new Set(state.workingNow.map((w) => w.crewId));
    return ids.size;
  }, [state.workingNow]);
  const todaySpend = useMemo(() => {
    if (scopedCrew) {
      return scopedCrew.spentTodayUsd ?? 0;
    }
    return state.crews.reduce((sum, c) => sum + (c.spentTodayUsd ?? 0), 0);
  }, [state.crews, scopedCrew]);
  const openInboxCount = useMemo(
    () =>
      state.inbox.filter((i) => i.status === "open" && (!scopedCrew || i.crewId === scopedCrew.id))
        .length,
    [state.inbox, scopedCrew],
  );

  const suggestions = useMemo(
    () => buildCategorySuggestions(state, selectedCategory, crewId),
    [state, selectedCategory, crewId],
  );

  useEffect(() => {
    if (messages.length > 0 || pending) {
      scrollEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
    }
  }, [messages.length, pending]);

  function handleSubmit() {
    const clean = draft.trim();
    if (!clean || pending || offline) {
      return;
    }
    const filesToSend = attachments;
    setDraft("");
    setAttachments([]);
    void onSend({
      message: clean,
      crewId,
      mode,
      attachments: filesToSend,
    });
  }

  function applySuggestion(
    prompt: string,
    suggestedMode: WorkspaceChatMode,
    suggestedCrewId?: string | null,
  ) {
    setDraft(prompt);
    setMode(suggestedMode);
    if (suggestedCrewId !== undefined) {
      onCrewChange(suggestedCrewId);
    }
    window.requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
  }

  // Empty / Hero State
  if (messages.length === 0) {
    return (
      <div className="mx-auto flex min-h-[calc(100vh-48px)] w-full max-w-[740px] flex-col justify-center px-6 py-10">
        <div className="flex flex-col items-center text-center">
          <HorizonLogo size={56} variant="tile" />
          <h1 className="mt-4 text-[22px] font-semibold tracking-[-0.02em] text-[var(--ink)]">
            {scopedCrew
              ? canSteerScopedCrew
                ? `Ask or direct ${scopedCrew.name}`
                : `Ask about ${scopedCrew.name}`
              : "Ask or direct your workspace"}
          </h1>
          <div className="tabular-nums mt-2 flex flex-wrap items-center justify-center gap-x-2.5 gap-y-1 text-[12.5px] text-[var(--muted)]">
            <span>
              {scopedCrew
                ? scopedOwner
                  ? `Owner: ${scopedOwner.name}`
                  : "Unowned"
                : `${state.crews.length} ${state.crews.length === 1 ? "crew" : "crews"}`}
            </span>
            <span aria-hidden="true">·</span>
            <span className="inline-flex items-center gap-1.5">
              {runningCrewsCount > 0 ? (
                <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-[var(--live)]" />
              ) : null}
              {runningCrewsCount} running
            </span>
            <span aria-hidden="true">·</span>
            <span>${todaySpend.toFixed(2)} today</span>
            <span aria-hidden="true">·</span>
            <span className="inline-flex items-center gap-1.5">
              {openInboxCount > 0 ? (
                <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-[var(--accent)]" />
              ) : null}
              {openInboxCount} waiting in Inbox
            </span>
          </div>
        </div>

        <div className="mt-7">
          <ChatComposer
            value={draft}
            onChange={setDraft}
            onSubmit={handleSubmit}
            crews={state.crews}
            crewId={crewId}
            onCrewChange={onCrewChange}
            mode={mode}
            onModeChange={setMode}
            canSteerScopedCrew={canSteerScopedCrew}
            isAdmin={isAdmin}
            {...(scopedOwner ? { scopedOwnerName: scopedOwner.name } : {})}
            attachments={attachments}
            onAttachmentsChange={setAttachments}
            pending={pending}
            offline={offline}
            textareaRef={textareaRef}
          />
        </div>

        <section aria-label="Command categories" className="mt-5">
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            {COMMAND_CATEGORIES.map((cat) => {
              const active = selectedCategory === cat.id;
              return (
                <button
                  key={cat.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => {
                    setSelectedCategory(cat.id);
                    setMode(cat.defaultMode);
                  }}
                  className={`pressable flex flex-col items-start rounded-[11px] border p-3.5 text-left transition-[border-color,background-color] duration-150 ${
                    active
                      ? "glass-accent border-[var(--accent)]"
                      : "glass-panel border-[var(--border-chrome)] hover:border-[var(--border-strong)] hover:bg-[var(--surface-panel-strong)]"
                  }`}
                >
                  <span
                    className={active ? "text-[var(--accent-ink)]" : "text-[var(--ink-secondary)]"}
                  >
                    {categoryIcon(cat.id)}
                  </span>
                  <span className="mt-2 text-[13px] font-medium text-[var(--ink)]">
                    {cat.title}
                  </span>
                  <span className="mt-0.5 text-[12px] leading-[1.4] text-[var(--muted)]">
                    {cat.description}
                  </span>
                </button>
              );
            })}
          </div>

          {suggestions.length > 0 ? (
            <ul
              aria-label="Live suggestions"
              className="glass-list mt-4 divide-y divide-[var(--border-subtle)]"
            >
              {suggestions.map((item) => (
                <li key={item.id}>
                  <button
                    type="button"
                    onClick={() => applySuggestion(item.prompt, item.mode, item.crewId)}
                    className="group flex w-full items-center justify-between gap-4 py-2.5 px-1 text-left text-[13px] text-[var(--ink-secondary)] transition-colors duration-150 hover:text-[var(--ink)]"
                  >
                    <span className="min-w-0 flex-1 truncate">{item.label}</span>
                    <ArrowUpRight
                      aria-hidden="true"
                      className="h-3.5 w-3.5 shrink-0 text-[var(--muted)] transition-transform duration-150 group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-[var(--ink)]"
                    />
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      </div>
    );
  }

  // Active Thread State
  return (
    <div className="flex min-h-[calc(100vh-48px)] flex-col">
      <div className="mx-auto flex w-full max-w-[780px] items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-6 py-3">
        <div className="flex min-w-0 items-center gap-2 text-[13px]">
          <HorizonLogo size={20} />
          <span className="truncate font-medium text-[var(--ink)]">
            {scopedCrew ? scopedCrew.name : "Workspace Command Chat"}
          </span>
          {scopedCrew ? (
            <>
              <span className="text-[var(--muted)]">·</span>
              <span className="truncate text-[12.5px] text-[var(--muted)]">
                {scopedOwner ? `Owner: ${scopedOwner.name}` : "Unowned"}
              </span>
            </>
          ) : null}
          <span className="text-[var(--muted)]">·</span>
          <span className="text-[12.5px] text-[var(--muted)]">{MODE_LABEL[mode]}</span>
        </div>
        <button
          type="button"
          onClick={onClearChat}
          disabled={pending}
          className="pressable inline-flex h-7 items-center gap-1.5 rounded-[7px] px-2 text-[12px] text-[var(--ink-secondary)] transition-colors duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--ink)] disabled:opacity-40"
        >
          <RotateCcw aria-hidden="true" className="h-3.5 w-3.5" />
          New chat
        </button>
      </div>

      <div className="mx-auto w-full max-w-[780px] flex-1 space-y-6 px-6 py-6">
        {messages.map((msg) => {
          if (msg.role === "user") {
            return (
              <div key={msg.id} className="flex flex-col items-end gap-1.5">
                <div className="glass-panel-strong max-w-[85%] rounded-[12px] border border-[var(--border-chrome)] px-4 py-2.5 text-[13.5px] leading-[1.55] text-[var(--ink)]">
                  <p className="whitespace-pre-wrap break-words">{msg.content}</p>
                  {msg.attachmentNames && msg.attachmentNames.length > 0 ? (
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {msg.attachmentNames.map((name) => (
                        <span
                          key={name}
                          className="inline-flex items-center gap-1 rounded-[5px] border border-[var(--border-chrome)] bg-[var(--surface-subtle)] px-2 py-0.5 text-[11.5px] text-[var(--ink-secondary)]"
                        >
                          <FileText aria-hidden="true" className="h-3 w-3 text-[var(--muted)]" />
                          {name}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>
                <span className="tabular-nums text-[11.5px] text-[var(--muted)]">{msg.at}</span>
              </div>
            );
          }

          if (msg.role === "error") {
            return (
              <div key={msg.id} role="alert" className="glass-list py-3.5 text-[13px]">
                <div className="flex items-start gap-2.5">
                  <AlertCircle
                    aria-hidden="true"
                    className="mt-0.5 h-4 w-4 shrink-0 text-[var(--danger)]"
                  />
                  <div className="min-w-0 flex-1 space-y-2">
                    <p className="leading-[1.5] text-[var(--ink)]">{msg.content}</p>
                    {msg.references && msg.references.length > 0 ? (
                      <div className="flex flex-wrap gap-1.5">
                        {msg.references.map((ref) => (
                          <button
                            key={ref.route}
                            type="button"
                            onClick={() => props.onNavigateHash(ref.route)}
                            className="pressable inline-flex items-center gap-1 rounded-[7px] border border-[var(--border-chrome)] bg-[var(--surface-panel-strong)] px-2.5 py-1 text-[12px] font-medium text-[var(--ink)] transition-colors duration-150 hover:bg-[var(--surface-hover)]"
                          >
                            {ref.label}
                            <ArrowUpRight
                              aria-hidden="true"
                              className="h-3 w-3 text-[var(--muted)]"
                            />
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </div>
                </div>
              </div>
            );
          }

          return (
            <article key={msg.id} className="glass-sheet space-y-3">
              <ChatMarkdown content={msg.content} />

              {msg.executedActions && msg.executedActions.length > 0 ? (
                <ul
                  aria-label="Execution receipts"
                  className="divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)]"
                >
                  {msg.executedActions.map((receipt, i) => (
                    <li
                      key={`${msg.id}-act-${i}`}
                      className="flex items-start justify-between gap-3 py-2 text-[12.5px]"
                    >
                      <div className="flex min-w-0 items-start gap-2">
                        {receipt.ok ? (
                          <Check
                            aria-hidden="true"
                            className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--live)]"
                            strokeWidth={2.25}
                          />
                        ) : (
                          <AlertCircle
                            aria-hidden="true"
                            className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--danger)]"
                          />
                        )}
                        <div className="min-w-0">
                          <span className="font-medium text-[var(--ink)]">{receipt.label}</span>
                          <span className="tabular-nums text-[var(--muted)]">
                            {" · "}
                            {receipt.summary}
                          </span>
                        </div>
                      </div>
                      {receipt.ok && receipt.route ? (
                        <button
                          type="button"
                          onClick={() => props.onNavigateHash(receipt.route ?? "#home")}
                          className="inline-flex shrink-0 items-center gap-0.5 text-[12px] font-medium text-[var(--ink-secondary)] transition-colors duration-150 hover:text-[var(--ink)] hover:underline"
                        >
                          Open
                          <ArrowUpRight aria-hidden="true" className="h-3 w-3" />
                        </button>
                      ) : null}
                    </li>
                  ))}
                </ul>
              ) : null}

              {msg.references && msg.references.length > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {msg.references.map((ref) => (
                    <button
                      key={`${msg.id}-ref-${ref.route}`}
                      type="button"
                      onClick={() => props.onNavigateHash(ref.route)}
                      className="pressable inline-flex items-center gap-1 rounded-[7px] border border-[var(--border-chrome)] bg-[var(--surface-panel-strong)] px-2.5 py-1 text-[12px] text-[var(--ink-secondary)] transition-colors duration-150 hover:border-[var(--border-strong)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
                    >
                      <span>{ref.label}</span>
                      <ArrowUpRight aria-hidden="true" className="h-3 w-3 text-[var(--muted)]" />
                    </button>
                  ))}
                </div>
              ) : null}

              <div className="tabular-nums flex items-center gap-2 text-[11.5px] text-[var(--muted)]">
                {msg.mode ? <span>{MODE_LABEL[msg.mode]}</span> : null}
                {msg.model ? (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono-code text-[11px]">{msg.model}</span>
                  </>
                ) : null}
                <span aria-hidden="true">·</span>
                <span>{msg.at}</span>
              </div>
            </article>
          );
        })}

        {pending ? (
          <div className="flex items-center gap-2.5 py-2 text-[13px] text-[var(--muted)]">
            <LiveSpinner />
            <span>
              {mode === "inspect"
                ? "Inspecting live workspace state…"
                : "Reviewing live state and applying validated actions…"}
            </span>
          </div>
        ) : null}

        <div ref={scrollEndRef} />
      </div>

      <div className="glass-topbar sticky bottom-0 z-[var(--z-sticky)] border-t border-[var(--border-subtle)] px-6 pt-3 pb-4">
        <div className="mx-auto w-full max-w-[780px]">
          <ChatComposer
            compact
            value={draft}
            onChange={setDraft}
            onSubmit={handleSubmit}
            crews={state.crews}
            crewId={crewId}
            onCrewChange={onCrewChange}
            mode={mode}
            onModeChange={setMode}
            canSteerScopedCrew={canSteerScopedCrew}
            isAdmin={isAdmin}
            {...(scopedOwner ? { scopedOwnerName: scopedOwner.name } : {})}
            attachments={attachments}
            onAttachmentsChange={setAttachments}
            pending={pending}
            offline={offline}
            textareaRef={textareaRef}
          />
        </div>
      </div>
    </div>
  );
}
