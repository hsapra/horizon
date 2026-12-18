import type { Goal, OrgMember } from "@horizon/core";
import { Plus, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import type { ControlPlane } from "../../api/controlPlane";
import { Button } from "../../components/Button";
import { GoalCard, type GoalViewer } from "./GoalCard";

interface CrewsHomeProps {
  readonly api: ControlPlane;
  readonly goalsRevision: number;
  readonly onRefreshGoals: () => void;
  readonly viewer: GoalViewer;
  readonly members: readonly OrgMember[];
  readonly orgTeams: readonly string[];
  readonly onNewCrew: () => void;
}

export function CrewsHome({
  api,
  goalsRevision,
  onRefreshGoals,
  viewer,
  members,
  orgTeams,
  onNewCrew,
}: CrewsHomeProps) {
  const canCreateCrew = viewer.role === "admin" || viewer.role === "builder";
  const [goals, setGoals] = useState<readonly Goal[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    void goalsRevision;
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
        </div>
        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            aria-label="Refresh goals"
            title="Refresh goals"
            onClick={onRefreshGoals}
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </Button>
          {canCreateCrew && goals?.length !== 0 ? (
            <Button variant="primary" onClick={onNewCrew}>
              <Plus className="h-3.5 w-3.5" /> New crew
            </Button>
          ) : null}
        </div>
      </div>

      {failed && (
        <p role="alert" className="mt-4 text-[13px] text-[var(--danger)]">
          Couldn’t refresh goals. Check your connection and retry.
        </p>
      )}
      {!failed && goals?.length === 0 ? (
        <div className="glass-list mt-6 px-6 py-16 text-center">
          <h2 className="text-[16px] font-semibold text-[var(--ink)]">
            {canCreateCrew ? "No crews yet" : "No shared crews yet"}
          </h2>
          <p className="mx-auto mt-2 max-w-[46ch] text-[13.5px] text-[var(--muted)]">
            {canCreateCrew
              ? "Set a measurable goal and review how your crew will track progress."
              : "Crews shared with you or your team appear here."}
          </p>
          {canCreateCrew ? (
            <Button variant="primary" className="mt-5" onClick={onNewCrew}>
              <Plus className="h-3.5 w-3.5" /> Create your first crew
            </Button>
          ) : null}
        </div>
      ) : null}

      <div className="mt-6 grid grid-cols-1 items-start gap-4 lg:grid-cols-2">
        {goals?.map((goal) => (
          <GoalCard
            key={goal.id}
            goal={goal}
            api={api}
            viewer={viewer}
            members={members}
            orgTeams={orgTeams}
            onRefresh={onRefreshGoals}
          />
        ))}
      </div>
    </div>
  );
}
