import { type Goal, type OrgMember, crewAccessLevel } from "@horizon/core";
import { ArrowLeft, RefreshCw } from "lucide-react";
import type { ControlPlane } from "../../api/controlPlane";
import { Button } from "../../components/Button";
import { GoalCard, type GoalViewer } from "./GoalCard";

interface CrewPageProps {
  readonly goalId: string;
  readonly goals: readonly Goal[] | null;
  readonly failed: boolean;
  readonly api: ControlPlane;
  readonly viewer: GoalViewer;
  readonly members: readonly OrgMember[];
  readonly orgTeams: readonly string[];
  readonly onRefreshGoals: () => void;
  readonly onBack: () => void;
}

export function CrewPage({
  goalId,
  goals,
  failed,
  api,
  viewer,
  members,
  orgTeams,
  onRefreshGoals,
  onBack,
}: CrewPageProps) {
  const match = goals?.find((goal) => goal.id === goalId);
  const goal = match && crewAccessLevel(match, viewer) !== "none" ? match : null;

  return (
    <div className="mx-auto w-full max-w-[780px] px-4 pt-6 pb-16 sm:px-8 sm:pt-8">
      <div className="mb-4 flex items-center justify-between gap-2">
        <Button variant="ghost" onClick={onBack}>
          <ArrowLeft className="h-3.5 w-3.5" /> Crews
        </Button>
        <Button
          variant="ghost"
          aria-label="Refresh crew"
          title="Refresh crew"
          onClick={onRefreshGoals}
        >
          <RefreshCw className="h-3.5 w-3.5" />
        </Button>
      </div>

      {failed && (
        <p role="alert" className="mb-4 text-[13px] text-[var(--danger)]">
          Couldn’t refresh goals. Check your connection and retry.
        </p>
      )}

      {goals === null ? (
        failed ? (
          <div className="glass-list px-6 py-16 text-center">
            <Button onClick={onRefreshGoals}>Retry</Button>
          </div>
        ) : (
          <output className="block py-12 text-center text-[13px] text-[var(--muted)]">
            Loading…
          </output>
        )
      ) : goal ? (
        <GoalCard
          key={goal.id}
          goal={goal}
          api={api}
          viewer={viewer}
          members={members}
          orgTeams={orgTeams}
          onRefresh={onRefreshGoals}
        />
      ) : (
        <div className="glass-list px-6 py-16 text-center">
          <h1 className="text-[16px] font-semibold text-[var(--ink)]">Crew not found</h1>
          <Button variant="ghost" className="mt-4" onClick={onBack}>
            Back to crews
          </Button>
        </div>
      )}
    </div>
  );
}
