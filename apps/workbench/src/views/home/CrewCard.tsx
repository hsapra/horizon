import {
  type Crew,
  type InboxItem,
  type OrgMember,
  type WorkingNowItem,
  crewMode,
  crewStatus,
} from "@horizon/core";
import { CrewEmblem, MODE_LABEL } from "../../components/CrewEmblem";
import { LiveSpinner } from "../../components/LiveSpinner";
import { Sparkline } from "../../components/Sparkline";
import { formatMetricStatus, metricStatusTone } from "../crew/metricFormat";

interface CrewCardProps {
  readonly crew: Crew;
  readonly members?: readonly OrgMember[];
  readonly work: readonly WorkingNowItem[];
  readonly paused: readonly InboxItem[];
  readonly onOpen: () => void;
  readonly onOpenInboxItem: (itemId: string) => void;
}

export function CrewCard({
  crew,
  members = [],
  work,
  paused,
  onOpen,
  onOpenInboxItem,
}: CrewCardProps) {
  const stopped = crewStatus(crew) === "paused";
  const series = crew.responsibilities.flatMap((r) => r.metrics).find((m) => m.series)?.series;
  const waiting = paused[0];
  const progressCopy =
    crew.goal?.progressSummary ??
    crew.responsibilities[0]?.latest?.headline ??
    crew.goal?.headline ??
    crew.summary;
  const ownerMember = crew.ownerId ? members.find((m) => m.id === crew.ownerId) : undefined;
  const collabCount = crew.collaboratorIds?.length ?? 0;
  const channelSummary = (crew.channels ?? []).slice(0, 2).join(" ");
  const teamMetaParts = [
    ownerMember?.name,
    collabCount > 0
      ? `+${collabCount} ${collabCount === 1 ? "collaborator" : "collaborators"}`
      : "",
    channelSummary ||
      (crew.access.sharedTeams.length > 0 && ownerMember ? crew.access.sharedTeams.join(", ") : ""),
  ].filter(Boolean);

  return (
    <article className="glass-panel relative flex h-full flex-col rounded-[12px] border border-[var(--border-chrome)] p-5 transition-[border-color,background-color] duration-150 hover:border-[var(--border-strong)] hover:bg-[var(--surface-panel-strong)] has-[.card-link:focus-visible]:ring-2 has-[.card-link:focus-visible]:ring-[var(--ring)]">
      <header className="flex items-center gap-3">
        <CrewEmblem crew={crew} size={28} />
        <h3 className="min-w-0 flex-1 truncate text-[14px] font-semibold">
          <button
            type="button"
            title={crew.name}
            onClick={onOpen}
            className="card-link max-w-full truncate text-left outline-none after:absolute after:inset-0 after:rounded-[12px] after:content-['']"
          >
            {crew.name}
          </button>
        </h3>
        <span className="shrink-0 whitespace-nowrap text-[12px] text-[var(--muted)]">
          {stopped ? "Paused" : MODE_LABEL[crewMode(crew)]}
        </span>
      </header>

      {crew.goal ? (
        <div className="mt-4 flex items-end justify-between gap-4">
          <div
            title={`${crew.goal.currentLabel} / ${crew.goal.targetLabel} ${crew.goal.kpiLabel}`}
            className="tabular-nums min-w-0 flex-1 line-clamp-2 text-[13px] leading-snug text-[var(--muted)]"
          >
            <span className="text-[20px] font-medium tracking-[-0.02em] text-[var(--ink)]">
              {crew.goal.currentLabel}
            </span>{" "}
            / {crew.goal.targetLabel} {crew.goal.kpiLabel}
            {crew.goal.status ? (
              <span className={`ml-1.5 text-[11.5px] ${metricStatusTone(crew.goal.status)}`}>
                · {formatMetricStatus(crew.goal.status)}
              </span>
            ) : null}
          </div>
          {series ? (
            <Sparkline
              series={series}
              label={`${crew.goal.kpiLabel} trend`}
              width={88}
              height={26}
              className="h-[26px] w-[88px] shrink-0"
            />
          ) : null}
        </div>
      ) : null}

      <p
        title={progressCopy}
        className="mt-2.5 line-clamp-2 min-h-[36px] text-[12.5px] leading-[1.45] text-[var(--ink-secondary)]"
      >
        {progressCopy}
      </p>

      {teamMetaParts.length > 0 ? (
        <p className="tabular-nums mt-2 truncate text-[12px] text-[var(--muted)]">
          {teamMetaParts.join(" · ")}
        </p>
      ) : null}

      <ul
        aria-label="Working on now"
        className={`mt-3 min-h-[20px] space-y-1 ${stopped ? "opacity-45" : ""}`}
      >
        {work.slice(0, 2).map((item) => (
          <li
            key={item.id}
            title={item.label}
            className="flex items-start gap-2 text-[12.5px] text-[var(--ink-secondary)]"
          >
            {stopped ? (
              <span
                aria-hidden="true"
                className="mt-[3px] h-3 w-3 shrink-0 rounded-full border-[1.5px] border-dashed border-[var(--faint)]"
              />
            ) : (
              <LiveSpinner />
            )}
            <span className="min-w-0 flex-1 truncate">{item.label}</span>
          </li>
        ))}
      </ul>

      {waiting ? (
        <div className="mt-auto pt-3">
          <button
            type="button"
            onClick={() => onOpenInboxItem(waiting.id)}
            title={waiting.title}
            className="relative z-10 flex w-full items-center gap-2 border-t border-[var(--border-subtle)] pt-3 text-left text-[12.5px] text-[var(--ink)] transition-colors duration-150 hover:text-[var(--ink-secondary)]"
          >
            <span
              aria-hidden="true"
              className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent)]"
            />
            <span className="min-w-0 flex-1 truncate">
              Waiting on {waiting.assignedTo.split(" ")[0]}
              {paused.length > 1 ? ` · ${paused.length} items` : ""}
            </span>
            <span className="shrink-0 text-[var(--muted)]">Review</span>
          </button>
        </div>
      ) : null}
    </article>
  );
}
