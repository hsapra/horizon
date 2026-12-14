import type { DecisionRecord, ProceduralRule } from "@horizon/core";

const PLANE_COPY: Record<DecisionRecord["executionPlane"], string> = {
  "deterministic-script": "Script",
  "cognitive-skill": "AI skill",
  "human-inbox": "Human",
};

export function LedgerPanel({ records }: { readonly records: readonly DecisionRecord[] }) {
  return (
    <ul>
      {records.map((r) => (
        <li
          key={r.id}
          className="grid grid-cols-[64px_minmax(0,1fr)_80px] gap-4 border-t border-[var(--border)] py-4 text-[13px] last:border-b"
        >
          <span className="tabular-nums font-mono-code pt-px text-[12px] text-[var(--muted)]">
            {r.timestamp}
          </span>
          <div className="min-w-0">
            <div className="text-[12.5px] text-[var(--muted)]">
              {r.crewName} · {r.entityName} · {r.actor}
            </div>
            <div className="mt-1 font-medium text-[var(--ink)]">{r.decision}</div>
            <div className="mt-1 text-[var(--ink-secondary)]">{r.rationale}</div>
            <div className="mt-1 text-[12.5px] text-[var(--muted)]">{r.outcome}</div>
          </div>
          <span className="text-right text-[12.5px] text-[var(--ink-secondary)]">
            {PLANE_COPY[r.executionPlane]}
          </span>
        </li>
      ))}
    </ul>
  );
}

export function MemoryPanel({ rules }: { readonly rules: readonly ProceduralRule[] }) {
  return (
    <ul>
      {rules.map((rule) => (
        <li
          key={rule.id}
          className="border-t border-[var(--border)] py-4 text-[13px] last:border-b"
        >
          <p className="text-[14px] text-[var(--ink)]">{rule.rule}</p>
          <div className="mt-1.5 flex flex-wrap gap-x-3 text-[12.5px] text-[var(--muted)]">
            <span>{rule.crewName}</span>
            <span>{rule.scope === "shared-org" ? "Shared org" : "Role scoped"}</span>
            <span>{rule.source}</span>
            {rule.evalLinked ? (
              <span className="text-[var(--ink-secondary)]">Eval linked</span>
            ) : null}
          </div>
        </li>
      ))}
    </ul>
  );
}
