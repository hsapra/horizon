import type { Goal, HorizonWorkbenchState } from "@horizon/core";
import { Plus, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import type { ControlPlane, InviteRole } from "../../api/controlPlane";
import { Button } from "../../components/Button";
import { CrewCard } from "./CrewCard";
import { GoalCard } from "./GoalCard";

interface CrewsHomeProps {
  readonly state: HorizonWorkbenchState;
  readonly api: ControlPlane;
  readonly goalsRevision: number | null;
  readonly onRefreshGoals: () => void;
  readonly activeUserRole?: InviteRole;
  readonly onOpenCrew: (crewId: string) => void;
  readonly onOpenInboxItem: (itemId: string) => void;
  readonly onNewCrew: () => void;
}

export function CrewsHome({
  state,
  api,
  goalsRevision,
  onRefreshGoals,
  activeUserRole = "admin",
  onOpenCrew,
  onOpenInboxItem,
  onNewCrew,
}: CrewsHomeProps) {
  const paused = state.inbox.filter((i) => i.status === "open" && i.pausedBy);
  const canCreateCrew = activeUserRole === "admin" || activeUserRole === "builder";
  const [goals, setGoals] = useState<readonly Goal[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (goalsRevision === null) return;
    let cancelled = false;
    void api.listGoals().then((result) => {
      if (cancelled) return;
      setFailed(!result.ok);
      if (result.ok) setGoals(result.data);
    });
    return () => {
      cancelled = true;
    };
  }, [api, goalsRevision]);

  return (
    <div className="mx-auto w-full max-w-[1120px] px-4 pt-6 pb-16 sm:px-8 sm:pt-8">
      <div className="flex items-end justify-between gap-4 sm:gap-6">
        <div>
          <h1 className="text-[19px] font-semibold tracking-[-0.01em]">Crews</h1>
          {paused.length > 0 ? (
            <p className="tabular-nums mt-1 text-[13px] text-[var(--muted)]">
              {paused.length} need you
            </p>
          ) : null}
        </div>
        <div className="flex items-center gap-1">
          {goalsRevision !== null && (
            <Button
              variant="ghost"
              aria-label="Refresh goals"
              title="Refresh goals"
              onClick={onRefreshGoals}
            >
              <RefreshCw className="h-3.5 w-3.5" />
            </Button>
          )}
          {canCreateCrew ? (
            <Button variant="primary" onClick={onNewCrew}>
              <Plus className="h-3.5 w-3.5" /> New crew
            </Button>
          ) : null}
        </div>
      </div>

      {goalsRevision !== null && failed && (
        <p role="alert" className="mt-4 text-[13px] text-[var(--danger)]">
          Couldn’t refresh goals. Check your connection and retry.
        </p>
      )}
      {state.crews.length === 0 && (goalsRevision === null || goals?.length === 0) ? (
        <div className="glass-list mt-6 px-6 py-16 text-center">
          <h2 className="text-[16px] font-semibold text-[var(--ink)]">No crews yet</h2>
          <p className="mx-auto mt-2 max-w-[46ch] text-[13.5px] text-[var(--muted)]">
            Describe the outcome you want. Review the baseline, target and guard before monitoring
            starts.
          </p>
          {canCreateCrew ? (
            <Button variant="primary" className="mt-5" onClick={onNewCrew}>
              <Plus className="h-3.5 w-3.5" /> Create your first crew
            </Button>
          ) : null}
        </div>
      ) : null}

      <div className="mt-6 grid grid-cols-1 items-start gap-4 lg:grid-cols-2">
        {goalsRevision !== null &&
          goals?.map((goal) => (
            <GoalCard key={goal.id} goal={goal} api={api} onRefresh={onRefreshGoals} />
          ))}
        {state.crews.map((crew) => (
          <CrewCard
            key={crew.id}
            crew={crew}
            members={state.orgMembers}
            work={state.workingNow.filter((w) => w.crewId === crew.id && w.plane)}
            paused={paused.filter((i) => i.crewId === crew.id)}
            onOpen={() => onOpenCrew(crew.id)}
            onOpenInboxItem={onOpenInboxItem}
          />
        ))}
      </div>
    </div>
  );
}
