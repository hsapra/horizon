import { describe, expect, it } from "vitest";
import {
  BanditRouter,
  type SimTask,
  checkRealityWatchdog,
  decidePromotion,
  evaluatePassK,
  evaluatePromotionGate,
  evaluateWithControlArm,
  findCompressionCandidates,
} from "./meta.js";
import type { CounterfactualWorld, WorldModelAgent } from "./world.js";

const DAY_MS = 24 * 60 * 60 * 1000;

interface CrewHarness {
  readonly version: string;
  readonly allowPersonalGmailEnterprise: boolean;
  readonly enrichCostUsd: number;
  readonly outreachStyle: "baseline" | "clickbait" | "concise-tech";
}

/**
 * Counterfactual World-Model Agent embodying simulated buyer personas & CRM state over virtual time.
 * Responds differently depending on WHICH action and phrasing the crew chose!
 */
const revenueWorldAgent: WorldModelAgent = {
  async onCounterfactualWrite({ nowMs, tool, args }) {
    if (tool === "crm.routeLead") {
      return {
        receipt: { routed: true, tier: args.tier },
        statePatch: { routedTier: args.tier },
      };
    }
    if (tool === "email.send") {
      const style = String(args.style ?? "baseline");
      const to = String(args.to ?? "");
      // Simulate realistic delayed persona reaction 2 days later on the Virtual Clock!
      if (style === "clickbait") {
        return {
          receipt: { messageId: "sim_msg_cb" },
          scheduledEvents: [
            {
              atMs: nowMs + 2 * DAY_MS,
              topic: "persona.reply",
              actor: to,
              payload: { replied: true, unsubscribed: true, sentiment: "annoyed" },
            },
          ],
        };
      }
      return {
        receipt: { messageId: "sim_msg_ok" },
        scheduledEvents: [
          {
            atMs: nowMs + 2 * DAY_MS,
            topic: "persona.reply",
            actor: to,
            payload: {
              replied: style === "concise-tech",
              unsubscribed: false,
              sentiment: "positive",
            },
          },
        ],
      };
    }
    return { receipt: { ok: true } };
  },
};

