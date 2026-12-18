import type { Goal } from "@horizon/core";
import { ArrowUp } from "lucide-react";
import { type RefObject, useEffect, useRef } from "react";
import { LiveSpinner } from "../../components/LiveSpinner";
import { SelectField } from "../shared/Rows";

export interface ChatComposerProps {
  readonly value: string;
  readonly onChange: (next: string) => void;
  readonly onSubmit: () => void;
  readonly goals: readonly Goal[];
  readonly goalId: string | null;
  readonly onGoalChange: (goalId: string | null) => void;
  readonly pending: boolean;
  readonly compact?: boolean;
  readonly textareaRef?: RefObject<HTMLTextAreaElement | null>;
}

export function ChatComposer(props: ChatComposerProps) {
  const {
    value,
    onChange,
    onSubmit,
    goals,
    goalId,
    onGoalChange,
    pending,
    compact = false,
  } = props;
  const fallbackRef = useRef<HTMLTextAreaElement>(null);
  const inputRef = props.textareaRef ?? fallbackRef;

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

  const scopedGoal = goalId ? goals.find((g) => g.id === goalId) : undefined;
  const canSend = Boolean(value.trim()) && !pending;

  return (
    <div className="w-full">
      <div className="glass-panel rounded-[12px] border border-[var(--border-chrome)] transition-[border-color,box-shadow] duration-150 focus-within:border-[var(--accent)] focus-within:ring-2 focus-within:ring-[var(--ring)]">
        <div className={compact ? "px-3.5 pt-2.5 pb-1" : "px-4 pt-3.5 pb-2"}>
          <textarea
            ref={inputRef}
            value={value}
            maxLength={2000}
            disabled={pending}
            rows={compact ? 1 : 2}
            aria-label="Chat message"
            placeholder={scopedGoal ? "Ask about this crew…" : "Ask about your crews…"}
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                if (canSend) {
                  onSubmit();
                }
              }
            }}
            className="block w-full resize-none bg-transparent text-[14px] leading-[1.55] text-[var(--ink)] outline-none placeholder:text-[var(--muted)] disabled:cursor-not-allowed disabled:opacity-50"
          />
        </div>

        <div className="flex items-center justify-between gap-2 px-3 pt-1 pb-2.5">
          <div className="min-w-0 flex-1 max-w-[280px]">
            <SelectField
              aria-label="Crew scope"
              value={goalId ?? ""}
              disabled={pending}
              onChange={(e) => onGoalChange(e.target.value || null)}
              wrapperClassName="w-full"
              className="w-full truncate"
            >
              <option value="">All crews</option>
              {goals.map((goal) => (
                <option key={goal.id} value={goal.id}>
                  {goal.objective}
                </option>
              ))}
            </SelectField>
          </div>

          <button
            type="button"
            aria-label="Send message"
            title="Send (Enter)"
            disabled={!canSend}
            onClick={onSubmit}
            className="pressable flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-[var(--primary)] text-[var(--on-primary)] transition-[background-color,opacity,transform] duration-150 hover:bg-[var(--primary-hover)] disabled:cursor-not-allowed disabled:opacity-30"
          >
            {pending ? <LiveSpinner size={13} /> : <ArrowUp className="h-4 w-4" strokeWidth={2} />}
          </button>
        </div>
      </div>
    </div>
  );
}
