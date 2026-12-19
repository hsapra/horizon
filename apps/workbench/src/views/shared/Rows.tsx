import { Check, ChevronDown, Trash2 } from "lucide-react";
import {
  type ComponentProps,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { useDismiss } from "../../components/useDismiss";

export const INPUT =
  "h-8 min-w-0 rounded-[7px] border border-[var(--border)] bg-[var(--bg)] px-2.5 text-[13px] outline-none transition-[border-color] duration-150 placeholder:text-[var(--muted)] focus:border-[var(--accent)]";

export function SelectField({
  className = "",
  wrapperClassName = "",
  children,
  ...rest
}: ComponentProps<"select"> & { readonly wrapperClassName?: string }) {
  return (
    <span className={`relative inline-flex max-w-full items-center ${wrapperClassName}`}>
      <select
        {...rest}
        className={`${INPUT} max-w-full cursor-pointer appearance-none truncate pl-3 pr-9 hover:border-[var(--border-strong)] disabled:cursor-not-allowed disabled:opacity-50 ${className}`}
      >
        {children}
      </select>
      <ChevronDown
        aria-hidden="true"
        strokeWidth={1.75}
        className="pointer-events-none absolute right-3 h-3.5 w-3.5 text-[var(--muted)]"
      />
    </span>
  );
}

export function ConfirmRemoveButton({
  label,
  disabled,
  onConfirm,
}: {
  readonly label: string;
  readonly disabled?: boolean;
  readonly onConfirm: () => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(ref, open, close);

  useEffect(() => {
    if (open) {
      cancelRef.current?.focus();
    }
  }, [open]);

  function closeToTrigger() {
    setOpen(false);
    triggerRef.current?.focus();
  }

  return (
    <div
      ref={ref}
      className="relative inline-flex shrink-0 items-center"
      onBlur={(e) => {
        if (open && !e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setOpen(false);
        }
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={`flex h-7 w-7 cursor-pointer items-center justify-center rounded-[7px] transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)] disabled:cursor-not-allowed disabled:opacity-40 ${
          open
            ? "bg-[var(--surface-active)] text-[var(--danger)]"
            : "text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--danger)]"
        }`}
      >
        <Trash2 aria-hidden="true" strokeWidth={1.75} className="h-3.5 w-3.5" />
      </button>
      {open ? (
        <div
          role="alertdialog"
          aria-label={label}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.stopPropagation();
              closeToTrigger();
            }
          }}
          className="fade-in absolute top-1/2 right-full z-[var(--z-dropdown)] mr-2 flex -translate-y-1/2 items-center gap-1.5 whitespace-nowrap rounded-[10px] border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1.5 text-[12px] shadow-[var(--shadow-pop)]"
        >
          <span className="pr-0.5 text-[var(--ink-secondary)]">Remove?</span>
          <button
            ref={cancelRef}
            type="button"
            onClick={closeToTrigger}
            className="h-6 cursor-pointer rounded-[6px] px-2 text-[var(--ink-secondary)] transition-colors duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={disabled}
            onClick={() => {
              setOpen(false);
              onConfirm();
            }}
            className="h-6 cursor-pointer rounded-[6px] bg-[var(--danger)] px-2 font-medium text-[var(--on-primary)] transition-opacity duration-150 hover:opacity-90 disabled:opacity-50"
          >
            Remove
          </button>
        </div>
      ) : null}
    </div>
  );
}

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
}: ComponentProps<"button"> & { readonly children: ReactNode }) {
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
