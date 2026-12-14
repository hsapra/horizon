import { Check } from "lucide-react";
import type { ButtonHTMLAttributes, ReactNode } from "react";

export const INPUT =
  "h-8 min-w-0 rounded-[7px] border border-[var(--border)] bg-[var(--bg)] px-2.5 text-[13px] outline-none transition-[border-color] duration-150 placeholder:text-[var(--muted)] focus:border-[var(--accent)]";

export function Band({
  title,
  children,
}: { readonly title: string; readonly children: ReactNode }) {
  return (
    <section className="grid gap-x-10 border-b border-[var(--border)] py-3 sm:grid-cols-[6rem_minmax(0,1fr)]">
      <h2 className="text-[13px] leading-10 text-[var(--muted)]">{title}</h2>
      <div className="min-w-0">{children}</div>
    </section>
  );
}

export function Row({
  icon,
  name,
  detail,
  trailing,
}: {
  readonly icon: ReactNode;
  readonly name: ReactNode;
  readonly detail?: ReactNode;
  readonly trailing?: ReactNode;
}) {
  return (
    <div className="flex min-h-11 items-center gap-3 py-1.5">
      <span className="flex w-8 shrink-0 justify-center text-[var(--ink-secondary)]">{icon}</span>
      <span className="min-w-0 flex-1 text-[13.5px] leading-snug text-[var(--ink)]">
        <span className="font-normal">{name}</span>
        {detail ? <span className="text-[var(--muted)]"> · {detail}</span> : null}
      </span>
      {trailing}
    </div>
  );
}

export function Ready() {
  return <Check aria-label="Ready" className="h-4 w-4 shrink-0 text-[var(--ink-secondary)]" />;
}

export function Checking() {
  return <span className="text-[12.5px] text-[var(--muted)]">Checking…</span>;
}

export function RowButton({
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { readonly children: ReactNode }) {
  return (
    <button
      type="button"
      {...rest}
      className="pressable h-7 shrink-0 rounded-[7px] border border-[var(--border)] bg-[var(--bg)] px-2.5 text-[12.5px] font-medium text-[var(--ink)] hover:bg-[var(--surface-subtle)] disabled:cursor-not-allowed disabled:opacity-50"
    >
      {children}
    </button>
  );
}

export function Panel({ children }: { readonly children: ReactNode }) {
  return <div className="space-y-2 pb-3 pl-11">{children}</div>;
}
