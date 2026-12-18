import { describe, expect, it } from "vitest";
import { menuBarSummary, trayTitle } from "./summary";

describe("menu bar summary", () => {
  it("counts only running work on active goals and reports all recorded spend", () => {
    const running = {
      id: 1,
      parent: null,
      objective: "Check a window",
      result: null,
      status: "running",
    } as const;
    expect(
      menuBarSummary([
        {
          state: "active",
          spentMicroUsd: 300_000,
          tasks: [running, { ...running, id: 2, status: "waiting" }],
        },
        { state: "paused", spentMicroUsd: 800_000, tasks: [running] },
        { state: "draft", spentMicroUsd: 100_000 },
      ]),
    ).toEqual({ activeCrews: 1, runningTasks: 1, drafts: 1, spentUsd: 1.2 });
  });
  it("titles the tray with the draft count, or that the control plane is down", () => {
    expect(trayTitle(null)).toBe("Horizon · offline");
    expect(trayTitle({ activeCrews: 5, runningTasks: 3, drafts: 4, spentUsd: 1 })).toBe(
      "Horizon · 4",
    );
    expect(trayTitle({ activeCrews: 5, runningTasks: 3, drafts: 0, spentUsd: 1 })).toBe("Horizon");
  });
});
