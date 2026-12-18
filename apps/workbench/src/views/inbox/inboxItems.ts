import { type Goal, crewAccessLevel } from "@horizon/core";
import type { GoalViewer } from "../home/GoalCard";

export type InboxKind = "approval" | "blocked" | "alert";

export interface InboxItem {
  readonly goal: Goal;
  readonly kind: InboxKind;
}

const KIND_ORDER: Readonly<Record<InboxKind, number>> = {
  blocked: 0,
  approval: 1,
  alert: 2,
};

function classify(goal: Goal): InboxKind | null {
  if (goal.blocker && goal.state !== "closed") return "blocked";
  const baseline = goal.readings[0];
  if (
    goal.state === "draft" &&
    goal.proposal !== null &&
    baseline !== undefined &&
    baseline.value !== null &&
    baseline.guardValue !== null
  ) {
    return "approval";
  }
  if (goal.state === "active" && (goal.health === "guard_breached" || goal.health === "at_risk")) {
    return "alert";
  }
  return null;
}

export function inboxItems(goals: readonly Goal[], viewer: GoalViewer): readonly InboxItem[] {
  const items: InboxItem[] = [];
  for (const goal of goals) {
    const access = crewAccessLevel(goal, viewer);
    if (access !== "owner" && access !== "steer") continue;
    const kind = classify(goal);
    if (kind) items.push({ goal, kind });
  }
  return items.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind]);
}
