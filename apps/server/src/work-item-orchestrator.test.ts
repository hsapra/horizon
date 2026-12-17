import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Crew,
  createInitialWorkbenchState,
  formatCapabilityRegistryPrompt,
} from "@horizon/core";
import { createRuntimeStore } from "@horizon/runtime";
import { createOrgWiki } from "@horizon/wiki";
import { afterEach, describe, expect, it } from "vitest";
import { buildCrewCapabilityRegistry } from "./capability-registry.js";
import { readBacklog } from "./crew-backlog.js";
import { executeCrewRun } from "./crew-runner.js";
import { crewSlug } from "./daemon-helpers.js";
import { DEFAULT_ORG_MODEL } from "./llm-adapter.js";
import { type BuiltInToolContext, executeBuiltInTool } from "./runner-tools.js";
import { createEncryptedHostVault } from "./vault.js";

const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
});

function parseMessages(init?: RequestInit): { role: string; content: string }[] {
  const body = JSON.parse(String(init?.body ?? "{}")) as {
    messages?: { role: string; content: string }[];
  };
  return body.messages ?? [];
}

function openAiJson(content: string): Response {
  return Response.json({
    choices: [{ message: { content } }],
    usage: { prompt_tokens: 120, completion_tokens: 80 },
  });
}

function makeNonEngineeringCrew(): Crew {
  const base = createInitialWorkbenchState().crews[0];
  if (!base) {
    throw new Error("Missing fixture crew");
  }
  const { devEnvironment: _ignoredDevEnv, ...rest } = base;
  return {
    ...rest,
    id: "crew_market_intel",
    name: "Market & Regulatory Monitor",
    summary: "Monitor regulatory updates and deliver verified weekly briefs to stakeholders.",
    goal: {
      headline: "Monitor agency filings and deliver verified weekly intelligence briefs",
      kpiLabel: "Verified briefs delivered",
      currentLabel: "0/week",
      targetLabel: "1/week",
      progress: 0,
      progressSummary: "Watching FDA and SEC filings",
      nextStep: "Send verified weekly brief",
    },
    access: {
      ...base.access,
      surfaces: ["Slack", "Email"],
      serviceConnectors: ["Gmail", "Slack"],
      personalConnectors: [],
      sharedTeams: [],
    },
    dailyBudgetUsd: 25,
    spentTodayUsd: 0,
    spentDate: "2026-12-16",
    nudges: [],
    guardrails: [],
  };
}

function makeEngineeringCrew(): Crew {
  const base = makeNonEngineeringCrew();
  return {
    ...base,
    id: "crew_bug_fixer",
    name: "Issue Resolver",
    summary: "Triage incoming bugs, implement fixes, verify tests, and open PRs.",
    access: {
      ...base.access,
      surfaces: ["Web"],
      serviceConnectors: ["GitHub"],
    },
  };
}

