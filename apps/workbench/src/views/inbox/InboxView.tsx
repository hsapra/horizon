import type { Goal, OrgMember } from "@horizon/core";
import type { ControlPlane } from "../../api/controlPlane";
import type { GoalViewer } from "../home/GoalCard";

export interface InboxViewProps {
  readonly goals: readonly Goal[];
  readonly api: ControlPlane;
  readonly viewer: GoalViewer;
  readonly members: readonly OrgMember[];
  readonly onRefresh: () => void;
  readonly onOpenCrew: (goalId: string) => void;
}

export function InboxView(_props: InboxViewProps) {
  return (
    <div className="mx-auto w-full max-w-[1120px] px-4 pt-6 pb-16 sm:px-8 sm:pt-8">
      <h1 className="text-[19px] font-semibold tracking-[-0.01em]">Inbox</h1>
    </div>
  );
}
