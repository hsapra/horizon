import type { ButtonHTMLAttributes, ReactNode } from "react";

type ButtonVariant = "primary" | "secondary" | "ghost";

const VARIANT_STYLES: Record<ButtonVariant, string> = {
  primary:
    "bg-[var(--primary)] text-[var(--on-primary)] hover:bg-[var(--primary-hover)] disabled:opacity-40",
  secondary:
    "border border-[var(--border-chrome)] bg-[var(--surface-panel-strong)] text-[var(--ink)] hover:bg-[var(--surface-hover)] disabled:opacity-50",
  ghost:
    "text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)] disabled:opacity-50",
};

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  readonly variant?: ButtonVariant;
  readonly children: ReactNode;
}

export function Button({ variant = "secondary", className = "", children, ...rest }: ButtonProps) {
  return (
    <button
      type="button"
      {...rest}
      className={`pressable inline-flex h-8 shrink-0 items-center gap-1.5 rounded-[8px] px-3 text-[13px] font-medium whitespace-nowrap disabled:cursor-not-allowed ${VARIANT_STYLES[variant]} ${className}`}
    >
      {children}
    </button>
  );
}
