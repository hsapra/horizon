import { type ChatMessage, type ChatSuggestion, type Goal, crewAccessLevel } from "@horizon/core";
import { AlertCircle, ArrowUpRight, Check, RotateCcw } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ApiError, ControlPlane } from "../../api/controlPlane";
import { Button } from "../../components/Button";
import { HorizonLogo } from "../../components/HorizonLogo";
import { LiveSpinner } from "../../components/LiveSpinner";
import type { GoalViewer } from "../home/GoalCard";
import { ChatComposer } from "./ChatComposer";
import { ChatMarkdown } from "./ChatMarkdown";

export interface ChatViewProps {
  readonly goals: readonly Goal[];
  readonly api: ControlPlane;
  readonly viewer: GoalViewer;
  readonly messages: readonly ChatEntry[];
  readonly onMessagesChange: (
    update: (current: readonly ChatEntry[]) => readonly ChatEntry[],
  ) => void;
  readonly onRefresh: () => void;
  readonly onOpenCrew: (goalId: string) => void;
}

export interface ChatEntry extends ChatMessage {
  readonly id: string;
  readonly suggestion?: ChatSuggestion;
  readonly failed?: boolean;
}

type SuggestionState =
  | { readonly status: "running" }
  | { readonly status: "done"; readonly summary: string; readonly goalId: string }
  | { readonly status: "error"; readonly message: string };

interface SendMeta {
  readonly goalId: string | null;
  readonly error?: string;
}

const MAX_HISTORY = 20;
let entryCounter = 0;

function nextEntryId(): string {
  entryCounter += 1;
  return `chat-${Date.now()}-${entryCounter}`;
}

function errorMessage(error: ApiError, message?: string): string {
  if (message) return message;
  switch (error) {
    case "offline":
      return "Couldn't reach the control plane.";
    case "unauthorized":
      return "Sign in again to continue.";
    case "forbidden":
      return "You don't have permission for this action.";
    case "not_found":
      return "Crew not found.";
    case "conflict":
      return "Crew changed while you were reviewing. Try again.";
    default:
      return "Request failed. Try again.";
  }
}

function describeSuggestion(suggestion: ChatSuggestion, goals: readonly Goal[]): string {
  if (suggestion.kind === "create") {
    return `Create crew "${suggestion.objective}".`;
  }
  const target = goals.find((g) => g.id === suggestion.goalId);
  const name = target ? `"${target.objective}"` : "this crew";
  switch (suggestion.action) {
    case "pause":
      return `Pause ${name}.`;
    case "resume":
      return `Resume ${name}.`;
    case "check":
      return `Run a check on ${name}.`;
    case "revise":
      return suggestion.feedback ? `Revise ${name}: ${suggestion.feedback}` : `Revise ${name}.`;
    case "steer":
      return suggestion.feedback ? `Steer ${name}: ${suggestion.feedback}` : `Steer ${name}.`;
  }
}

function toHistory(entries: readonly ChatEntry[]): readonly ChatMessage[] {
  return entries
    .filter((m) => !m.failed)
    .slice(-MAX_HISTORY)
    .map(({ role, text }) => ({ role, text }));
}

