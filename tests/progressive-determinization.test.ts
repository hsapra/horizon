import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type GoalId,
  type GrantId,
  type PrincipalId,
  type UtcTimestamp,
  parseGoalId,
  parseGrantId,
  parsePrincipalId,
  parseUtcTimestamp,
} from "../src/core/ids.js";
import type { CallerContext } from "../src/core/types.js";
import { budgetKey } from "../src/kernel/state.js";
import {
  UNAVAILABLE_OS_ISOLATION_PROBE,
  executeUntrustedGeneratedCode,
} from "../src/runtime/code-mode-guard.js";
import {
  type LogClassifyOutput,
  createSqliteProgressiveCatalog,
  registerInterchangeableClassifyCapabilities,
} from "../src/runtime/determinization.js";
import { createTrustedDispatcher } from "../src/runtime/dispatcher.js";
import { createCapabilityGateway } from "../src/runtime/gateway.js";
import { createCapabilityRegistry } from "../src/runtime/registry.js";
import { openSqliteOperationalStore } from "../src/runtime/sqlite-store.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeClock(startIso = "2026-06-08T10:00:00.000Z") {
  let ms = Date.parse(startIso);
  return (): UtcTimestamp => {
    const ts = parseUtcTimestamp(new Date(ms).toISOString());
    if (!ts) throw new Error("Invalid ts");
    ms += 1_000;
    return ts;
  };
}

