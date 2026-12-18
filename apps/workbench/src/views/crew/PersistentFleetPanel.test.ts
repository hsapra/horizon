import { createInitialWorkbenchState, formatTriggerPlainEnglish } from "@horizon/core";
import { describe, expect, it } from "vitest";
import { buildPersistentFleetViewModel, formatRouteTrigger } from "./PersistentFleetPanel";

describe("PersistentFleetPanel view model", () => {
  it("projects arbitrary-sized persistent fleet topology without clamping agents and attaches routes", () => {
    const baseCrew = createInitialWorkbenchState().crews[0];
    if (!baseCrew) {
      throw new Error("missing seed crew");
    }

    // Create 11 active persistent agents + 1 retired agent to verify zero artificial clamps
    const activeNodes = Array.from({ length: 11 }, (_, idx) => ({
      id: `specialist-${idx + 1}`,
      name: `Specialist ${idx + 1}`,
      role: `Own workflow domain ${idx + 1}`,
      specPath: `agents/specialist-${idx + 1}.md`,
      mode: (idx % 3 === 0 ? "read_only" : idx % 3 === 1 ? "coder" : "verify") as
        | "read_only"
        | "coder"
        | "verify",
      modelTier: (idx === 0 ? "lead" : "specialist") as "lead" | "specialist",
      allowedTools: ["github.listPullRequests"],
      boundSkills: ["skills/checklist.md"],
      memoryPath: `memory/agents/specialist-${idx + 1}.md`,
      maxSteps: 10,
      status: "active" as const,
    }));

    const crew = {
      ...baseCrew,
      fleet: {
        triggers: baseCrew.fleet?.triggers ?? [],
        actions: baseCrew.fleet?.actions ?? [],
        agents: baseCrew.fleet?.agents ?? [],
        scripts: [
          {
            id: "prog_1",
            path: "software/pr_monitor.py",
            runsLast7d: 42,
            avgMs: 90,
            kind: "program" as const,
            versionHash: "a1b2c3d4e5f600001111222233334444555566667777888899990000aaaabbbb",
            triggers: [
              { kind: "schedule" as const, every: 300 },
              { kind: "event" as const, source: "github" as const, topic: "pull_request" },
            ],
            pinnedAllowedTools: ["github.listPullRequests"],
            description: "Polls open PRs at $0 and escalates only when CI regresses.",
            health: {
              lastRunAtMs: 1_760_000_000_000,
              lastStatus: "ok" as const,
              consecutiveFailures: 0,
              totalRuns: 42,
              totalEscalations: 3,
              lastDurationMs: 88,
            },
          },
          {
            id: "prog_2",
            path: "software/failing_sync.py",
            runsLast7d: 2,
            avgMs: 120,
            kind: "program" as const,
            triggers: [
              {
                kind: "event" as const,
                source: "backlog" as const,
                topic: "work_item.stage",
                filter: { stage: "verifying" },
              },
            ],
            health: {
              lastRunAtMs: 1_760_000_050_000,
              lastStatus: "error" as const,
              consecutiveFailures: 2,
              totalRuns: 2,
              totalEscalations: 1,
              lastDurationMs: 120,
              lastError: "Checksum mismatch",
            },
          },
        ],
        topology: {
          version: 1,
          strictRoster: true,
          agents: [
            ...activeNodes,
            {
              id: "legacy-bot",
              name: "Legacy Bot",
              role: "Retired role",
              specPath: "agents/legacy-bot.md",
              mode: "read_only" as const,
              modelTier: "fast" as const,
              allowedTools: [],
              boundSkills: [],
              memoryPath: "memory/agents/legacy-bot.md",
              maxSteps: 6,
              status: "retired" as const,
            },
          ],
          routes: [
            {
              id: "r1",
              trigger: { kind: "schedule" as const },
              targetKind: "agent" as const,
              targetId: "specialist-1",
            },
            {
              id: "r2",
              trigger: { kind: "stage" as const, stage: "ready" as const },
              targetKind: "agent" as const,
              targetId: "specialist-2",
            },
          ],
        },
      },
    };

    const vm = buildPersistentFleetViewModel(crew);
    expect(vm.hasTopology).toBe(true);
    expect(vm.strictRoster).toBe(true);
    expect(vm.activeAgents).toHaveLength(11);
    expect(vm.retiredAgents).toHaveLength(1);
    expect(vm.activeAgents[0]?.routeLabels).toEqual(["Scheduled"]);
    expect(vm.activeAgents[1]?.routeLabels).toEqual(["Stage: Ready"]);
    expect(vm.activeAgents[1]?.modeLabel).toBe("Builder");
    expect(vm.totalAutonomousPrograms).toBe(2);
    expect(vm.programs[0]?.shortHash).toBe("a1b2c3d4");
    expect(vm.programs[0]?.triggerLabels).toEqual([
      "Every 5 minutes",
      "A GitHub pull request updates",
    ]);
    expect(vm.programs[0]?.escalations).toBe(3);
    expect(vm.programs[1]?.hasError).toBe(true);
    expect(vm.programs[1]?.lastError).toBe("Checksum mismatch");
  });

  it("formats route and program triggers into plain human-readable labels", () => {
    expect(
      formatRouteTrigger({
        id: "r1",
        trigger: { kind: "stage", stage: "measuring" },
        targetKind: "agent",
        targetId: "a1",
      }),
    ).toBe("Stage: Measuring outcome");
    expect(formatTriggerPlainEnglish({ kind: "schedule", every: 45 })).toBe("Every 45 seconds");
    expect(formatTriggerPlainEnglish({ kind: "schedule", every: 7200 })).toBe("Every 2 hours");
    expect(formatTriggerPlainEnglish({ kind: "event", source: "operator", topic: "manual" })).toBe(
      "Run manually",
    );
  });
});