export function ChatView(props: ChatViewProps) {
  const { goals, api, viewer, messages, onMessagesChange, onRefresh, onOpenCrew } = props;
  const [draft, setDraft] = useState("");
  const [selectedGoalId, setSelectedGoalId] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [sendMeta, setSendMeta] = useState<Readonly<Record<string, SendMeta>>>({});
  const [suggestionStates, setSuggestionStates] = useState<
    Readonly<Record<string, SuggestionState>>
  >({});

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const scrollEndRef = useRef<HTMLDivElement>(null);
  const sendingRef = useRef(false);
  const confirmingRef = useRef<Set<string>>(new Set());

  const readableGoals = useMemo(
    () => goals.filter((g) => crewAccessLevel(g, viewer) !== "none"),
    [goals, viewer],
  );
  const scopedGoal = selectedGoalId
    ? readableGoals.find((g) => g.id === selectedGoalId)
    : undefined;
  const effectiveGoalId = scopedGoal?.id ?? null;

  const lastEntry = messages.at(-1);
  const lastEntryId = lastEntry?.id;
  const lastEntryFailed = lastEntry?.failed;
  useEffect(() => {
    void lastEntryId;
    void lastEntryFailed;
    if (messages.length > 0 || pending) {
      scrollEndRef.current?.scrollIntoView({ block: "end" });
    }
  }, [messages.length, lastEntryId, lastEntryFailed, pending]);

  async function handleSubmit() {
    const clean = draft.trim();
    if (!clean || sendingRef.current) return;
    sendingRef.current = true;
    setPending(true);

    const history = toHistory(messages);
    const userId = nextEntryId();
    const sentGoalId = effectiveGoalId;
    setDraft("");
    setSendMeta((prev) => ({ ...prev, [userId]: { goalId: sentGoalId } }));
    onMessagesChange((current) => [...current, { id: userId, role: "user", text: clean }]);

    const result = await api.chat({
      message: clean,
      ...(sentGoalId ? { goalId: sentGoalId } : {}),
      history,
    });

    sendingRef.current = false;
    setPending(false);

    if (result.ok) {
      const reply: ChatEntry = {
        id: nextEntryId(),
        role: "assistant",
        text: result.data.text,
        ...(result.data.suggestion ? { suggestion: result.data.suggestion } : {}),
      };
      onMessagesChange((current) =>
        current.some((m) => m.id === userId) ? [...current, reply] : current,
      );
      return;
    }

    const message = errorMessage(result.error, result.message);
    setSendMeta((prev) => ({ ...prev, [userId]: { goalId: sentGoalId, error: message } }));
    onMessagesChange((current) =>
      current.map((m) => (m.id === userId ? { ...m, failed: true } : m)),
    );
  }

  async function handleRetry(entry: ChatEntry) {
    if (sendingRef.current) return;
    sendingRef.current = true;
    setPending(true);

    const idx = messages.findIndex((m) => m.id === entry.id);
    const history = toHistory(idx >= 0 ? messages.slice(0, idx) : messages);
    const savedGoalId = sendMeta[entry.id]?.goalId;
    const goalIdToSend =
      savedGoalId && readableGoals.some((g) => g.id === savedGoalId)
        ? savedGoalId
        : effectiveGoalId;

    setSendMeta((prev) => ({ ...prev, [entry.id]: { goalId: goalIdToSend } }));
    onMessagesChange((current) =>
      current.map((m) => (m.id === entry.id ? { id: m.id, role: m.role, text: m.text } : m)),
    );

    const result = await api.chat({
      message: entry.text,
      ...(goalIdToSend ? { goalId: goalIdToSend } : {}),
      history,
    });

    sendingRef.current = false;
    setPending(false);

    if (result.ok) {
      const reply: ChatEntry = {
        id: nextEntryId(),
        role: "assistant",
        text: result.data.text,
        ...(result.data.suggestion ? { suggestion: result.data.suggestion } : {}),
      };
      onMessagesChange((current) => {
        const currentIdx = current.findIndex((m) => m.id === entry.id);
        if (currentIdx < 0) return current;
        const next = [...current];
        next.splice(currentIdx + 1, 0, reply);
        return next;
      });
      return;
    }

    const message = errorMessage(result.error, result.message);
    setSendMeta((prev) => ({ ...prev, [entry.id]: { goalId: goalIdToSend, error: message } }));
    onMessagesChange((current) =>
      current.map((m) => (m.id === entry.id ? { ...m, failed: true } : m)),
    );
  }

  function handleClearChat() {
    if (sendingRef.current) return;
    confirmingRef.current.clear();
    setSendMeta({});
    setSuggestionStates({});
    onMessagesChange(() => []);
    window.requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
  }

  async function handleConfirmSuggestion(entryId: string, suggestion: ChatSuggestion) {
    if (confirmingRef.current.has(entryId)) return;
    confirmingRef.current.add(entryId);
    setSuggestionStates((prev) => ({ ...prev, [entryId]: { status: "running" } }));

    const summary = describeSuggestion(suggestion, readableGoals);
    let result: Awaited<ReturnType<ControlPlane["createGoal"]>>;

    if (suggestion.kind === "create") {
      result = await api.createGoal(suggestion.objective);
    } else {
      const target = readableGoals.find((g) => g.id === suggestion.goalId);
      if (!target) {
        confirmingRef.current.delete(entryId);
        setSuggestionStates((prev) => ({
          ...prev,
          [entryId]: { status: "error", message: "Crew not found." },
        }));
        return;
      }
      result = await api.updateGoal(
        { id: target.id, revision: target.revision },
        suggestion.action,
        suggestion.feedback,
      );
    }

    if (result.ok) {
      setSuggestionStates((prev) => ({
        ...prev,
        [entryId]: { status: "done", summary, goalId: result.data.id },
      }));
      onMessagesChange((current) =>
        current.map((m) => (m.id === entryId ? { id: m.id, role: m.role, text: m.text } : m)),
      );
      onRefresh();
      return;
    }

    confirmingRef.current.delete(entryId);
    if (result.error === "conflict") {
      onRefresh();
    }
    setSuggestionStates((prev) => ({
      ...prev,
      [entryId]: { status: "error", message: errorMessage(result.error, result.message) },
    }));
  }

  function handleDismissSuggestion(entryId: string) {
    if (confirmingRef.current.has(entryId)) return;
    onMessagesChange((current) =>
      current.map((m) => (m.id === entryId ? { id: m.id, role: m.role, text: m.text } : m)),
    );
    setSuggestionStates((prev) => {
      if (!(entryId in prev)) return prev;
      const next = { ...prev };
      delete next[entryId];
      return next;
    });
  }

  if (messages.length === 0) {
    return (
      <div className="mx-auto flex min-h-[calc(100vh-48px)] w-full max-w-[740px] flex-col justify-center px-4 py-10 sm:px-6">
        <div className="flex flex-col items-center text-center">
          <HorizonLogo size={56} variant="tile" />
          <h1 className="mt-4 max-w-[34ch] text-[22px] font-semibold tracking-[-0.02em] text-[var(--ink)]">
            {scopedGoal ? scopedGoal.objective : "Ask about your crews"}
          </h1>
        </div>

        <div className="mt-7">
          <ChatComposer
            value={draft}
            onChange={setDraft}
            onSubmit={() => void handleSubmit()}
            goals={readableGoals}
            goalId={effectiveGoalId}
            onGoalChange={setSelectedGoalId}
            pending={pending}
            textareaRef={textareaRef}
          />
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-[calc(100vh-48px)] flex-col">
      <div className="mx-auto flex w-full max-w-[780px] items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-4 py-3 sm:px-6">
        <div className="flex min-w-0 items-center gap-2 text-[13px]">
          <HorizonLogo size={20} />
          <span className="truncate font-medium text-[var(--ink)]">
            {scopedGoal ? scopedGoal.objective : "Chat"}
          </span>
          {scopedGoal ? (
            <button
              type="button"
              onClick={() => onOpenCrew(scopedGoal.id)}
              className="inline-flex shrink-0 cursor-pointer items-center gap-0.5 text-[12px] font-medium text-[var(--ink-secondary)] transition-colors duration-150 hover:text-[var(--ink)] hover:underline"
            >
              Open
              <ArrowUpRight aria-hidden="true" className="h-3 w-3" />
            </button>
          ) : null}
        </div>
        <button
          type="button"
          onClick={handleClearChat}
          disabled={pending}
          className="pressable inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-[7px] px-2 text-[12px] text-[var(--ink-secondary)] transition-colors duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--ink)] disabled:cursor-not-allowed disabled:opacity-40"
        >
          <RotateCcw aria-hidden="true" className="h-3.5 w-3.5" />
          New chat
        </button>
      </div>

      <div className="mx-auto w-full max-w-[780px] flex-1 space-y-6 px-4 py-6 sm:px-6">
        {messages.map((msg) => {
          if (msg.role === "user") {
            const failedError = sendMeta[msg.id]?.error ?? "Couldn't send message.";
            return (
              <div key={msg.id} className="flex flex-col items-end gap-1.5">
                <div className="glass-panel-strong max-w-[85%] rounded-[12px] border border-[var(--border-chrome)] px-4 py-2.5 text-[13.5px] leading-[1.55] text-[var(--ink)]">
                  <p className="whitespace-pre-wrap break-words">{msg.text}</p>
                </div>
                {msg.failed ? (
                  <div
                    role="alert"
                    className="flex max-w-[85%] flex-wrap items-center justify-end gap-2 text-[12.5px] text-[var(--danger)]"
                  >
                    <span className="inline-flex items-center gap-1.5">
                      <AlertCircle aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
                      <span>{failedError}</span>
                    </span>
                    <Button
                      variant="secondary"
                      className="h-7 px-2.5 text-[12px]"
                      disabled={pending}
                      onClick={() => void handleRetry(msg)}
                    >
                      Retry
                    </Button>
                  </div>
                ) : null}
              </div>
            );
          }

          const state = suggestionStates[msg.id];
          const suggestion = msg.suggestion;

          return (
            <article key={msg.id} className="glass-sheet space-y-3">
              <ChatMarkdown content={msg.text} />

              {suggestion ? (
                <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3">
                  <div className="flex flex-wrap items-center justify-between gap-2.5">
                    <p className="min-w-0 flex-1 break-words text-[13px] text-[var(--ink)]">
                      {describeSuggestion(suggestion, readableGoals)}
                    </p>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Button
                        variant="ghost"
                        className="h-7 px-2.5 text-[12.5px]"
                        disabled={state?.status === "running"}
                        onClick={() => handleDismissSuggestion(msg.id)}
                      >
                        Dismiss
                      </Button>
                      <Button
                        variant="primary"
                        className="h-7 px-2.5 text-[12.5px]"
                        disabled={state?.status === "running"}
                        onClick={() => void handleConfirmSuggestion(msg.id, suggestion)}
                      >
                        {state?.status === "running" ? (
                          <>
                            <LiveSpinner size={11} />
                            Confirming…
                          </>
                        ) : (
                          "Confirm"
                        )}
                      </Button>
                    </div>
                  </div>
                  {state?.status === "error" ? (
                    <p
                      role="alert"
                      className="flex items-start gap-1.5 text-[12.5px] text-[var(--danger)]"
                    >
                      <AlertCircle aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      <span>{state.message}</span>
                    </p>
                  ) : null}
                </div>
              ) : state?.status === "done" ? (
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-3 text-[12.5px]">
                  <span className="flex min-w-0 flex-1 items-start gap-2 text-[var(--ink-secondary)]">
                    <Check
                      aria-hidden="true"
                      className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--ink-secondary)]"
                      strokeWidth={2}
                    />
                    <span className="min-w-0 break-words">{state.summary}</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => onOpenCrew(state.goalId)}
                    className="inline-flex shrink-0 cursor-pointer items-center gap-0.5 text-[12px] font-medium text-[var(--ink-secondary)] transition-colors duration-150 hover:text-[var(--ink)] hover:underline"
                  >
                    Open
                    <ArrowUpRight aria-hidden="true" className="h-3 w-3" />
                  </button>
                </div>
              ) : null}
            </article>
          );
        })}

        {pending ? (
          <div className="flex items-center gap-2.5 py-2 text-[13px] text-[var(--muted)]">
            <LiveSpinner />
            <span>Thinking…</span>
          </div>
        ) : null}

        <div ref={scrollEndRef} />
      </div>

      <div className="glass-topbar sticky bottom-0 z-[var(--z-sticky)] border-t border-[var(--border-subtle)] px-4 pt-3 pb-4 sm:px-6">
        <div className="mx-auto w-full max-w-[780px]">
          <ChatComposer
            compact
            value={draft}
            onChange={setDraft}
            onSubmit={() => void handleSubmit()}
            goals={readableGoals}
            goalId={effectiveGoalId}
            onGoalChange={setSelectedGoalId}
            pending={pending}
            textareaRef={textareaRef}
          />
        </div>
      </div>
    </div>
  );
}
