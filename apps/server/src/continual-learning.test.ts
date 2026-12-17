import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Crew, type SessionRecord, createInitialWorkbenchState } from "@horizon/core";
import { createPostHogConnectorTools } from "@horizon/proxy";
import { createRuntimeStore } from "@horizon/runtime";
import { createSandboxProviderRegistry } from "@horizon/sandbox";
import { createOrgWiki } from "@horizon/wiki";
import { afterEach, describe, expect, it } from "vitest";
import { createCodeModeBridge } from "./code-mode-bridge.js";
import { maybeCompactCrewContext } from "./context-compactor.js";
import {
  readBacklog,
  readOutcomeLog,
  recordSentDelivery,
  upsertBacklogItem,
} from "./crew-backlog.js";
import { buildAuthoritativeCrewBrief, computeSteeringFingerprint } from "./crew-policy.js";
import { executeCrewRun } from "./crew-runner.js";
import { crewSlug } from "./daemon-helpers.js";
import { buildForensicDigest } from "./meta-forensics.js";
import { discoverRepoSkills, readCrewMemory, readCrewPlan } from "./runner-helpers.js";
import { createSandboxManager } from "./sandbox-manager.js";
import { scriptedOpenAiReply } from "./scripted-openai.js";
import { createHorizonControlPlane } from "./server.js";
import { createEncryptedHostVault } from "./vault.js";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) {
      await fn();
    }
  }
});

function openAiResponse(init: RequestInit | undefined, content: string): Response {
  return scriptedOpenAiReply(init, content, { prompt_tokens: 300, completion_tokens: 120 });
}

function parseChatMessages(init?: RequestInit): { role: string; content: string }[] {
  const raw = typeof init?.body === "string" ? init.body : "{}";
  const parsed = JSON.parse(raw) as { messages?: { role: string; content: string }[] };
  return parsed.messages ?? [];
}

function makeTestCrew(overrides?: Partial<Crew>): Crew {
  const base = createInitialWorkbenchState().crews[0];
  if (!base) {
    throw new Error("Fixture crew missing");
  }
  return {
    ...base,
    id: "crew/test-continual",
    name: "Operations & Product Crew",
    status: "active",
    autonomy: "guarded",
    guardrails: ["Never modify production billing without approval"],
    nudges: [],
    ...overrides,
  };
}

