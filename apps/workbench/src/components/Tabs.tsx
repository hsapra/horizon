interface TabsProps<T extends string> {
  readonly label: string;
  readonly tabs: readonly { readonly id: T; readonly label: string; readonly count?: number }[];
  readonly active: T;
  readonly onChange: (id: T) => void;
}

export function Tabs<T extends string>({ label, tabs, active, onChange }: TabsProps<T>) {
  return (
    <div
      role="tablist"
      aria-label={label}
      className="flex items-center gap-5 border-b border-[var(--border)]"
    >
      {tabs.map((tab) => {
        const selected = tab.id === active;
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={selected}
            onClick={() => onChange(tab.id)}
            className={`-mb-px flex h-9 items-center gap-1.5 border-b-[1.5px] text-[13px] font-medium whitespace-nowrap transition-[color,border-color] duration-150 ${
              selected
                ? "border-[var(--accent)] text-[var(--ink)]"
                : "border-transparent text-[var(--muted)] hover:text-[var(--ink)]"
            }`}
          >
            {tab.label}
            {typeof tab.count === "number" ? (
              <span className="tabular-nums text-[12px] text-[var(--muted)]">{tab.count}</span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
