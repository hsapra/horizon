import type { DecisionRecord, ProceduralRule } from "@horizon/core";
import { ExpandableText } from "../../components/ExpandableText";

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
          className="grid grid-cols-[72px_minmax(0,1fr)_80px] gap-4 border-t border-[var(--border)] py-4 text-[13px] last:border-b"
        >
          <span className="tabular-nums font-mono-code pt-px text-[12px] text-[var(--muted)]">
            {r.timestamp}
          </span>
          <div className="min-w-0 space-y-1">
            <div className="break-words text-[12.5px] text-[var(--muted)]">
              {r.crewName} · {r.entityName} · {r.actor}
            </div>
            <div className="break-words font-medium leading-snug text-[var(--ink)]">
              {r.decision}
            </div>
            <ExpandableText
              text={r.rationale}
              maxLines={3}
              className="leading-[1.5] text-[var(--ink-secondary)]"
            />
            <ExpandableText
              text={r.outcome}
              maxLines={2}
              className="text-[12.5px] leading-[1.45] text-[var(--muted)]"
            />
          </div>
          <span className="shrink-0 text-right text-[12.5px] text-[var(--ink-secondary)]">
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
          <ExpandableText
            text={rule.rule}
            maxLines={3}
            className="text-[14px] leading-[1.5] text-[var(--ink)]"
          />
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
