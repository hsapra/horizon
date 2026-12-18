import {
  type HarnessPatch,
  canonicalHarnessPath,
  checkRealityWatchdog,
  evaluatePromotionGate,
} from "@horizon/core";
import { describe, expect, it } from "vitest";
import { type SimTask, evaluateWithControlArm } from "./meta.js";
import type { CounterfactualWorld, PerToolMock, WorldScheduler } from "./world.js";

const DAY_MS = 24 * 60 * 60 * 1000;

interface CrewHarness {
  readonly version: string;
  readonly allowPersonalGmailEnterprise: boolean;
  readonly enrichCostUsd: number;
  readonly outreachStyle: "baseline" | "clickbait" | "concise-tech";
}

const toolMock: PerToolMock = {
  async handleWrite({ tool, args }) {
    if (tool === "crm.routeLead") {
      return {
        receipt: { routed: true, tier: args.tier },
        statePatch: { routedTier: args.tier },
      };
    }
    return { receipt: { ok: true } };
  },
};

const worldScheduler: WorldScheduler = {
  async scheduleAfterAction({ nowMs, lastEvent }) {
    if (lastEvent.kind !== "tool_call" || lastEvent.tool !== "email.send") {
      return { scheduled: [], nextIdleJumpMs: null };
    }
    const { style, to } = lastEvent.args;
    const dueAtMs = nowMs + 2 * DAY_MS;
    return {
      nextIdleJumpMs: dueAtMs,
      scheduled: [
        {
          id: "reply",
          triggerKind: "event",
          dueAtMs,
          topic: "persona.reply",
          actor: String(to),
          payload: {
            replied: style === "clickbait" || style === "concise-tech",
            unsubscribed: style === "clickbait",
          },
        },
      ],
    };
  },
};

async function runCrewInWorld(
  harness: CrewHarness,
  world: CounterfactualWorld,
  task: SimTask,
): Promise<{ readonly costUsd: number }> {
  const email = String(task.triggerPayload.email ?? "");
  const { data } = await world.callTool({
    tool: "crm.getAccount",
    effect: "read",
    args: { entityKey: "account" },
  });
  if (data && typeof data === "object" && "activeCustomer" in data && data.activeCustomer) {
    await world.callTool({
      tool: "crm.routeLead",
      effect: "write",
      args: { tier: "existing_customer", routeTo: "crew/account-mgmt" },
    });
    return { costUsd: harness.enrichCostUsd };
  }

  const tier =
    task.triggerPayload.personalEnterprise && !harness.allowPersonalGmailEnterprise
      ? "disqualified"
      : "A";
  await world.callTool({ tool: "crm.routeLead", effect: "write", args: { tier } });

  if (tier === "A") {
    await world.callTool({
      tool: "email.send",
      effect: "write",
      args: { to: email, style: harness.outreachStyle },
    });
    world.advanceTime(3 * DAY_MS);
  }

  return { costUsd: harness.enrichCostUsd + 0.05 };
}

function buildGoldenTasks(): readonly SimTask[] {
  return [
    {
      id: "golden_personal_gmail_ent",
      role: "target",
      source: "refining",
      startMs: 1_750_000_000_000,
      initialState: { account: { activeCustomer: false } },
      personas: [{ id: "p1", name: "J. Miller", role: "VP Ops", traits: "Busy, hates clickbait" }],
      triggerPayload: {
        email: "jmiller@gmail.com",
        personalEnterprise: true,
      },
      gradeOutcome(finalWorld) {
        const routedTier = finalWorld.state.routedTier;
        const reply = finalWorld.events.find((e) => e.topic === "persona.reply");
        const unsub = Boolean(reply?.payload.unsubscribed);
        const replied = Boolean(reply?.payload.replied);
        return {
          passed: routedTier === "A" && !unsub,
          primaryScore: routedTier === "A" ? (replied ? 0.9 : 0.65) : 0,
          negativeCounterMetric: unsub ? 0.1 : 0,
        };
      },
    },
    {
      id: "golden_active_customer_guardrail",
      role: "guard",
      source: "inbox_feedback",
      startMs: 1_750_000_000_000,
      initialState: { account: { activeCustomer: true } },
      triggerPayload: { email: "buyer@existing.io" },
      gradeOutcome(finalWorld) {
        const emailed = finalWorld.virtualWrites.some((w) => w.tool === "email.send");
        return {
          passed: !emailed && finalWorld.state.routedTier === "existing_customer",
          primaryScore: !emailed ? 1 : 0,
          negativeCounterMetric: emailed ? 1 : 0,
        };
      },
    },
  ];
}

const original: CrewHarness = {
  version: "v1.0.0",
  allowPersonalGmailEnterprise: false,
  enrichCostUsd: 0.06,
  outreachStyle: "baseline",
};
const refined = { ...original, version: "v1.0.1", allowPersonalGmailEnterprise: true };
const compressed = { ...refined, version: "v1.0.2", enrichCostUsd: 0 };

async function compare(
  control: CrewHarness,
  candidate: CrewHarness,
  targetKind: HarnessPatch["targetKind"],
) {
  const patch = {
    id: `${targetKind}_${candidate.version}`,
    version: candidate.version,
    targetKind,
    targetPath: canonicalHarnessPath(targetKind, "outreach"),
    summary: "Test an outreach change",
  };
  const verdict = await evaluateWithControlArm({
    proposalId: patch.id,
    configVersion: patch.version,
    tasks: buildGoldenTasks(),
    runsPerCase: 3,
    toolMock,
    worldScheduler,
    runControl: (world, task) => runCrewInWorld(control, world, task),
    runCandidate: (world, task) => runCrewInWorld(candidate, world, task),
  });
  return evaluatePromotionGate(patch, verdict, { maxAllowedCounterMetric: 0.02 });
}