describe("Session 12: Fail-closed code-mode isolation & progressive determinization", () => {
  it("fails closed for untrusted generated code when certified OS isolation is unavailable (never falls back to host execution)", () => {
    const res = executeUntrustedGeneratedCode(
      {
        sourceCode: "process.exit(99);",
        language: "javascript",
        input: {},
      },
      UNAVAILABLE_OS_ISOLATION_PROBE,
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("ISOLATION_UNAVAILABLE");
      expect(res.probe.certified).toBe(false);
    }
  });

  it("enforces 3-stage progressive lifecycle, malformed output handling, scope escape denial, version pinning, rollback, abstention fallback, and held-out total-cost accounting", async () => {
    const dir = makeTempDir("horizon-s12-det-");
    const clock = makeClock();
    const store = openSqliteOperationalStore({ dbPath: join(dir, "s12.sqlite"), nowIso: clock });
    const catalog = createSqliteProgressiveCatalog({ store, db: store.db });
    const registry = createCapabilityRegistry();
    registerInterchangeableClassifyCapabilities(registry, { includeFaultyV2: true });
    const gateway = createCapabilityGateway({ store, registry, clock });

    const owner: CallerContext = {
      principalId: parsePrincipalId("owner-1") as PrincipalId,
      principalKind: "human_owner",
    };
    const agent: CallerContext = {
      principalId: parsePrincipalId("agent-1") as PrincipalId,
      principalKind: "agent_worker",
    };
    const executor: CallerContext = {
      principalId: parsePrincipalId("exec-1") as PrincipalId,
      principalKind: "executor",
    };
    const evaluator: CallerContext = {
      principalId: parsePrincipalId("eval-1") as PrincipalId,
      principalKind: "evaluator",
    };
    const dispatcher = createTrustedDispatcher({
      store,
      registry,
      gateway,
      executorCaller: executor,
      clock,
    });

    const goalProg = parseGoalId("goal-s12-prog") as GoalId;
    const goalAgent = parseGoalId("goal-s12-agent") as GoalId;
    const grantProg = parseGrantId("grant-s12-prog") as GrantId;
    const grantAgent = parseGrantId("grant-s12-agent") as GrantId;

    for (const [gId, grId] of [
      [goalProg, grantProg],
      [goalAgent, grantAgent],
    ] as const) {
      store.applyCommand({
        kind: "CreateGoal",
        caller: owner,
        now: clock(),
        goalId: gId,
        objective: `Classify held-out log stream (${gId})`,
        workspaceScope: "diagnostics/billing",
        acceptanceRef: `acc-${gId}`,
        completionPolicy: "close_on_accept",
        budgets: [{ unit: "micro_usd", value: 2_000 }],
        startAsDraft: false,
      });
      store.applyCommand({
        kind: "IssueGrant",
        caller: owner,
        now: clock(),
        grantId: grId,
        goalId: gId,
        principalId: agent.principalId,
        allowedCapabilities: ["diagnostics.classify_log"],
        allowedScopes: ["diagnostics/billing"],
        allowedEffectClasses: ["read_only"],
      });
    }

    // 1. Progressive 3-stage lifecycle: ephemeral -> validated_goal_local -> institutional_capability.
    const eph = await catalog.registerEphemeralUtility({
      capabilityId: "diagnostics.classify_log",
      version: "1.0.0-program",
      implementationKind: "trusted_deterministic_software",
      goalId: goalProg,
      applicability: { formatVersion: "v2" },
      now: clock(),
    });
    expect(eph.ok && eph.value.stage === "ephemeral_utility").toBe(true);

    // Cannot skip validation stage directly to institutional!
    const skipAttempt = await catalog.promoteToInstitutional({
      caller: evaluator,
      capabilityId: "diagnostics.classify_log",
      version: "1.0.0-program",
      heldOutPassRate: 1.0,
      reason: "Attempt skip",
      now: clock(),
    });
    expect(skipAttempt.ok).toBe(false);

    const validated = await catalog.promoteToValidatedGoalLocal({
      capabilityId: "diagnostics.classify_log",
      version: "1.0.0-program",
      devPassRate: 1.0,
      now: clock(),
    });
    expect(validated.ok && validated.value.stage === "validated_goal_local").toBe(true);

    // Agent CANNOT promote its own capability (I14)!
    const agentPromo = await catalog.promoteToInstitutional({
      caller: agent,
      capabilityId: "diagnostics.classify_log",
      version: "1.0.0-program",
      heldOutPassRate: 1.0,
      reason: "Self promotion attempt",
      now: clock(),
    });
    expect(agentPromo.ok).toBe(false);

    const inst1 = await catalog.promoteToInstitutional({
      caller: evaluator,
      capabilityId: "diagnostics.classify_log",
      version: "1.0.0-program",
      heldOutPassRate: 1.0,
      reason: "Passed held-out evaluation at 100%",
      now: clock(),
    });
    expect(inst1.ok && inst1.value.pointer.activeVersion === "1.0.0-program").toBe(true);

    // 2. Scope escape rejected at gateway!
    const scopeEscape = await gateway.submitInvocation(
      { goalId: goalProg, grantId: grantProg, caller: agent },
      {
        capability: { id: "diagnostics.classify_log", version: "1.0.0-program" },
        input: { service: "../secrets", formatVersion: "v2", logLine: "CODE=200 LAT=10" },
        operationId: "op-s12-escape",
      },
    );
    expect(scopeEscape.ok).toBe(false);
    if (!scopeEscape.ok) expect(scopeEscape.error.code).toBe("SCOPE_DENIED");

    // 3. Version pinning + malformed output + atomic rollback:
    // Queue an invocation pinned to 1.0.0-program BEFORE pointer switches to 2.0.0-program-bad.
    const pinnedSub = await gateway.submitInvocation(
      { goalId: goalProg, grantId: grantProg, caller: agent },
      {
        capability: { id: "diagnostics.classify_log", version: "1.0.0-program" },
        input: { service: "billing", formatVersion: "v2", logLine: "CODE=504 LAT=420" },
        operationId: "op-s12-pinned",
      },
    );
    expect(pinnedSub.ok).toBe(true);
    if (!pinnedSub.ok) throw new Error(pinnedSub.error.message);

    // Promote faulty v2 -> active pointer moves to 2.0.0-program-bad.
    await catalog.registerEphemeralUtility({
      capabilityId: "diagnostics.classify_log",
      version: "2.0.0-program-bad",
      implementationKind: "trusted_deterministic_software",
      goalId: goalProg,
      applicability: { formatVersion: "v2" },
      now: clock(),
    });
    await catalog.promoteToValidatedGoalLocal({
      capabilityId: "diagnostics.classify_log",
      version: "2.0.0-program-bad",
      devPassRate: 1.0,
      now: clock(),
    });
    await catalog.promoteToInstitutional({
      caller: evaluator,
      capabilityId: "diagnostics.classify_log",
      version: "2.0.0-program-bad",
      heldOutPassRate: 0.96,
      reason: "Canary rollout",
      now: clock(),
    });
    expect(catalog.getActivePointer("diagnostics.classify_log")?.activeVersion).toBe(
      "2.0.0-program-bad",
    );

    // In-flight invocation pinned to 1.0.0-program STILL dispatches 1.0.0-program cleanly (I10)!
    const pinnedDisp = await dispatcher.dispatchInvocation(pinnedSub.value.invocationId);
    expect(pinnedDisp.ok && pinnedDisp.value.outputValid).toBe(true);
    if (pinnedDisp.ok) {
      expect(pinnedDisp.value.trace.capabilityVersion).toBe("1.0.0-program");
    }

    // New invocation against active 2.0.0-program-bad triggers output validation failure!
    const badSub = await gateway.submitInvocation(
      { goalId: goalProg, grantId: grantProg, caller: agent },
      {
        capability: { id: "diagnostics.classify_log", version: "2.0.0-program-bad" },
        input: { service: "billing", formatVersion: "v2", logLine: "CODE=200 LAT=12" },
        operationId: "op-s12-bad-v2",
      },
    );
    if (!badSub.ok) throw new Error(badSub.error.message);
    const badDisp = await dispatcher.dispatchInvocation(badSub.value.invocationId);
    expect(badDisp.ok && badDisp.value.outcome === "confirmed" && !badDisp.value.outputValid).toBe(
      true,
    );

    // Roll back pointer atomically to 1.0.0-program!
    const rolled = await catalog.rollbackActiveVersion({
      caller: evaluator,
      capabilityId: "diagnostics.classify_log",
      reason: "Output schema regression detected on 2.0.0-program-bad",
      now: clock(),
    });
    expect(rolled.ok && rolled.value.activeVersion === "1.0.0-program").toBe(true);

    // 4. Held-out total-cost comparison (20 held-out items: 16 structured v2 + 4 novel v3 triggering abstention + agent fallback!).
    const heldOut: readonly {
      readonly formatVersion: string;
      readonly logLine: string;
      readonly expected: "timeout" | "auth_error" | "ok";
    }[] = [
      ...Array.from({ length: 8 }, () => ({
        formatVersion: "v2",
        logLine: "CODE=504 LAT=310",
        expected: "timeout" as const,
      })),
      ...Array.from({ length: 4 }, () => ({
        formatVersion: "v2",
        logLine: "CODE=401 LAT=18",
        expected: "auth_error" as const,
      })),
      ...Array.from({ length: 4 }, () => ({
        formatVersion: "v2",
        logLine: "CODE=200 LAT=14",
        expected: "ok" as const,
      })),
      // 4 unfamiliar v3/prose log lines -> software MUST abstain cleanly and fall back to eligible agent!
      {
        formatVersion: "v3",
        logLine: "upstream deadline exceeded after 850ms",
        expected: "timeout",
      },
      {
        formatVersion: "v3",
        logLine: "sig_fail unauthorized token 403 in 12ms",
        expected: "auth_error",
      },
      { formatVersion: "v3", logLine: "request completed cleanly in 9ms", expected: "ok" },
      { formatVersion: "v3", logLine: "gateway 504 timeout after 1200ms", expected: "timeout" },
    ];

    let progCorrect = 0;
    let abstentions = 0;
    let agentCorrect = 0;

    for (let i = 0; i < heldOut.length; i += 1) {
      const item = heldOut[i];
      if (!item) continue;

      // System A: Pure agent reasoning through gateway.
      const subA = await gateway.submitInvocation(
        { goalId: goalAgent, grantId: grantAgent, caller: agent },
        {
          capability: { id: "diagnostics.classify_log", version: "1.0.0-agent" },
          input: { service: "billing", formatVersion: item.formatVersion, logLine: item.logLine },
          operationId: `op-ho-agent-${i}`,
        },
      );
      if (!subA.ok) throw new Error(subA.error.message);
      const dA = await dispatcher.dispatchInvocation(subA.value.invocationId);
      if (!dA.ok || !dA.value.outputValid) throw new Error("Agent dispatch failed");
      const outA = dA.value.validatedOutput as LogClassifyOutput;
      if (!outA.abstained && outA.category === item.expected) agentCorrect += 1;

      // System B: Deterministic software first; on abstention, fall back to eligible agent via gateway!
      const activeVer =
        catalog.getActivePointer("diagnostics.classify_log")?.activeVersion ?? "1.0.0-program";
      const subP = await gateway.submitInvocation(
        { goalId: goalProg, grantId: grantProg, caller: agent },
        {
          capability: { id: "diagnostics.classify_log", version: activeVer },
          input: { service: "billing", formatVersion: item.formatVersion, logLine: item.logLine },
          operationId: `op-ho-prog-${i}`,
        },
      );
      if (!subP.ok) throw new Error(subP.error.message);
      const dP = await dispatcher.dispatchInvocation(subP.value.invocationId);
      if (!dP.ok || !dP.value.outputValid) throw new Error("Program dispatch failed");
      let outP = dP.value.validatedOutput as LogClassifyOutput;

      if (outP.abstained) {
        abstentions += 1;
        const subFb = await gateway.submitInvocation(
          { goalId: goalProg, grantId: grantProg, caller: agent },
          {
            capability: { id: "diagnostics.classify_log", version: "1.0.0-agent" },
            input: { service: "billing", formatVersion: item.formatVersion, logLine: item.logLine },
            operationId: `op-ho-fallback-${i}`,
          },
        );
        if (!subFb.ok) throw new Error(subFb.error.message);
        const dFb = await dispatcher.dispatchInvocation(subFb.value.invocationId);
        if (!dFb.ok || !dFb.value.outputValid) throw new Error("Fallback dispatch failed");
        outP = dFb.value.validatedOutput as LogClassifyOutput;
      }

      if (!outP.abstained && outP.category === item.expected) progCorrect += 1;
    }

    expect(agentCorrect).toBe(20);
    expect(progCorrect).toBe(20);
    expect(abstentions).toBe(4);

    // Explicitly include synthesis (150) + validation (80) + maintenance (50) overhead!
    const SYNTHESIS_VALIDATION_MAINT_OVERHEAD = 150 + 80 + 50;
    const pureAgentCost =
      store.getState().budgetLedger.get(budgetKey(goalAgent, "micro_usd"))?.settled ?? 0;
    // Subtract the 2 pre-benchmark calls (`op-s12-pinned` = 2, `op-s12-bad-v2` = 2) from goalProg settled spend.
    const progExecPlusFallbackCost =
      (store.getState().budgetLedger.get(budgetKey(goalProg, "micro_usd"))?.settled ?? 0) - 4;
    const totalDeterminizedCost = progExecPlusFallbackCost + SYNTHESIS_VALIDATION_MAINT_OVERHEAD;

    expect(pureAgentCost).toBe(1_000);
    expect(progExecPlusFallbackCost).toBe(20 * 2 + 4 * 50); // 40 + 200 = 240
    expect(totalDeterminizedCost).toBe(520);
    expect(totalDeterminizedCost).toBeLessThan(pureAgentCost);

    store.close();
  });
});
