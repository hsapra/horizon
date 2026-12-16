import { createInitialWorkbenchState } from "@horizon/core";
import { describe, expect, it } from "vitest";
import { hashForRoute, routeFromHash } from "../../shell/route";
import { COMMAND_CATEGORIES, buildCategorySuggestions } from "./chatSuggestions";

describe("Command Chat suggestions and routes", () => {
  it("generates live-grounded suggestions across all three categories from real workspace state", () => {
    const state = createInitialWorkbenchState();
    expect(COMMAND_CATEGORIES.map((c) => c.id)).toEqual(["inspect", "steer", "configure"]);

    const inspect = buildCategorySuggestions(state, "inspect", null);
    const steer = buildCategorySuggestions(state, "steer", null);
    const configure = buildCategorySuggestions(state, "configure", null);

    expect(inspect.length).toBeGreaterThan(0);
    expect(inspect.every((s) => s.mode === "inspect")).toBe(true);
    expect(steer.length).toBeGreaterThan(0);
    expect(steer.every((s) => s.mode === "guide")).toBe(true);
    expect(configure.length).toBeGreaterThan(0);
    expect(configure.every((s) => s.mode === "configure")).toBe(true);

    const firstCrew = state.crews[0];
    if (!firstCrew) {
      throw new Error("fixture crew missing");
    }
    const scoped = buildCategorySuggestions(state, "configure", firstCrew.id);
    expect(scoped.some((s) => s.label.includes(firstCrew.name))).toBe(true);
  });

  it("round-trips chat, crew, and settings hash routes cleanly", () => {
    expect(routeFromHash("#chat")).toEqual({ kind: "chat" });
    expect(routeFromHash("#chat/crew%2Frevenue")).toEqual({
      kind: "chat",
      crewId: "crew/revenue",
    });
    expect(hashForRoute({ kind: "chat" })).toBe("#chat");
    expect(hashForRoute({ kind: "chat", crewId: "crew/revenue" })).toBe("#chat/crew%2Frevenue");
    expect(routeFromHash("#crew/crew%2Frevenue/controls")).toEqual({
      kind: "crew",
      crewId: "crew/revenue",
      tab: "controls",
    });
    expect(routeFromHash("#settings/models")).toEqual({ kind: "settings", tab: "models" });
    expect(hashForRoute({ kind: "settings", tab: "models" })).toBe("#settings/models");
  });
});