describe("Domain-agnostic orchestrator, Composable CapabilityRegistry & runtime-enforced WorkItem transitions", () => {
  it("composes self-describing capabilities with readiness dynamically without any hardcoded domain playbooks", () => {
    const nonEng = makeNonEngineeringCrew();
    const nonEngSnap = buildCrewCapabilityRegistry({
      crew: nonEng,
      hasSandbox: true,
      workspaceFiles: [],
      externalTools: [
        { name: "gmail.listMessages", effect: "read", description: "List emails" },
        { name: "gmail.sendEmail", effect: "write", description: "Send email" },
        { name: "slack.postMessage", effect: "write", description: "Post Slack message" },
      ],
    });
    expect(nonEngSnap.hasRepoTools).toBe(false);
    expect(nonEngSnap.capabilities.some((c) => c.id === "sandbox.repo")).toBe(false);
    expect(nonEngSnap.capabilities.some((c) => c.id === "ext.gmail.read")).toBe(true);
    expect(nonEngSnap.capabilities.some((c) => c.id === "ext.slack.write")).toBe(true);
    const nonEngPrompt = formatCapabilityRegistryPrompt(nonEngSnap.capabilities);
    expect(nonEngPrompt).toContain("AVAILABLE CAPABILITIES & READINESS");
    expect(nonEngPrompt).toContain("Gmail (read)");
    expect(nonEngPrompt).not.toContain("sandbox.devEnv");
    expect(nonEngPrompt).not.toContain("OPTIONAL PLAYBOOK");

    const eng = makeEngineeringCrew();
    const engSnap = buildCrewCapabilityRegistry({
      crew: eng,
      hasSandbox: true,
      workspaceFiles: [],
      externalTools: [
        { name: "github.listIssues", effect: "read", description: "List issues" },
        { name: "github.createPullRequest", effect: "write", description: "Open PR" },
      ],
    });
    expect(engSnap.hasRepoTools).toBe(true);
    const repoCap = engSnap.capabilities.find((c) => c.id === "sandbox.repo");
    expect(repoCap?.readiness).toBe("needs_setup");
    const engPrompt = formatCapabilityRegistryPrompt(engSnap.capabilities);
    expect(engPrompt).toContain("GitHub (actions)");
    expect(engPrompt).toContain("Repository & Dev Environment Isolation");
    expect(engPrompt).not.toContain("OPTIONAL PLAYBOOK — SOFTWARE ENGINEERING");
  });

  it("runs a non-engineering crew through runtime-enforced WorkItem gates (blocks unverified delivery, auto-records verify worker receipt, records live delivery, rejects replay delivery)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-noneng-workitem-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const crew = makeNonEngineeringCrew();
    const vault = createEncryptedHostVault(dir);
    vault.setNamed("llm:openai", "sk-test-workitems");
    vault.setNamed("slack", "xoxb-test-legal");
    const store = createRuntimeStore(join(dir, "runtime.json"));
    const wiki = createOrgWiki(join(dir, "org-wiki"));

    const leadSystemPrompts: string[] = [];
    const leadObservations: string[] = [];
    let leadTurn = 0;
    let verifierTurn = 0;
    let workItemId = "";

    const mockFetch: typeof fetch = async (url, init) => {
      if (String(url).includes("slack.com/api/chat.postMessage")) {
        return Response.json({ ok: true, channel: "C123", ts: "1765000001.000100" });
      }
      const msgs = parseMessages(init);
      const sys = msgs[0]?.content ?? "";

      // Independent verification worker branch: executes a real read tool before returning pass
      if (sys.includes("specialized worker in a Horizon crew fleet")) {
        verifierTurn += 1;
        if (verifierTurn === 1) {
          return openAiJson(
            JSON.stringify({
              type: "tool_call",
              tool: "work.getEvidence",
              reason: "Inspect durable work item and recorded evidence before signing off",
              args: { entityKey: workItemId },
            }),
          );
        }
        return openAiJson(
          JSON.stringify({
            type: "final",
            verdict: "pass",
            summary: "Verified all 3 cited federal register links return HTTP 200 and match brief.",
            findings: ["All citations match primary agency filings"],
          }),
        );
      }

      if (leadTurn === 0) {
        leadSystemPrompts.push(sys);
      }
      const lastUser = msgs.at(-1)?.content ?? "";
      leadObservations.push(lastUser);
      leadTurn += 1;

      if (leadTurn === 1) {
        return openAiJson(
          JSON.stringify({
            type: "tool_call",
            tool: "work.upsert",
            reason: "Register durable regulatory brief work item with explicit success criteria",
            args: {
              title: "Weekly FDA AI guidance digest",
              objective: "Compile and send verified regulatory brief to #legal-updates",
              status: "executing",
              priority: 5,
              evidence: ["Detected 2 new FDA SaMD draft guidance postings"],
              successCriteria: ["Primary filing URLs independently verified"],
            },
          }),
        );
      }

      // Extract generated work item id from turn-1 observation
      if (!workItemId) {
        const match = lastUser.match(/"id"\s*:\s*"(wi_[^"]+)"/);
        workItemId = match?.[1] ?? "";
      }

      if (leadTurn === 2) {
        // Attempt premature delivery BEFORE verification & live delivery receipt -> MUST be rejected by runtime!
        return openAiJson(
          JSON.stringify({
            type: "tool_call",
            tool: "work.upsert",
            reason: "Try marking delivered prematurely to prove runtime gate",
            args: {
              id: workItemId,
              title: "Weekly FDA AI guidance digest",
              status: "delivered",
            },
          }),
        );
      }

      if (leadTurn === 3) {
        // Log execution attempt and spawn independent verifier bound via entityKey = workItemId
        return openAiJson(
          JSON.stringify({
            type: "tool_call",
            tool: "work.recordAttempt",
            reason: "Record drafting attempt on durable work item",
            args: {
              id: workItemId,
              summary: "Compiled 2 FDA filings into brief draft",
              outcome: "succeeded",
              actor: "Lead",
            },
          }),
        );
      }

      if (leadTurn === 4) {
        return openAiJson(
          JSON.stringify({
            type: "tool_call",
            tool: "fleet.delegate",
            reason: "Spawn independent fresh-context verifier for the work item",
            args: {
              specialists: [
                {
                  role: "Source Verifier",
                  mode: "verify",
                  entityKey: workItemId,
                  task: "Independently verify all regulatory citations in the brief.",
                },
              ],
            },
          }),
        );
      }

      if (leadTurn === 5) {
        // Execute real external delivery through the host proxy BEFORE calling work.recordDelivery
        return openAiJson(
          JSON.stringify({
            type: "tool_call",
            tool: "slack.postMessage",
            reason: "Publish verified regulatory digest to #legal-updates",
            args: {
              channel: "C123",
              text: "Weekly FDA AI guidance digest (verified)",
            },
          }),
        );
      }

      if (leadTurn === 6) {
        return openAiJson(
          JSON.stringify({
            type: "tool_call",
            tool: "work.recordDelivery",
            reason:
              "Record host-attested live delivery receipt after independent verification passed",
            args: {
              id: workItemId,
              kind: "slack.postMessage",
              target: "#legal-updates",
              summary: "Delivered verified weekly FDA AI guidance digest",
              url: "https://acme.slack.com/archives/C123/p1765000001",
            },
          }),
        );
      }

      return openAiJson(
        JSON.stringify({
          type: "final",
          status: "progressed",
          action: "Delivered verified regulatory brief",
          summary: "Work item verified independently and delivered with live receipt.",
          nextCheckSeconds: 300,
        }),
      );
    };

    const runResult = await executeCrewRun({
      runId: "run_noneng_1",
      crew,
      assignee: { name: "Dana", role: "Lead" },
      dataDir: dir,
      nowMs: () => 1_765_000_000_000,
      store,
      wiki,
      secretVault: vault,
      pendingWrites: new Map(),
      mcpServers: [],
      orgModel: { ...DEFAULT_ORG_MODEL, provider: "openai", mode: "api_key", model: "gpt-4.1" },
      fetchImpl: mockFetch,
      allowLiveCli: false,
      maxSteps: 10,
    });

    expect(runResult.status).toBe("progressed");

    // 1. Non-engineering crew system prompt MUST NOT contain repo/devEnv tools or hardcoded playbooks
    const leadSys = leadSystemPrompts[0] ?? "";
    expect(leadSys).toContain("DURABLE WORK-ITEM LIFECYCLE");
    expect(leadSys).toContain("AVAILABLE CAPABILITIES & READINESS");
    expect(leadSys).not.toContain("OPTIONAL PLAYBOOK");
    expect(leadSys).not.toContain("GIT & PR WORKFLOW");
    expect(leadSys).not.toContain("sandbox.devEnv");
    expect(leadSys).not.toContain("sandbox.worktree");
    expect(leadSys).not.toContain("Playwright");

    // 2. Runtime rejected premature `delivered` transition on Turn 2
    const prematureRejectionObs = leadObservations[2] ?? "";
    expect(prematureRejectionObs).toContain("delivery_receipt_required");

    // 3. Durable state on disk holds attempts, auto-recorded live verification receipt, and live delivery receipt
    const crewDir = join(dir, "crews", crewSlug(crew.id));
    const items = readBacklog(crewDir);
    expect(items).toHaveLength(1);
    const saved = items[0];
    expect(saved?.id).toBe(workItemId);
    expect(saved?.status).toBe("delivered");
    expect(saved?.triedApproaches).toHaveLength(1);
    expect(saved?.triedApproaches[0]?.summary).toContain("FDA filings");
    expect(saved?.verificationStatus).toBe("passed");
    expect(saved?.verificationReceipts).toHaveLength(1);
    expect(saved?.verificationReceipts[0]?.provenance).toBe("recorded");
    expect(saved?.deliveryReceipts).toHaveLength(1);
    expect(saved?.deliveryReceipts[0]?.provenance).toBe("recorded");
    expect(saved?.deliveryReceipts[0]?.target).toBe("#legal-updates");

    // 4. Replay mode MUST reject `work.recordDelivery` so simulations never forge live delivery
    const replayCtx: BuiltInToolContext = {
      runId: "run_replay_check",
      crew,
      slug: crewSlug(crew.id),
      crewDir,
      dataDir: dir,
      goalHeadline: crew.goal?.headline ?? crew.summary,
      isReplay: true,
      currentPlan: "",
      currentMemory: "",
      harnessFiles: [],
      specialistSpecs: [],
      fleetModels: { lead: "gpt-4.1", specialist: "gpt-4.1-mini", fast: "gpt-4.1-mini" },
      wiki,
      wikiCaller: { teamIds: [] },
      orgModel: { ...DEFAULT_ORG_MODEL, provider: "openai", mode: "api_key", model: "gpt-4.1" },
      apiKey: "sk-test",
      fetchImpl: mockFetch,
      allowLiveCli: false,
      nowMs: () => 1_765_000_005_000,
      nextSeq: () => 1,
      addCostUsd: () => undefined,
      delegationDepth: 0,
      recordEvent: () => undefined,
      recordArtifact: () => undefined,
      recordSpecialist: () => undefined,
    };
    const replayDeliveryRes = await executeBuiltInTool(replayCtx, {
      tool: "work.recordDelivery",
      reason: "Attempt delivery in replay mode",
      args: {
        id: workItemId,
        kind: "message",
        target: "#legal-updates",
        summary: "Simulated post",
      },
    });
    expect(replayDeliveryRes.handled).toBe(true);
    if (replayDeliveryRes.handled) {
      const obs = replayDeliveryRes.observation as { ok: boolean; error: string };
      expect(obs.ok).toBe(false);
      expect(obs.error).toBe("simulated_delivery_rejected");
    }
  });

  it("dynamically composes GitHub/repo capabilities on the exact same orchestrator without hardcoded domain playbooks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-eng-workitem-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const crew = makeEngineeringCrew();
    const vault = createEncryptedHostVault(dir);
    vault.setNamed("llm:openai", "sk-test-eng");
    const store = createRuntimeStore(join(dir, "runtime.json"));
    const wiki = createOrgWiki(join(dir, "org-wiki"));

    let capturedSys = "";
    const mockFetch: typeof fetch = async (url, init) => {
      if (String(url).includes("slack.com/api/chat.postMessage")) {
        return Response.json({ ok: true, channel: "C123", ts: "1765000001.000100" });
      }
      const msgs = parseMessages(init);
      if (!capturedSys) {
        capturedSys = msgs[0]?.content ?? "";
      }
      return openAiJson(
        JSON.stringify({
          type: "final",
          status: "progressed",
          action: "Checked composed capabilities",
          summary: "Confirmed capability registry composed cleanly.",
          nextCheckSeconds: 300,
        }),
      );
    };

    const res = await executeCrewRun({
      runId: "run_eng_1",
      crew,
      assignee: { name: "Alex", role: "Engineer" },
      dataDir: dir,
      nowMs: () => 1_765_000_000_000,
      store,
      wiki,
      secretVault: vault,
      pendingWrites: new Map(),
      mcpServers: [],
      orgModel: { ...DEFAULT_ORG_MODEL, provider: "openai", mode: "api_key", model: "gpt-4.1" },
      fetchImpl: mockFetch,
      allowLiveCli: false,
      maxSteps: 4,
    });

    expect(res.status).toBe("progressed");
    expect(capturedSys).toContain("DURABLE WORK-ITEM LIFECYCLE");
    expect(capturedSys).toContain("AVAILABLE CAPABILITIES & READINESS");
    expect(capturedSys).not.toContain("OPTIONAL PLAYBOOK");
    expect(capturedSys).not.toContain("GIT & PR WORKFLOW");
  });
});
