import { createInitialWorkbenchState, updateCrewSettings } from "@horizon/core";
import { describe, expect, it } from "vitest";
import { menuBarSummary, trayTitle } from "./summary";

describe("menu bar summary", () => {
  it("counts active crews, their running work, open inbox items, and spend", () => {
    const state = createInitialWorkbenchState();
    const all = menuBarSummary(state);
    const paused = menuBarSummary(updateCrewSettings(state, "crew/revenue", { status: "paused" }));
    const revenueTasks = state.workingNow.filter((w) => w.crewId === "crew/revenue").length;

    expect(all.activeCrews).toBe(state.crews.length);
    expect(paused.activeCrews).toBe(state.crews.length - 1);
    expect(paused.runningTasks).toBe(all.runningTasks - revenueTasks);
    expect(all.needsYou).toBe(state.inbox.filter((i) => i.status === "open").length);
    expect(all.spentTodayUsd).toBeGreaterThan(0);
  });

  it("titles the tray with what needs you, or that the control plane is down", () => {
    expect(trayTitle(null)).toBe("Horizon · offline");
    expect(trayTitle({ activeCrews: 5, runningTasks: 3, needsYou: 4, spentTodayUsd: 1 })).toBe(
      "Horizon · 4",
    );
    expect(trayTitle({ activeCrews: 5, runningTasks: 3, needsYou: 0, spentTodayUsd: 1 })).toBe(
      "Horizon",
    );
  });
});
