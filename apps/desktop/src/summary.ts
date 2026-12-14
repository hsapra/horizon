import type { HorizonWorkbenchState } from "@horizon/core";
import type { MenuBarSummary } from "./bridge";

export function menuBarSummary(state: HorizonWorkbenchState): MenuBarSummary {
  const active = state.crews.filter((c) => c.status !== "paused");
  const activeIds = new Set(active.map((c) => c.id));
  return {
    activeCrews: active.length,
    runningTasks: state.workingNow.filter((w) => activeIds.has(w.crewId)).length,
    needsYou: state.inbox.filter((i) => i.status === "open").length,
    spentTodayUsd: state.crews.reduce((sum, c) => sum + (c.spentTodayUsd ?? 0), 0),
  };
}

export function trayTitle(summary: MenuBarSummary | null): string {
  if (!summary) {
    return "Horizon · offline";
  }
  return summary.needsYou > 0 ? `Horizon · ${summary.needsYou}` : "Horizon";
}
