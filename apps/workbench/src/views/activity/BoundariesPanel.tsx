import type { BoundaryAuditEntry, Crew } from "@horizon/core";
import { ArrowLeftRight, ArrowRight } from "lucide-react";
import { ExpandableText } from "../../components/ExpandableText";
import { StatusDot } from "../../components/StatusDot";

export function BoundariesPanel({
  crews,
  audits,
}: {
  readonly crews: readonly Crew[];
  readonly audits: readonly BoundaryAuditEntry[];
}) {
  const contracts = crews.flatMap((crew) =>
    crew.collaborations
      .filter((c) => c.direction !== "inbound")
      .map((c) => ({ from: crew.name, ...c })),
  );

  return (
    <div className="space-y-12">
      <section aria-labelledby="contracts-heading">
        <h2 id="contracts-heading" className="text-[15px] font-semibold">
          Peer contracts
        </h2>
        <p className="mt-0.5 text-[13px] text-[var(--muted)]">
          Crews talk only over the global event bus, only on topics a contract allows.
        </p>
        <ul className="mt-4">
          {contracts.map((c) => (
            <li
              key={`${c.from}-${c.peerCrewId}-${c.contractSchema}`}
              className="grid grid-cols-1 gap-1 border-t border-[var(--border)] py-3 text-[13px] last:border-b md:grid-cols-[minmax(0,1fr)_200px]"
            >
              <div className="min-w-0">
                <div className="flex items-center gap-2 text-[var(--ink)]">
                  {c.from}
                  {c.direction === "bidirectional" ? (
                    <ArrowLeftRight
                      aria-label="both directions"
                      className="h-3.5 w-3.5 text-[var(--muted)]"
                    />
                  ) : (
                    <ArrowRight aria-label="to" className="h-3.5 w-3.5 text-[var(--muted)]" />
                  )}
                  {c.peerCrewName}
                </div>
                <div className="font-mono-code mt-0.5 break-words text-[11.5px] leading-snug text-[var(--muted)]">
                  {c.allowedTopics.join(" · ")}
                </div>
              </div>
              <div className="font-mono-code break-words text-[12px] text-[var(--ink-secondary)] md:text-right">
                {c.contractSchema}
              </div>
            </li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="audits-heading">
        <h2 id="audits-heading" className="text-[15px] font-semibold">
          Boundary audit
        </h2>
        <ul className="mt-4">
          {audits.map((a) => {
            const blocked = a.verdict === "blocked_context_extraction";
            return (
              <li
                key={a.id}
                className="flex items-start gap-4 border-t border-[var(--border)] py-3 text-[13px] last:border-b"
              >
                <span className="tabular-nums font-mono-code w-[72px] shrink-0 pt-px text-[12px] text-[var(--muted)]">
                  {a.timestamp}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-baseline gap-x-2 text-[var(--ink)]">
                    <span>
                      {a.fromCrew} → {a.toCrew}
                    </span>
                    <span className="font-mono-code break-all text-[11.5px] text-[var(--muted)]">
                      {a.topic}
                    </span>
                  </div>
                  <div className="mt-0.5">
                    <ExpandableText
                      text={a.detail}
                      maxLines={3}
                      className="text-[12.5px] leading-[1.45] text-[var(--muted)]"
                    />
                  </div>
                </div>
                <span
                  className={`inline-flex w-[84px] shrink-0 items-center justify-end gap-1.5 text-[12.5px] ${
                    blocked ? "text-[var(--danger)]" : "text-[var(--ink-secondary)]"
                  }`}
                >
                  <StatusDot tone={blocked ? "danger" : "live"} />
                  {blocked ? "Blocked" : "Allowed"}
                </span>
              </li>
            );
          })}
        </ul>
      </section>
    </div>
  );
}
