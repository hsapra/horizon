import type { Goal } from "@horizon/core";
import type { MenuBarSummary } from "./bridge";

export function menuBarSummary(
  goals: readonly Pick<Goal, "tasks" | "spentMicroUsd" | "state">[],
): MenuBarSummary {
  const active = goals.filter((goal) => goal.state === "active");
  return {
    activeCrews: active.length,
    runningTasks: active.reduce(
      (total, goal) =>
        total + (goal.tasks?.filter((task) => task.status === "running").length ?? 0),
      0,
    ),
    drafts: goals.filter((goal) => goal.state === "draft").length,
    spentUsd: goals.reduce((total, goal) => total + goal.spentMicroUsd, 0) / 1_000_000,
  };
}

export function trayTitle(summary: MenuBarSummary | null): string {
  if (!summary) {
    return "Horizon · offline";
  }
  return summary.drafts > 0 ? `Horizon · ${summary.drafts}` : "Horizon";
}
