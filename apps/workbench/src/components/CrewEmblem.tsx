import {
  type Crew,
  type CrewDomain,
  type CrewMode,
  crewCodeShare,
  crewStatus,
} from "@horizon/core";

export const MODE_LABEL: Record<CrewMode, string> = {
  dry_run: "Dry run",
  guarded: "Guarded",
  full_auto: "Full auto",
};
import {
  HeartHandshake,
  type LucideIcon,
  Receipt,
  ShieldCheck,
  TrendingUp,
  UserPlus,
} from "lucide-react";

const DOMAIN_ICON: Record<CrewDomain, LucideIcon> = {
  revenue: TrendingUp,
  "account-management": HeartHandshake,
  recruiting: UserPlus,
  procurement: Receipt,
  risk: ShieldCheck,
};

export function CrewEmblem({ crew, size = 20 }: { readonly crew: Crew; readonly size?: number }) {
  const Icon = (DOMAIN_ICON as Partial<Record<string, LucideIcon>>)[crew.domain] ?? ShieldCheck;
  return (
    <span
      aria-hidden="true"
      style={{ width: size, height: size }}
      className="inline-flex shrink-0 items-center justify-center rounded-[6px] border border-[var(--border)] bg-[var(--surface-subtle)] text-[var(--ink-secondary)]"
    >
      <Icon style={{ width: size * 0.55, height: size * 0.55 }} strokeWidth={1.75} />
    </span>
  );
}

type CrewStatusTone = "live" | "attention" | "idle";

export function crewStatusLabel(crew: Crew): {
  readonly label: string;
  readonly tone: CrewStatusTone;
} {
  const status = crewStatus(crew);
  if (status === "paused") {
    return { label: "Paused", tone: "idle" };
  }
  if (status === "dry_run") {
    return { label: "Dry run", tone: "idle" };
  }
  return { label: `Active · ${crewCodeShare(crew)}% code`, tone: "live" };
}
