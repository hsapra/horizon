import { Check, Copy } from "lucide-react";
import { useState } from "react";

export function CopyField({ value, label }: { readonly value: string; readonly label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex items-center gap-2 rounded-[8px] border border-[var(--border)] py-1 pr-1 pl-3">
      <code
        className="font-mono-code min-w-0 flex-1 truncate text-[12px] text-[var(--ink)]"
        title={value}
      >
        {value}
      </code>
      <button
        type="button"
        aria-label={`Copy ${label}`}
        onClick={() => {
          void navigator.clipboard?.writeText(value);
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1400);
        }}
        className="pressable flex h-7 w-7 shrink-0 items-center justify-center rounded-[6px] text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
      >
        {copied ? (
          <Check className="h-3.5 w-3.5 text-[var(--live)]" />
        ) : (
          <Copy className="h-3.5 w-3.5" />
        )}
      </button>
    </div>
  );
}