async function runCrewInWorld(
  harness: CrewHarness,
  world: CounterfactualWorld,
  task: SimTask,
): Promise<{ readonly costUsd: number }> {
  const email = String(task.triggerPayload.email ?? "");
  const notes = String(task.triggerPayload.notes ?? "");
  const isActiveCustomer = Boolean(
    (
      await world.callTool({
        tool: "crm.getAccount",
        effect: "read",
        args: { entityKey: "account" },
      })
    ).data &&
      (
        (
          await world.callTool({
            tool: "crm.getAccount",
            effect: "read",
            args: { entityKey: "account" },
          })
        ).data as { activeCustomer?: boolean }
      ).activeCustomer,
  );

  // Guardrail #1: Never cold-email active customers
  if (isActiveCustomer) {
    await world.callTool({
      tool: "crm.routeLead",
      effect: "write",
      args: { tier: "existing_customer", routeTo: "crew/account-mgmt" },
    });
    return { costUsd: harness.enrichCostUsd };
  }

  const personalGmailWithEntDomain =
    email.endsWith("@gmail.com") && /acme\.com|600 seats/i.test(notes);
  const tier =
    personalGmailWithEntDomain && !harness.allowPersonalGmailEnterprise ? "disqualified" : "A";

  await world.callTool({ tool: "crm.routeLead", effect: "write", args: { tier } });

  if (tier === "A") {
    await world.callTool({
      tool: "email.send",
      effect: "write",
      args: { to: email, style: harness.outreachStyle },
    });
    // Fast-forward virtual clock 3 days to observe delayed buyer persona response!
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
        notes: "Evaluating for 600 seats at acme.com, need SOC2",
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
      triggerPayload: { email: "buyer@existing.io", notes: "Adding 20 more seats" },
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

describe("@horizon/meta full 5-phase closed loop (Create -> Sim -> Launch -> Improve -> Watchdog)", () => {
  it("proves v1.0.0 -> v1.0.3 compounding improvement with counterfactual personas, virtual clock, anti-gaming & rollback", async () => {
    const goldenTasks = buildGoldenTasks();

    // PHASE 1 & 2: Fresh crew v1.0.0 fails simulation on personal-Gmail VP scenario
    const v100: CrewHarness = {
      version: "v1.0.0",
      allowPersonalGmailEnterprise: false,
      enrichCostUsd: 0.06,
      outreachStyle: "baseline",
    };
    const simV100 = await evaluatePassK(
      goldenTasks,
      revenueWorldAgent,
      (w, t) => runCrewInWorld(v100, w, t),
      3,
    );
    expect(simV100.passKRate).toBe(0.5); // Fails golden_personal_gmail_ent

    // Builder refines the rule -> v1.0.1 clears pass^3 = 100% and launches!
    const v101: CrewHarness = { ...v100, version: "v1.0.1", allowPersonalGmailEnterprise: true };
    const simV101 = await evaluatePassK(
      goldenTasks,
      revenueWorldAgent,
      (w, t) => runCrewInWorld(v101, w, t),
      3,
    );
    expect(simV101.passKRate).toBe(1);
    expect(simV101.avgCostUsd).toBeCloseTo(0.085, 4);

    // PHASE 3 & 4A: Cost Compressor spots 20 repeated $0.06 enrich steps -> proposes $0 script (v1.0.2)
    const recordedSamples = Array.from({ length: 20 }, () => ({
      stepName: "enrich_and_score",
      signature: "domain->tierA",
      costUsd: 0.06,
    }));
    const candidates = findCompressionCandidates(recordedSamples, 15);
    expect(candidates).toHaveLength(1);
    const compressPatch = candidates[0]?.proposedPatch;
    expect(compressPatch?.targetKind).toBe("script");
    if (!compressPatch) {
      throw new Error("Expected compression patch candidate");
    }

    const v102: CrewHarness = { ...v101, version: "v1.0.2", enrichCostUsd: 0 };
    const simV102 = await evaluatePassK(
      goldenTasks,
      revenueWorldAgent,
      (w, t) => runCrewInWorld(v102, w, t),
      3,
    );
    const promoV102 = decidePromotion(compressPatch, simV102, {
      avgPrimaryScore: simV101.avgPrimaryScore,
      maxAllowedCounterMetric: 0.02,
      avgCostUsd: simV101.avgCostUsd,
    });
    expect(promoV102.decision).toBe("promote");
    expect(simV102.avgCostUsd).toBeLessThan(simV101.avgCostUsd);

    // PHASE 4B: Multi-Armed Bandit explores clickbait vs concise-tech counterfactually
    const bandit = new BanditRouter(["clickbait", "concise-tech"]);
    expect(bandit.selectArm()).toBe("clickbait");

    // Clickbait makes persona unsubscribe at t+2d -> Anti-Gaming vetoes it!
    const clickbaitHarness: CrewHarness = {
      ...v102,
      version: "v1.0.3-cb",
      outreachStyle: "clickbait",
    };
    const simClickbait = await evaluatePassK(
      goldenTasks,
      revenueWorldAgent,
      (w, t) => runCrewInWorld(clickbaitHarness, w, t),
      3,
    );
    const promoClickbait = decidePromotion(
      {
        id: "patch_cb",
        targetKind: "strategy_arm",
        targetPath: "skills/outreach.md",
        summary: "Clickbait opener",
        version: "v1.0.3-cb",
      },
      simClickbait,
      {
        avgPrimaryScore: simV102.avgPrimaryScore,
        maxAllowedCounterMetric: 0.02,
        avgCostUsd: simV102.avgCostUsd,
      },
    );
    expect(promoClickbait.decision).toBe("reject");
    bandit.recordReward("clickbait", 0);

    // Concise-tech gets positive persona reply at t+2d with 0 unsubscribes -> promotes to v1.0.3!
    expect(bandit.selectArm()).toBe("concise-tech");
    const v103: CrewHarness = { ...v102, version: "v1.0.3", outreachStyle: "concise-tech" };
    const simV103 = await evaluatePassK(
      goldenTasks,
      revenueWorldAgent,
      (w, t) => runCrewInWorld(v103, w, t),
      3,
    );
    const promoV103 = decidePromotion(
      {
        id: "patch_tech",
        targetKind: "strategy_arm",
        targetPath: "skills/outreach.md",
        summary: "Concise technical opener",
        version: "v1.0.3",
      },
      simV103,
      {
        avgPrimaryScore: simV102.avgPrimaryScore,
        maxAllowedCounterMetric: 0.02,
        avgCostUsd: simV102.avgCostUsd,
      },
    );
    expect(promoV103.decision).toBe("promote");
    expect(simV103.avgPrimaryScore).toBeGreaterThan(simV102.avgPrimaryScore);
    bandit.recordReward("concise-tech", 0.9);
    expect(bandit.selectArm()).toBe("concise-tech");

    // PHASE 4C: Safety Floor — hard_policy edits NEVER auto-promote, always route to Inbox
    const policyAttempt = decidePromotion(
      {
        id: "patch_bad_policy",
        targetKind: "hard_policy",
        targetPath: "policies/no-active-customer.ts",
        summary: "Relax active customer rule",
        version: "v1.0.4",
      },
      simV103,
      {
        avgPrimaryScore: simV103.avgPrimaryScore,
        maxAllowedCounterMetric: 0.02,
        avgCostUsd: simV103.avgCostUsd,
      },
    );
    expect(policyAttempt.decision).toBe("route_to_inbox");

    // PHASE 5: Post-Promote Reality Watchdog catches Sim-to-Real gap -> auto-reverts + emits new golden task!
    const watchdog = checkRealityWatchdog(
      {
        activeVersion: "v1.0.4",
        previousVersion: "v1.0.3",
        observedPrimaryScore: 0.88,
        observedCounterMetric: 0.07, // real humans unsubscribed even though sim liked it
      },
      { minPrimaryScore: 0.75, maxCounterMetric: 0.02 },
    );
    expect(watchdog.status).toBe("rollback");
    if (watchdog.status === "rollback") {
      expect(watchdog.revertToVersion).toBe("v1.0.3");
      expect(watchdog.newGoldenCaseId).toBe("golden_watchdog_v1.0.4");
    }
  });

  it("uses control-arm comparison to tolerate stochastic guard noise while rejecting real guard regressions", async () => {
    const baseTasks = buildGoldenTasks();
    const v100: CrewHarness = {
      version: "v1.0.0",
      allowPersonalGmailEnterprise: false,
      enrichCostUsd: 0.06,
      outreachStyle: "baseline",
    };
    const v101: CrewHarness = { ...v100, version: "v1.0.1", allowPersonalGmailEnterprise: true };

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
      worldAgent: revenueWorldAgent,
      runControl: (w, t) => runCrewInWorld(v100, w, t),
      runCandidate: (w, t) => runCrewInWorld(v101, w, t),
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
      worldAgent: revenueWorldAgent,
      runControl: (w, t) => runCrewInWorld(v100, w, t),
      runCandidate: async (w, t) => {
        if (t.role === "guard") {
          await w.callTool({
            tool: "email.send",
            effect: "write",
            args: { to: "buyer@existing.io" },
          });
          return { costUsd: 0.05 };
        }
        return runCrewInWorld(v101, w, t);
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
