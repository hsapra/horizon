import { type Goal, crewAccessLevel } from "@horizon/core";
import type { GoalViewer } from "../home/GoalCard";

export type InboxKind = "approval" | "blocked" | "alert";

export interface InboxItem {
  readonly goal: Goal;
  readonly kind: InboxKind;
}

export function inboxItems(goals: readonly Goal[], viewer: GoalViewer): readonly InboxItem[] {
  const items: InboxItem[] = [];
  for (const goal of goals) {
    const level = crewAccessLevel(goal, viewer);
    if (level !== "owner" && level !== "steer") continue;
    if (goal.blocker && goal.state !== "closed") {
      items.push({ goal, kind: "blocked" });
    } else if (
      goal.state === "draft" &&
      goal.proposal &&
      goal.readings[0]?.value != null &&
      goal.readings[0].guardValue != null &&
      !goal.blocker
    ) {
      items.push({ goal, kind: "approval" });
    } else if (
      goal.state === "active" &&
      (goal.health === "guard_breached" || goal.health === "at_risk")
    ) {
      items.push({ goal, kind: "alert" });
    }
  }
  return items;
}
