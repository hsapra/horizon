import { Check } from "lucide-react";
import type { ReactNode } from "react";
import { LiveSpinner } from "../../components/LiveSpinner";

export function UserBubble({ text }: { readonly text: string }) {
  return (
    <div className="flex justify-end">
      <p className="glass-panel-strong max-w-[80%] rounded-[12px] border border-[var(--border-chrome)] px-3.5 py-2 text-[14px] leading-[1.5] text-[var(--ink)]">
        {text}
      </p>
    </div>
  );
}

export function CrewBubble({ children }: { readonly children: ReactNode }) {
  return (
    <div className="glass-sheet max-w-[90%] text-[14px] leading-[1.55] text-[var(--ink)]">
      {children}
    </div>
  );
}

export function ProgressBubble({
  steps,
  done,
}: {
  readonly steps: readonly string[];
  readonly done: number;
}) {
  return (
    <ol aria-live="polite" className="space-y-1.5">
      {steps.slice(0, done + 1).map((step, i) => (
        <li key={step} className="flex items-start gap-2 text-[13px]">
          {i < done ? (
            <Check
              aria-hidden="true"
              className="mt-[3px] h-3.5 w-3.5 shrink-0 text-[var(--ink-secondary)]"
              strokeWidth={2.25}
            />
          ) : (
            <LiveSpinner size={14} />
          )}
          <span className={i < done ? "text-[var(--muted)]" : "text-[var(--ink)]"}>{step}</span>
        </li>
      ))}
    </ol>
  );
}

export function CardBubble({ children }: { readonly children: ReactNode }) {
  return (
    <div className="glass-panel rounded-[12px] border border-[var(--border-chrome)] p-4">
      {children}
    </div>
  );
}