describe("Continual Learning, Authoritative Context, Backlog & Live Code-Mode", () => {
  it("ingests PLAN.md and MEMORY.md whole past 4,155 chars, preserves head+tail above cap, and auto-compacts with archive + steering reconciliation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-ctx-compact-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const crewDir = join(dir, "crews", "test-crew");
    mkdirSync(crewDir, { recursive: true });

    const padding = `${"Historical discovery log entry with concrete findings and IDs.\n".repeat(75)}`;
    const nextStepsTail = "\n## Active Next Steps\n- [ ] Ship retry queue instrumentation PR\n";
    const planText = `# Crew Plan\n\nTarget threshold: 20 hours/week engagement baseline.\n\n${padding}${nextStepsTail}`;
    expect(planText.length).toBeGreaterThan(4_500);
    writeFileSync(join(crewDir, "PLAN.md"), planText, "utf8");

    // Ingest-whole preserves Next Steps at char 4,500+ cleanly!
    const fullRead = readCrewPlan(crewDir);
    expect(fullRead).toContain("Ship retry queue instrumentation PR");
    expect(fullRead.length).toBe(planText.length);

    // Oversized files > 24,000 chars use smart 40% head + 60% tail preservation (never dropping the bottom!)
    const hugeMemory = `# Memory Head Anchor\n\n${"Older trace summary line.\n".repeat(1_200)}\n## Latest Finding At Very Bottom\n- Confirmed root cause at worker.ts:412\n`;
    expect(hugeMemory.length).toBeGreaterThan(26_000);
    writeFileSync(join(crewDir, "MEMORY.md"), hugeMemory, "utf8");
    const boundedMem = readCrewMemory(crewDir);
    expect(boundedMem).toContain("Memory Head Anchor");
    expect(boundedMem).toContain("Confirmed root cause at worker.ts:412");
    expect(boundedMem).toContain("workspace.readFile");

    // Post-cycle automatic semantic compaction is strictly LLM-driven (never mutates files offline
    // or stamps a bogus fingerprint when no model is available, so live runs retry cleanly).
    const crew = makeTestCrew({
      nudges: ["Focus on enterprise accounts and stop targeting SMB onboarding flows."],
    });
    const offlineSkipped = await maybeCompactCrewContext({
      crew,
      crewDir,
      nowMs: Date.parse("2026-12-16T17:00:00.000Z"),
    });
    expect(offlineSkipped.compactedFiles).toEqual([]);
    expect(offlineSkipped.usedModel).toBe(false);
    expect(readFileSync(join(crewDir, "PLAN.md"), "utf8")).toBe(planText);

    // With a live model configured, semantic compaction receives active steering + BACKLOG.json
    // + OUTCOMES.jsonl, archives raw files only after valid LLM output, and stamps fingerprint.
    upsertBacklogItem(
      crewDir,
      {
        title: "SMB onboarding email wizard",
        status: "rejected",
        decisionReason: "Deprioritized in favor of enterprise focus",
      },
      Date.parse("2026-12-16T16:50:00.000Z"),
    );
    const compactPrompts: string[] = [];
    const compactFetch: typeof fetch = async (_url, init) => {
      const msgs = parseChatMessages(init);
      const userPrompt = msgs[1]?.content ?? "";
      compactPrompts.push(userPrompt);
      if (userPrompt.includes("Current PLAN.md")) {
        return openAiResponse(
          init,
          [
            "## Settled State & Reconciled Decisions",
            "- Focus on enterprise accounts; stopped targeting SMB onboarding flows.",
            "",
            "## Recent Findings & Active Next Steps",
            "- [ ] Ship retry queue instrumentation PR",
          ].join("\n"),
        );
      }
      return openAiResponse(
        init,
        [
          "## Settled State & Reconciled Decisions",
          "- Reconciled historical memory under enterprise focus.",
          "",
          "## Recent Findings & Active Next Steps",
          "- Confirmed root cause at worker.ts:412",
        ].join("\n"),
      );
    };

    const compacted = await maybeCompactCrewContext({
      crew,
      crewDir,
      orgModel: { provider: "openai", mode: "api_key", model: "gpt-4.1", monthlyCapUsd: 100 },
      apiKey: "sk-test-compact",
      fetchImpl: compactFetch,
      nowMs: Date.parse("2026-12-16T17:00:00.000Z"),
    });

    expect(compacted.usedModel).toBe(true);
    expect(compacted.compactedFiles).toContain("PLAN.md");
    expect(compacted.compactedFiles).toContain("MEMORY.md");
    expect(compacted.archivedPaths).toHaveLength(2);
    expect(compactPrompts[0]).toContain("SMB onboarding email wizard");
    for (const rel of compacted.archivedPaths) {
      expect(rel.startsWith("archive/")).toBe(true);
      expect(existsSync(join(crewDir, rel))).toBe(true);
    }

    const compactedPlan = readFileSync(join(crewDir, "PLAN.md"), "utf8");
    expect(compactedPlan).toContain("## Settled State & Reconciled Decisions");
    expect(compactedPlan).toContain("## Recent Findings & Active Next Steps");
    expect(compactedPlan).toContain("Focus on enterprise accounts");
    expect(compactedPlan).toContain("Ship retry queue instrumentation PR");
    expect(compactedPlan).toContain(
      `<!-- steering-fingerprint: ${computeSteeringFingerprint(crew.nudges ?? [])} -->`,
    );

    const compactedMemory = readFileSync(join(crewDir, "MEMORY.md"), "utf8");
    expect(compactedMemory).toContain("## Settled State & Reconciled Decisions");
    expect(compactedMemory).toContain("## Recent Findings & Active Next Steps");
    expect(compactedMemory).toContain("Confirmed root cause at worker.ts:412");

    // Second pass with unchanged steering and compact file sizes is a no-op (no redundant LLM call).
    const callsBefore = compactPrompts.length;
    const secondPass = await maybeCompactCrewContext({
      crew,
      crewDir,
      orgModel: { provider: "openai", mode: "api_key", model: "gpt-4.1", monthlyCapUsd: 100 },
      apiKey: "sk-test-compact",
      fetchImpl: compactFetch,
      nowMs: Date.parse("2026-12-16T17:05:00.000Z"),
    });
    expect(secondPass.compactedFiles).toEqual([]);
    expect(compactPrompts.length).toBe(callsBefore);
  });

  it("injects Authoritative Operating Brief (all active nudges + learned rulings with precedence) into BOTH Lead and workers, and preserves >2,200 char worker handoffs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-brief-worker-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const crew = makeTestCrew({
      nudges: ["Optimize for 10 hours/week retention rather than old 20 hours/week heuristic."],
    });
    const slug = crewSlug(crew.id);
    const crewDir = join(dir, "crews", slug);
    mkdirSync(crewDir, { recursive: true });
    writeFileSync(
      join(crewDir, "MEMORY.md"),
      "Previous baseline assumed 20 hours/week threshold for high-intent cohorts.\n",
      "utf8",
    );

    const fp1 = computeSteeringFingerprint([
      ...(crew.nudges ?? []),
      "Always verify existing feature flags before proposing new toggles.",
    ]);
    const fp2 = computeSteeringFingerprint([
      "Different qualitative direction altogether.",
      "Always verify existing feature flags before proposing new toggles.",
    ]);
    expect(fp1).not.toBe(fp2);

    const brief = buildAuthoritativeCrewBrief({
      crew,
      goalHeadline: crew.goal?.headline ?? crew.summary,
      autonomyMode: "guarded",
      learnedRules: ["Always verify existing feature flags before proposing new toggles."],
      currentMemory: readCrewMemory(crewDir),
    });
    expect(brief).toContain("HIGHEST PRIORITY OPERATIONAL OVERRIDE");
    expect(brief).toContain("10 hours/week");
    expect(brief).toContain("Always verify existing feature flags");

    const longWorkerReport = `${"Detailed file:line evidence citation — src/service/pipeline.ts:142 verified. ".repeat(48)}FINAL_TAIL_MARKER_4000`;
    expect(longWorkerReport.length).toBeGreaterThan(3_500);

    const capturedLeadPrompts: string[] = [];
    const capturedWorkerPrompts: string[] = [];
    let leadTurn = 0;

    const mockFetch: typeof fetch = async (_url, init) => {
      const msgs = parseChatMessages(init);
      const sys = msgs[0]?.content ?? "";
      const user0 = msgs[1]?.content ?? "";

      if (sys.includes("specialized worker in a Horizon crew fleet")) {
        capturedWorkerPrompts.push(user0);
        return openAiResponse(
          init,
          JSON.stringify({
            type: "final",
            summary: longWorkerReport,
            findings: ["src/service/pipeline.ts:142"],
          }),
        );
      }

      capturedLeadPrompts.push(msgs.at(-1)?.content ?? "");
      leadTurn += 1;
      if (leadTurn === 1) {
        return openAiResponse(
          init,
          JSON.stringify({
            type: "tool_call",
            tool: "fleet.delegate",
            args: {
              specialists: [
                {
                  role: "Prior-Art Investigator",
                  mode: "read_only",
                  entityKey: "audit/pipeline",
                  task: "Audit existing pipeline handlers.",
                },
              ],
            },
            reason: "Delegate prior-art audit",
          }),
        );
      }
      return openAiResponse(
        init,
        JSON.stringify({
          type: "final",
          status: "progressed",
          action: "Synthesized worker report",
          summary: "Received full untruncated worker evidence.",
          nextCheckSeconds: 60,
        }),
      );
    };

    const vault = createEncryptedHostVault(dir);
    vault.setNamed("llm:openai", "sk-test-brief");
    const store = createRuntimeStore(join(dir, "runtime.json"));
    const wiki = createOrgWiki(join(dir, "org-wiki"));

    await executeCrewRun({
      runId: "run_brief_1",
      crew,
      assignee: { name: "Alex", role: "Owner" },
      dataDir: dir,
      nowMs: () => 1_765_000_000_000,
      store,
      wiki,
      secretVault: vault,
      mcpServers: [],
      orgModel: { provider: "openai", mode: "api_key", model: "gpt-4.1", monthlyCapUsd: 100 },
      fetchImpl: mockFetch,
      allowLiveCli: false,
      pendingWrites: new Map(),
      learnedRules: ["Always verify existing feature flags before proposing new toggles."],
      getLiveNudges: () => crew.nudges ?? [],
    });

    // Worker received ALL active nudges + learned rules + explicit precedence override on Turn 1!
    expect(capturedWorkerPrompts).toHaveLength(1);
    expect(capturedWorkerPrompts[0]).toContain("10 hours/week");
    expect(capturedWorkerPrompts[0]).toContain("Always verify existing feature flags");
    expect(capturedWorkerPrompts[0]).toContain("HIGHEST PRIORITY OPERATIONAL OVERRIDE");

    // Lead received the worker's >3,500-char handoff intact (past the old 2,200 cap)!
    expect(capturedLeadPrompts.some((p) => p.includes("FINAL_TAIL_MARKER_4000"))).toBe(true);
  });

  it("auto-discovers repo SKILL.md files under repos/*/.agents/skills, .claude/skills, and .horizon/skills", () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-repo-skills-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const skillDir1 = join(dir, "repos", "app-repo", ".agents", "skills", "analytics-sql");
    const skillDir2 = join(dir, "repos", "app-repo", ".horizon", "skills", "release-checks");
    mkdirSync(skillDir1, { recursive: true });
    mkdirSync(skillDir2, { recursive: true });

    writeFileSync(
      join(skillDir1, "SKILL.md"),
      "---\nname: Analytics SQL Guide\ndescription: Canonical event schema and query patterns for app-repo.\n---\n# Analytics SQL\nUse event_id deduplication.\n",
      "utf8",
    );
    writeFileSync(
      join(skillDir2, "SKILL.md"),
      "# Release Checks\nVerify migration rollback scripts before opening PRs.\n",
      "utf8",
    );

    const skills = discoverRepoSkills(dir);
    expect(skills).toHaveLength(2);
    expect(skills.find((s) => s.name === "Analytics SQL Guide")).toMatchObject({
      description: "Canonical event schema and query patterns for app-repo.",
      path: "repos/app-repo/.agents/skills/analytics-sql/SKILL.md",
    });
    expect(skills.find((s) => s.name === "release-checks")).toMatchObject({
      description: "Verify migration rollback scripts before opening PRs.",
      path: "repos/app-repo/.horizon/skills/release-checks/SKILL.md",
    });
  });

  it("persists BACKLOG.json + BACKLOG.md and enforces the anti-reopen gate on already_covered and rejected items", () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-backlog-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const created = upsertBacklogItem(
      dir,
      {
        title: "Add webhook deduplication cache",
        status: "already_covered",
        hypothesis: "Duplicate webhook deliveries cause double processing",
        existingPriorArt: "Idempotency middleware already exists in src/webhooks/dedupe.ts",
        evidence: ["src/webhooks/dedupe.ts:28"],
        decision: "do_not_duplicate",
        decisionReason: "Already handled by idempotency key table with 24h TTL",
        reopenRequires: "Observed duplicate delivery bypassing dedupe.ts in production logs",
      },
      1_765_000_000_000,
    );
    expect(created.ok).toBe(true);
    expect(existsSync(join(dir, "BACKLOG.json"))).toBe(true);
    expect(existsSync(join(dir, "BACKLOG.md"))).toBe(true);
    expect(readFileSync(join(dir, "BACKLOG.md"), "utf8")).toContain(
      "Add webhook deduplication cache",
    );

    // Attempt to reopen without new evidence or new hypothesis -> rejected cleanly!
    const blockedReopen = upsertBacklogItem(
      dir,
      {
        id: created.ok ? created.item.id : undefined,
        title: "Add webhook deduplication cache",
        status: "investigating",
      },
      1_765_000_010_000,
    );
    expect(blockedReopen.ok).toBe(false);
    if (!blockedReopen.ok) {
      expect(blockedReopen.error).toBe("reopen_requires_new_evidence");
    }

    // Also verify rejected items are protected by the same anti-reopen gate
    const rejectedItem = upsertBacklogItem(
      dir,
      {
        title: "Auto-close stale tickets after 24h",
        status: "rejected",
        decisionReason: "Rejected by support lead — violates enterprise SLA",
      },
      1_765_000_020_000,
    );
    expect(rejectedItem.ok).toBe(true);
    const blockedRejected = upsertBacklogItem(
      dir,
      {
        id: rejectedItem.ok ? rejectedItem.item.id : undefined,
        title: "Auto-close stale tickets after 24h",
        status: "implementing",
      },
      1_765_000_030_000,
    );
    expect(blockedRejected.ok).toBe(false);

    // Reopening WITH genuinely new evidence succeeds and increments revision!
    const allowedReopen = upsertBacklogItem(
      dir,
      {
        id: created.ok ? created.item.id : undefined,
        title: "Add webhook deduplication cache",
        status: "investigating",
        newEvidence: "Sentry #9912 shows replay retries arriving 36h later after 24h TTL expiry",
      },
      1_765_000_040_000,
    );
    expect(allowedReopen.ok).toBe(true);
    if (allowedReopen.ok) {
      expect(allowedReopen.item.status).toBe("investigating");
      expect(allowedReopen.item.revision).toBe(2);
      expect(allowedReopen.item.evidence).toContain(
        "Sentry #9912 shows replay retries arriving 36h later after 24h TTL expiry",
      );
    }
    expect(readBacklog(dir)).toHaveLength(2);
  });

  it("supports limit up to 2,000 in posthog.queryHogQL with totalRows, rowsReturned, and truncated metadata", async () => {
    const rows75 = Array.from({ length: 75 }, (_, i) => [`user_${i}`, i + 1]);
    const fakeFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          columns: ["user_id", "events"],
          results: rows75,
          hasMore: false,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    const tools = createPostHogConnectorTools({ fetchImpl: fakeFetch });
    const hogql = tools.find((t) => t.name === "posthog.queryHogQL");
    expect(hogql).toBeDefined();

    const fullRes = (await hogql?.handler({
      claims: {
        runId: "r1",
        crewId: "c1",
        responsibilityId: "resp",
        goalId: "goal",
        authMode: "service-only",
        allowedTools: ["posthog.queryHogQL"],
        budgetCapUsd: 5,
        iat: 1,
        exp: 100,
      },
      injectedSecret: "phx_test#12345",
      args: { query: "SELECT user_id, count() FROM events GROUP BY user_id", limit: 200 },
    })) as {
      rows: unknown[][];
      totalRows: number;
      rowsReturned: number;
      truncated: boolean;
      hasMore: boolean;
    };
    expect(fullRes.rows).toHaveLength(75);
    expect(fullRes.totalRows).toBe(75);
    expect(fullRes.rowsReturned).toBe(75);
    expect(fullRes.truncated).toBe(false);

    const cappedRes = (await hogql?.handler({
      claims: {
        runId: "r2",
        crewId: "c1",
        responsibilityId: "resp",
        goalId: "goal",
        authMode: "service-only",
        allowedTools: ["posthog.queryHogQL"],
        budgetCapUsd: 5,
        iat: 1,
        exp: 100,
      },
      injectedSecret: "phx_test#12345",
      args: { query: "SELECT user_id, count() FROM events GROUP BY user_id", limit: 25 },
    })) as {
      rows: unknown[][];
      totalRows: number;
      rowsReturned: number;
      truncated: boolean;
    };
    expect(cappedRes.rows).toHaveLength(25);
    expect(cappedRes.totalRows).toBe(75);
    expect(cappedRes.rowsReturned).toBe(25);
    expect(cappedRes.truncated).toBe(true);
  });

  it("executes live Python Code-Mode scripts over loopback HorizonProxyServer with short-lived read-only JWT, zero leaked secrets, write blocking, and immediate revocation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-codemode-live-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const rows65 = Array.from({ length: 65 }, (_, i) => [
      i % 2 === 0 ? "enterprise" : "self_serve",
      i + 1,
    ]);
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/api/projects/9988/query/")) {
        return new Response(
          JSON.stringify({
            columns: ["tier", "sessions"],
            results: rows65,
            hasMore: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const vault = createEncryptedHostVault(dir);
    vault.setNamed("posthog", "phx_super_secret_token#9988");
    vault.setNamed("slack", "xoxb_super_secret_slack_token");

    const state = createInitialWorkbenchState();
    const crew = makeTestCrew({
      autonomy: "propose",
      fleet: {
        triggers: [],
        scripts: [{ id: "s_promoted", path: "scripts/promoted_write.py", runsLast7d: 0 }],
        agents: [],
        actions: [],
      },
    });
    const bridge = createCodeModeBridge({
      secretVault: vault,
      getState: () => ({ ...state, crews: [crew] }),
      getMcpServers: () => [],
      getOrgModel: () => ({
        provider: "openai",
        mode: "api_key",
        model: "gpt-4.1",
        monthlyCapUsd: 50,
      }),
      fetchImpl: mockFetch,
      allowLiveCli: false,
    });
    cleanups.push(() => bridge.close());

    const sandboxManager = createSandboxManager({
      dataDir: dir,
      secretVault: vault,
      sandboxRegistry: createSandboxProviderRegistry(mockFetch),
      getPools: () => state.sandboxPools,
      getControlPlaneUrl: () => "http://127.0.0.1:4310",
      fetchImpl: mockFetch,
      codeModeBridge: bridge,
      skipContainerProbes: true,
    });
    cleanups.push(() => sandboxManager.disposeAll());

    // 1. Ad-hoc Python script: reads 65 PostHog rows via horizon_rpc, aggregates in Python,
    //    confirms zero raw secrets in os.environ, and verifies write tool is strictly blocked (403)!
    await sandboxManager.fs(crew, {
      op: "write",
      path: "analysis/cohort_check.py",
      content: [
        "import json, os, horizon_rpc",
        "env_dump = ' '.join(f'{k}={v}' for k, v in os.environ.items())",
        "leaked = ('phx_super_secret_token' in env_dump) or ('xoxb_super_secret_slack_token' in env_dump)",
        "tools = [t['name'] for t in horizon_rpc.list_tools()]",
        "resp = horizon_rpc.call('posthog.queryHogQL', {'query': 'SELECT tier, sessions FROM cohorts', 'limit': 200})",
        "rows = resp['result']['rows']",
        "totals = {}",
        "for tier, count in rows:",
        "    totals[tier] = totals.get(tier, 0) + count",
        "write_blocked = None",
        "try:",
        "    horizon_rpc.call('slack.postMessage', {'channel': 'C1', 'text': 'should fail'})",
        "except horizon_rpc.ProxyError as exc:",
        "    write_blocked = {'status': exc.status, 'code': exc.code}",
        "print(json.dumps({'rowCount': len(rows), 'totals': totals, 'leaked': leaked, 'tools': tools, 'writeBlocked': write_blocked}))",
      ].join("\n"),
    });

    const adhocOut = await sandboxManager.runCode(crew, {
      path: "analysis/cohort_check.py",
      timeoutSec: 20,
    });
    expect(adhocOut.exitCode).toBe(0);
    const parsed = adhocOut.json as {
      rowCount: number;
      totals: Record<string, number>;
      leaked: boolean;
      tools: string[];
      writeBlocked: { status: number; code: string } | null;
    };
    expect(parsed.rowCount).toBe(65);
    expect(parsed.totals.enterprise).toBeGreaterThan(0);
    expect(parsed.totals.self_serve).toBeGreaterThan(0);
    expect(parsed.leaked).toBe(false);
    expect(parsed.tools).toContain("posthog.queryHogQL");
    expect(parsed.tools).not.toContain("slack.postMessage");
    expect(parsed.writeBlocked).toEqual({ status: 403, code: "tool_not_allowed" });

    // Token MUST be revoked immediately upon runCode completion!
    const meta = adhocOut.codeMode as { runId: string; promotedScript: boolean };
    expect(meta.promotedScript).toBe(false);
    expect(bridge.isRunRevoked(meta.runId)).toBe(true);

    // 2. Promoted script under scripts/ in `propose` autonomy tier: write tool hits Action Firewall
    //    and returns clean `403 requires_inbox_approval` instead of bypassing guardrails!
    await sandboxManager.fs(crew, {
      op: "write",
      path: "scripts/promoted_write.py",
      content: [
        "import json, horizon_rpc",
        "err = None",
        "try:",
        "    horizon_rpc.call('slack.postMessage', {'channel': 'C1', 'text': 'hello'})",
        "except horizon_rpc.ProxyError as exc:",
        "    err = {'status': exc.status, 'code': exc.code}",
        "print(json.dumps({'err': err}))",
      ].join("\n"),
    });
    const promotedOut = await sandboxManager.runCode(crew, {
      path: "scripts/promoted_write.py",
      timeoutSec: 20,
    });
    expect(promotedOut.exitCode).toBe(0);
    expect((promotedOut.json as { err: { status: number; code: string } }).err).toEqual({
      status: 403,
      code: "requires_inbox_approval",
    });
    const promotedMeta = promotedOut.codeMode as { runId: string; promotedScript: boolean };
    expect(promotedMeta.promotedScript).toBe(true);
    expect(bridge.isRunRevoked(promotedMeta.runId)).toBe(true);
  });

  it("records Inbox rulings, steering nudges, and GitHub PR webhooks into OUTCOMES.jsonl and feeds them + score trends + backlog + authoritative steering to Meta-Loop forensics", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-outcomes-forensics-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const cp = createHorizonControlPlane({
      dataDir: dir,
      skipCliProbes: true,
      allowLiveCli: false,
      requireSignedWebhooks: false,
    });
    cleanups.push(() => cp.close());
    const baseUrl = await cp.listen(0);

    // Use a fixture crew subscribed to webhook events.
    const state0 = cp.getState();
    const targetCrew = state0.crews[0];
    if (!targetCrew) {
      throw new Error("Fixture crew missing");
    }
    const crewDir = join(dir, "crews", crewSlug(targetCrew.id));

    // Seed a backlog item + stale MEMORY.md so contradictions & feedback attachment both trigger
    upsertBacklogItem(
      crewDir,
      {
        title: "Stabilize webhook delivery retries",
        status: "implementing",
        existingPriorArt: "Checked existing retry worker in jobs/webhook.ts",
        prUrl: "https://github.com/acme/app/pull/88",
      },
      1_765_000_000_000,
    );
    writeFileSync(
      join(crewDir, "MEMORY.md"),
      "Current heuristic targets 20 hours/week threshold for escalation.\n",
      "utf8",
    );

    // 1. Live steering nudge -> records `steering_correction` to OUTCOMES.jsonl
    const nudgeRes = await fetch(
      `${baseUrl}/api/crews/${encodeURIComponent(targetCrew.id)}/nudge`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "Use 10 hours/week threshold instead of 20 hours/week." }),
      },
    );
    expect(nudgeRes.status).toBe(200);

    // 2. Inbox resolution -> records `inbox_rejected` / `inbox_edited` to OUTCOMES.jsonl
    const openInbox = state0.inbox.find((i) => i.crewId === targetCrew.id && i.status === "open");
    if (openInbox) {
      const resolveRes = await fetch(
        `${baseUrl}/api/inbox/${encodeURIComponent(openInbox.id)}/resolve`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            decision: "reject",
            resolutionNote: "Do not email customers directly without account owner review",
            crystallizeToMemory: true,
          }),
        },
      );
      expect(resolveRes.status).toBe(200);
    }

    // Keep webhook delivery enabled for the fixture crew.
    const patchRes = await fetch(`${baseUrl}/api/crews/${encodeURIComponent(targetCrew.id)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "active" }),
    });
    expect(patchRes.status).toBe(200);

    // The webhook alone and a backlog URL do not establish who shipped the PR.
    const prUrl = "https://github.com/acme/app/pull/88";
    const payload = JSON.stringify({
      action: "closed",
      repository: { full_name: "acme/app" },
      sender: { login: "reviewer1" },
      pull_request: {
        number: 88,
        title: "Stabilize webhook delivery retries",
        merged: true,
        html_url: prUrl,
      },
    });
    cp.secretVault.setNamed("webhook:github", "fixture");
    const sendMerge = () =>
      fetch(`${baseUrl}/api/webhooks/github`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "pull_request",
          "x-hub-signature-256": `sha256=${createHmac("sha256", "fixture").update(payload).digest("hex")}`,
        },
        body: payload,
      });
    expect((await sendMerge()).status).toBe(200);
    expect(readOutcomeLog(crewDir).some((o) => o.kind === "pr_merged")).toBe(false);

    // The sent outbox binds an approved write to the original session and item.
    const session = cp.daemon.listSessions(targetCrew.id).at(-1);
    const item = readBacklog(crewDir).find((i) => i.prUrl === prUrl);
    if (!session || !item) throw new Error("Missing webhook session or work item");
    const result = { repo: "acme/app", pullNumber: 88, url: prUrl };
    cp.store.saveOutbox({
      idempotencyKey: "approved-pr",
      runId: session.sessionId,
      stepKey: "inbox",
      actionType: "github.createPullRequest",
      idempotent: false,
      status: "sent",
      result,
      updatedAt: Date.now(),
    });
    recordSentDelivery(
      crewDir,
      item.id,
      "github.createPullRequest",
      { repo: result.repo },
      result,
      "approved-pr",
      Date.now(),
    );
    expect((await sendMerge()).status).toBe(200);
    expect((await sendMerge()).status).toBe(200);
    expect(readOutcomeLog(crewDir).filter((o) => o.kind === "pr_merged")).toMatchObject([
      { harnessVersion: session.configVersion, backlogItemId: item.id },
    ]);
    expect(readBacklog(crewDir).find((b) => b.id === item.id)?.status).toBe("delivered");

    const outcomes = readOutcomeLog(crewDir, 20);
    expect(outcomes.some((o) => o.kind === "steering_correction")).toBe(true);
    if (openInbox) {
      expect(outcomes.some((o) => o.kind === "inbox_rejected")).toBe(true);
    }

    // 4. Meta-Loop Forensic Digest surfaces scoreBreakdown + low-signal-research alert,
    //    OUTCOMES.jsonl, BACKLOG.json, and active human steering + learned rules!
    const lowSignalSessions: readonly SessionRecord[] = [
      {
        sessionId: "sess_1",
        crewId: targetCrew.id,
        configVersion: "v1.0.0",
        startedAtMs: 1_765_000_001_000,
        mode: "live",
        scope: "service",
        events: [],
        outcome: {
          passed: true,
          primaryScore: 0.2,
          counterMetric: 0,
          summary: "Read docs again without writing backlog or code.",
          scoreLabel: "low-signal-research",
          scoreBreakdown: {
            executionHygiene: 0.2,
            discoveryRigor: 0,
            deliveryVerification: 0,
            outcomeFeedback: 0,
          },
        },
      },
      {
        sessionId: "sess_2",
        crewId: targetCrew.id,
        configVersion: "v1.0.0",
        startedAtMs: 1_765_000_002_000,
        mode: "live",
        scope: "service",
        events: [],
        outcome: {
          passed: true,
          primaryScore: 0.2,
          counterMetric: 0,
          summary: "Another read-only research pass.",
          scoreLabel: "low-signal-research",
          scoreBreakdown: {
            executionHygiene: 0.2,
            discoveryRigor: 0,
            deliveryVerification: 0,
            outcomeFeedback: 0,
          },
        },
      },
    ];

    const latestCrew = cp.getState().crews.find((c) => c.id === targetCrew.id) ?? targetCrew;
    const digest = buildForensicDigest(
      {
        getState: () => cp.getState(),
        crew: latestCrew,
        sessions: lowSignalSessions,
        dataDir: dir,
        wiki: cp.wiki,
        secretVault: cp.secretVault,
        mcpServers: [],
      },
      [],
    );

    expect(digest).toContain("low-signal-research");
    expect(digest).toContain("OUTCOMES.jsonl");
    expect(digest).toContain("steering_correction");
    expect(digest).toContain("BACKLOG.json");
    expect(digest).toContain("Stabilize webhook delivery retries");
    expect(digest).toContain("Authoritative Learned Rules & Inbox Rulings");
    expect(digest).toContain("10 hours/week");
  });
});
