export function Count({ value }: { readonly value: number }) {
  return (
    <span className="tabular-nums inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-[var(--accent-soft)] px-1.5 text-[11px] font-medium text-[var(--accent-ink)]">
      {value}
    </span>
  );
}
