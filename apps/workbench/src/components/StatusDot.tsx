type DotTone = "live" | "idle" | "attention" | "danger";

const DOT_STYLES: Record<DotTone, string> = {
  live: "bg-[var(--live)]",
  idle: "bg-[var(--faint)]",
  attention: "bg-[var(--accent)]",
  danger: "bg-[var(--danger)]",
};

export function StatusDot({ tone }: { readonly tone: DotTone }) {
  return (
    <span
      aria-hidden="true"
      className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${DOT_STYLES[tone]}`}
    />
  );
}