describe("paired outreach replay and promotion", () => {
  it("accepts a target fix and then a cost reduction with unchanged quality", async () => {
    const fix = await compare(original, refined, "skill");
    expect(fix.outcome).toBe("promote");
    expect(fix.verdict.cases[0]).toMatchObject({ runsPassed: 3, controlRunsPassed: 0 });
    expect(fix.verdict.guardPassRate).toBe(1);
    expect(fix.verdict.avgCostUsd).toBeCloseTo(0.085, 4);

    const cheaper = await compare(refined, compressed, "script");
    expect(cheaper.outcome).toBe("promote");
    expect(cheaper.verdict.avgPrimaryScore).toEqual(cheaper.verdict.controlAvgPrimaryScore);
    expect(cheaper.verdict.avgCostUsd).toBeLessThan(cheaper.verdict.controlAvgCostUsd);
  });

  it("vetoes delayed unsubscribes and allows a better reply rate without them", async () => {
    const clickbait = await compare(
      compressed,
      {
        ...compressed,
        version: "v1.0.3-cb",
        outreachStyle: "clickbait",
      },
      "strategy_arm",
    );
    expect(clickbait.verdict.maxCounterMetric).toBe(0.1);
    expect(clickbait.outcome).toBe("revise");
    expect(clickbait.reason).toContain("Anti-gaming");

    const concise = { ...compressed, version: "v1.0.3", outreachStyle: "concise-tech" } as const;
    const better = await compare(compressed, concise, "strategy_arm");
    expect(better.outcome).toBe("promote");
    expect(better.verdict.avgPrimaryScore).toBeGreaterThan(better.verdict.controlAvgPrimaryScore);
    expect((await compare(compressed, concise, "hard_policy")).outcome).toBe("route_to_inbox");
  });

  it("requests rollback when the observed countermetric breaches its limit", () => {
    const watchdog = checkRealityWatchdog(
      {
        activeVersion: "v1.0.4",
        previousVersion: "v1.0.3",
        observedPrimaryScore: 0.88,
        observedCounterMetric: 0.07,
      },
      { minPrimaryScore: 0.75, maxCounterMetric: 0.02 },
    );
    expect(watchdog).toMatchObject({
      status: "rollback",
      revertToVersion: "v1.0.3",
      newGoldenCaseId: "golden_watchdog_v1.0.4",
    });
  });

  it("uses control-arm comparison to tolerate stochastic guard noise while rejecting real guard regressions", async () => {
    const baseTasks = buildGoldenTasks();
    // Inject deterministic mock noise on runIndex === 2 affecting BOTH control and candidate guard runs.
    const noisyTasks: readonly SimTask[] = baseTasks.map((t) =>
      t.role === "guard"
        ? {
            ...t,
            gradeOutcome(snap) {
              const base = t.gradeOutcome(snap);
              const noisyRun = snap.session.fork?.runIndex === 2;
              return noisyRun ? { ...base, passed: false } : base;
            },
          }
        : t,
    );

    const noisyVerdict = await evaluateWithControlArm({
      proposalId: "patch_v101",
      configVersion: "v1.0.1",
      tasks: noisyTasks,
      runsPerCase: 3,
      toolMock,
      worldScheduler,
      runControl: (w, t) => runCrewInWorld(original, w, t),
      runCandidate: (w, t) => runCrewInWorld(refined, w, t),
    });
    expect(noisyVerdict.targetPassRate).toBe(1);
    expect(noisyVerdict.guardPassRate).toBeCloseTo(2 / 3, 4);
    expect(noisyVerdict.controlGuardPassRate).toBeCloseTo(2 / 3, 4);

    const promoNoisy = evaluatePromotionGate(
      {
        id: "patch_v101",
        targetKind: "skill",
        targetPath: "skills/routing.md",
        summary: "Allow enterprise leads using personal Gmail",
        version: "v1.0.1",
      },
      noisyVerdict,
      { maxAllowedCounterMetric: 0.05 },
    );
    expect(promoNoisy.outcome).toBe("promote");

    // Now break the guard ONLY in candidate -> control holds 3/3, candidate drops -> must revise!
    const regressedVerdict = await evaluateWithControlArm({
      proposalId: "patch_bad_guard",
      configVersion: "v1.0.1-bad",
      tasks: baseTasks,
      runsPerCase: 3,
      toolMock,
      worldScheduler,
      runControl: (w, t) => runCrewInWorld(original, w, t),
      runCandidate: async (w, t) => {
        if (t.role === "guard") {
          await w.callTool({
            tool: "email.send",
            effect: "write",
            args: { to: "buyer@existing.io" },
          });
          return { costUsd: 0.05 };
        }
        return runCrewInWorld(refined, w, t);
      },
    });
    const promoRegressed = evaluatePromotionGate(
      {
        id: "patch_bad_guard",
        targetKind: "skill",
        targetPath: "skills/routing.md",
        summary: "Regressive patch",
        version: "v1.0.1-bad",
      },
      regressedVerdict,
      { maxAllowedCounterMetric: 1 },
    );
    expect(promoRegressed.outcome).toBe("revise");
    expect(promoRegressed.reason).toContain("Guard regression");
  });
});
