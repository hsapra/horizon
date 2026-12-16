import type { HorizonWorkbenchState } from "@horizon/core";
import { Plus } from "lucide-react";
import { Button } from "../../components/Button";
import { CrewCard } from "./CrewCard";

interface CrewsHomeProps {
  readonly state: HorizonWorkbenchState;
  readonly onOpenCrew: (crewId: string) => void;
  readonly onOpenInboxItem: (itemId: string) => void;
  readonly onNewCrew: () => void;
}

export function CrewsHome({ state, onOpenCrew, onOpenInboxItem, onNewCrew }: CrewsHomeProps) {
  const paused = state.inbox.filter((i) => i.status === "open" && i.pausedBy);

  return (
    <div className="mx-auto w-full max-w-[1120px] px-8 pt-8 pb-16">
      <div className="flex items-end justify-between gap-6">
        <div>
          <h1 className="text-[19px] font-semibold tracking-[-0.01em]">Crews</h1>
          {paused.length > 0 ? (
            <p className="tabular-nums mt-1 text-[13px] text-[var(--muted)]">
              {paused.length} need you
            </p>
          ) : null}
        </div>
        <Button variant="primary" onClick={onNewCrew}>
          <Plus className="h-3.5 w-3.5" /> New crew
        </Button>
      </div>

      {state.crews.length === 0 ? (
        <div className="mt-6 border-y border-[var(--border)] py-16 text-center">
          <h2 className="text-[16px] font-semibold text-[var(--ink)]">No crews yet</h2>
          <p className="mx-auto mt-2 max-w-[46ch] text-[13.5px] text-[var(--muted)]">
            A crew owns one goal continuously. It builds structured deterministic code for
            repeatable work, uses AI for judgment, and stops at the guardrails you set.
          </p>
          <Button variant="primary" className="mt-5" onClick={onNewCrew}>
            <Plus className="h-3.5 w-3.5" /> Create your first crew
          </Button>
        </div>
      ) : null}

      <div className="mt-6 grid grid-cols-1 gap-4 lg:grid-cols-2">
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
