import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Crew, HorizonWorkbenchState } from "@horizon/core";
import { afterEach, describe, expect, it } from "vitest";
import { buildLiveConnectorTools, invokeLiveTool } from "./runner-connectors.js";
import { scriptedOpenAiReply } from "./scripted-openai.js";
import { type HorizonControlPlane, createHorizonControlPlane } from "./server.js";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) {
      await fn();
    }
  }
});

function authHeaders(token: string, extra?: Record<string, string>): Record<string, string> {
  return {
    "content-type": "application/json",
    authorization: `Bearer ${token}`,
    ...(extra ?? {}),
  };
}

function makeCrew(id: string, name: string, overrides?: Partial<Crew>): Crew {
  return {
    id,
    name,
    domain: "revenue",
    summary: `Autonomously run ${name}`,
    status: "active",
    autonomy: "guarded",
    modelTier: "balanced",
    harnessVersion: "v1.0.0",
    monthlySavingsUsd: 0,
    evalPassRate: 100,
    dailyBudgetUsd: 15,
    spentTodayUsd: 0,
    sandboxPoolId: "pool-local-host",
    guardrails: ["Ask before posting externally"],
    responsibilities: [],
    collaborations: [],
    access: {
      owner: "Admin",
      activeUsers: 1,
      serviceConnectors: ["Slack"],
      personalConnectors: [],
      surfaces: ["Web"],
      sharedTeams: [],
      personalToSharedPolicy: "deny",
    },
    ...overrides,
  };
}

function signSlack(secret: string, tsSec: number, rawBody: string): Record<string, string> {
  const sig = `v0=${createHmac("sha256", secret).update(`v0:${tsSec}:${rawBody}`).digest("hex")}`;
  return {
    "x-slack-request-timestamp": String(tsSec),
    "x-slack-signature": sig,
  };
}

async function bootServer(opts?: {
  readonly dataDir?: string;
  readonly requireAuth?: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly nowMs?: () => number;
}) {
  const dataDir = opts?.dataDir ?? mkdtempSync(join(tmpdir(), "horizon-charter-"));
  const ownsDir = !opts?.dataDir;
  const cp: HorizonControlPlane = createHorizonControlPlane({
    dataDir,
    requireAuth: opts?.requireAuth ?? true,
    skipCliProbes: true,
    ...(opts?.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    ...(opts?.nowMs ? { nowMs: opts.nowMs } : {}),
  });
  const baseUrl = await cp.listen(0);
  cleanups.push(async () => {
    await cp.close();
    if (ownsDir) {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
  return { cp, baseUrl, dataDir };
}

describe("crew charter ownership, team scoping, and two-way Slack Inbox", () => {
  it("persists ownerId, collaboratorIds, channels, and derived sharedTeams across restarts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-charter-persist-"));
    cleanups.push(async () => {
      rmSync(dir, { recursive: true, force: true });
    });

    const cp1 = createHorizonControlPlane({
      dataDir: dir,
      requireAuth: true,
      skipCliProbes: true,
    });
    const url1 = await cp1.listen(0);

    await fetch(`${url1}/api/org/setup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        orgName: "Northstar",
        adminName: "Dana Admin",
        teams: ["Sales", "RevOps", "Engineering"],
      }),
    });

    const priyaRes = await fetch(`${url1}/api/org/members`, {
      method: "POST",
      headers: authHeaders(cp1.adminToken),
      body: JSON.stringify({ name: "Priya Sharma", role: "builder", team: "Sales" }),
    });
    const priya = ((await priyaRes.json()) as { member: { id: string } }).member;

    const samRes = await fetch(`${url1}/api/org/members`, {
      method: "POST",
      headers: authHeaders(cp1.adminToken),
      body: JSON.stringify({ name: "Sam Patel", role: "member", team: "RevOps" }),
    });
    const sam = ((await samRes.json()) as { member: { id: string } }).member;

    const createRes = await fetch(`${url1}/api/crews`, {
      method: "POST",
      headers: authHeaders(cp1.adminToken),
      body: JSON.stringify({
        crew: makeCrew("crew/leads", "Lead Qualifier", {
          ownerId: priya.id,
          collaboratorIds: [sam.id],
          channels: ["leads"],
        }),
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { crew: Crew };
    expect(created.crew.ownerId).toBe(priya.id);
    expect(created.crew.collaboratorIds).toEqual([sam.id]);
    expect(created.crew.channels).toEqual(["#leads"]);
    expect(created.crew.access.sharedTeams).toEqual(["Sales", "RevOps"]);
    expect(created.crew.access.activeUsers).toBe(2);

    // Patch channels & collaborators
    const patchRes = await fetch(`${url1}/api/crews/${encodeURIComponent("crew/leads")}`, {
      method: "PATCH",
      headers: authHeaders(cp1.adminToken),
      body: JSON.stringify({
        channels: ["#leads", "revops-alerts"],
      }),
    });
    expect(patchRes.status).toBe(200);
    await cp1.close();

    // Restart control plane and confirm persistence
    const cp2 = createHorizonControlPlane({
      dataDir: dir,
      requireAuth: true,
      skipCliProbes: true,
    });
    const url2 = await cp2.listen(0);
    cleanups.push(async () => {
      await cp2.close();
    });

    const stateRes = await fetch(`${url2}/api/state`, {
      headers: authHeaders(cp2.adminToken),
    });
    const state = (await stateRes.json()) as HorizonWorkbenchState;
    const restored = state.crews.find((c) => c.id === "crew/leads");
    expect(restored?.ownerId).toBe(priya.id);
    expect(restored?.collaboratorIds).toEqual([sam.id]);
    expect(restored?.channels).toEqual(["#leads", "#revops-alerts"]);
    expect(restored?.access.sharedTeams).toEqual(["Sales", "RevOps"]);
  });

  it("scopes team connectors strictly to owner + collaborators' teams and never leaks unrelated teams", async () => {
    const { cp } = await bootServer();
    cp.secretVault.setNamed("team:sales:hubspot", "hs_sales_secret");
    cp.secretVault.setNamed("team:revops:slack", "xoxb_revops_secret");
    cp.secretVault.setNamed("team:engineering:github", "ghp_eng_secret");

    const seenHeaders: string[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const auth =
        (init?.headers as Record<string, string> | undefined)?.authorization ??
        (init?.headers as Record<string, string> | undefined)?.Authorization ??
        "";
      seenHeaders.push(`${String(input)}|${auth}`);
      return new Response(JSON.stringify({ ok: true, results: [], channels: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const tools = buildLiveConnectorTools({
      secretVault: cp.secretVault,
      mcpServers: [],
      fetchImpl: mockFetch,
      teamIds: ["Sales", "RevOps"],
    });

    const toolNames = [...tools.keys()];
    expect(toolNames.some((n) => n.startsWith("hubspot."))).toBe(true);
    expect(toolNames.some((n) => n.startsWith("slack."))).toBe(true);
    expect(toolNames.some((n) => n.startsWith("github."))).toBe(false);

    const slackList = tools.get("slack.listChannels");
    expect(slackList).toBeDefined();
    if (slackList) {
      const invoked = await invokeLiveTool({
        def: slackList.def,
        runId: "run-1",
        crew: undefined,
        crewId: "crew/leads",
        args: {},
        secretVault: cp.secretVault,
        nowSec: Math.floor(Date.now() / 1000),
        teamIds: ["Sales", "RevOps"],
      });
      expect(invoked.ok).toBe(true);
    }
    expect(seenHeaders.some((h) => h.includes("xoxb_revops_secret"))).toBe(true);
    expect(seenHeaders.some((h) => h.includes("ghp_eng_secret"))).toBe(false);
  });

  it("routes Inbox items to crew.ownerId (respecting @mention first) and injects team context into prompts", async () => {
    const capturedPrompts: string[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("api/chat") || url.includes("openai.com")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          messages?: { role: string; content: string }[];
        };
        const userMsg = body.messages?.find((m) => m.role === "user")?.content ?? "";
        capturedPrompts.push(userMsg);
        return scriptedOpenAiReply(
          init,
          JSON.stringify({
            type: "final",
            status: "needs_human_input",
            action: "Confirm enterprise routing",
            summary: "Need confirmation on EMEA lead threshold",
            inboxQuestion: "Should EMEA accounts under 50 seats auto-route to Sales?",
            nextCheckSeconds: 300,
          }),
          { prompt_tokens: 100, completion_tokens: 50 },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const { cp, baseUrl } = await bootServer({ fetchImpl: mockFetch });
    await fetch(`${baseUrl}/api/org/setup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        orgName: "Northstar",
        adminName: "Dana Admin",
        teams: ["Sales", "RevOps", "Engineering"],
      }),
    });
    cp.secretVault.setNamed("llm:openai", "sk-test");
    await fetch(`${baseUrl}/api/models/config`, {
      method: "POST",
      headers: authHeaders(cp.adminToken),
      body: JSON.stringify({ provider: "openai", mode: "api_key", model: "gpt-4o-mini" }),
    });

    const priya = (
      (await (
        await fetch(`${baseUrl}/api/org/members`, {
          method: "POST",
          headers: authHeaders(cp.adminToken),
          body: JSON.stringify({ name: "Priya Sharma", role: "builder", team: "Sales" }),
        })
      ).json()) as { member: { id: string } }
    ).member;
    const sam = (
      (await (
        await fetch(`${baseUrl}/api/org/members`, {
          method: "POST",
          headers: authHeaders(cp.adminToken),
          body: JSON.stringify({ name: "Sam Patel", role: "member", team: "RevOps" }),
        })
      ).json()) as { member: { id: string } }
    ).member;

    // 1. Crew owned by Priya (not orgMembers[0] Dana), collaborating with Sam in #leads
    await fetch(`${baseUrl}/api/crews`, {
      method: "POST",
      headers: authHeaders(cp.adminToken),
      body: JSON.stringify({
        crew: makeCrew("crew/owner-route", "Inbound Router", {
          ownerId: priya.id,
          collaboratorIds: [sam.id],
          channels: ["#leads"],
          guardrails: ["Never send cold sequences to active customers"],
        }),
      }),
    });

    const tick1 = await fetch(
      `${baseUrl}/api/crews/${encodeURIComponent("crew/owner-route")}/tick`,
      {
        method: "POST",
        headers: authHeaders(cp.adminToken),
        body: "{}",
      },
    );
    expect(tick1.status).toBe(200);

    const state1 = (await (
      await fetch(`${baseUrl}/api/state`, { headers: authHeaders(cp.adminToken) })
    ).json()) as HorizonWorkbenchState;
    const inbox1 = state1.inbox.find((i) => i.crewId === "crew/owner-route");
    expect(inbox1?.assignedTo).toBe("Priya Sharma");

    // Verify prompt includes Owner, Collaborators, Channels, Authorized Team Connectors
    expect(capturedPrompts[0]).toContain("Crew Ownership & Team Collaborators:");
    expect(capturedPrompts[0]).toContain("Owner: Priya Sharma");
    expect(capturedPrompts[0]).toContain("Collaborators: Sam Patel (RevOps)");
    expect(capturedPrompts[0]).toContain("Channels: #leads");
    expect(capturedPrompts[0]).toContain("Authorized Team Connectors: Sales, RevOps");

    // 2. Crew with @Sam guardrail routes to Sam even though Priya is owner
    await fetch(`${baseUrl}/api/crews`, {
      method: "POST",
      headers: authHeaders(cp.adminToken),
      body: JSON.stringify({
        crew: makeCrew("crew/mention-route", "Discount Guard", {
          ownerId: priya.id,
          collaboratorIds: [sam.id],
          guardrails: ["Ask @Sam before approving discounts above 15%"],
        }),
      }),
    });

    const tick2 = await fetch(
      `${baseUrl}/api/crews/${encodeURIComponent("crew/mention-route")}/tick`,
      {
        method: "POST",
        headers: authHeaders(cp.adminToken),
        body: "{}",
      },
    );
    expect(tick2.status).toBe(200);
    const state2 = (await (
      await fetch(`${baseUrl}/api/state`, { headers: authHeaders(cp.adminToken) })
    ).json()) as HorizonWorkbenchState;
    const inbox2 = state2.inbox.find((i) => i.crewId === "crew/mention-route");
    expect(inbox2?.assignedTo).toBe("Sam Patel");
  });

  it("supports Slack directory import, outbound Inbox mirroring, signed Block Kit approvals, thread replies, and proactive channel updates", async () => {
    const slackCalls: { readonly method: string; readonly body: Record<string, unknown> }[] = [];
    let llmCallIdx = 0;

    const fixedNowMs = 1_750_000_000_000;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("slack.com/api/users.list")) {
        return new Response(
          JSON.stringify({
            ok: true,
            members: [
              {
                id: "U_PRIYA",
                name: "priya",
                deleted: false,
                is_bot: false,
                profile: {
                  real_name: "Priya Sharma",
                  email: "priya@northstar.dev",
                  title: "Sales Lead",
                },
              },
              {
                id: "U_BOT",
                name: "horizon",
                deleted: false,
                is_bot: true,
                profile: { real_name: "Horizon Bot" },
              },
              {
                id: "USLACKBOT",
                name: "slackbot",
                deleted: false,
                is_bot: false,
                profile: { real_name: "Slackbot" },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("slack.com/api/conversations.list")) {
        return new Response(
          JSON.stringify({
            ok: true,
            channels: [
              { id: "C_LEADS", name: "leads", is_private: false, is_archived: false },
              { id: "C_ARCHIVED", name: "old", is_private: false, is_archived: true },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("slack.com/api/chat.postMessage")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        slackCalls.push({ method: "chat.postMessage", body });
        return new Response(
          JSON.stringify({
            ok: true,
            channel: body.channel ?? "C_LEADS",
            ts: `1750000000.000${slackCalls.length}`,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("slack.com/api/chat.update")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        slackCalls.push({ method: "chat.update", body });
        return new Response(JSON.stringify({ ok: true, ts: body.ts }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("openai.com")) {
        llmCallIdx += 1;
        // Call 1: crew requests a slack.postMessage write (blocked by guardrail -> creates approval InboxItem)
        // Call 2: guardrail gate evaluates write -> require_approval
        // Call 3: crew finishes step after write queued -> final
        // Call 4: crew asks a known_unknown question
        // Call 5: crew makes proactive progress -> posts update to #leads
        let content: string;
        if (llmCallIdx === 1) {
          content = JSON.stringify({
            type: "tool_call",
            tool: "slack.postMessage",
            args: { channel: "C_LEADS", text: "Qualified enterprise lead: Acme Corp" },
            reason: "Notify sales channel about new enterprise lead",
          });
        } else if (llmCallIdx === 2) {
          content = JSON.stringify({
            decision: "require_approval",
            trippedGuardrail: "Ask before posting externally",
            reason: "Posting externally to Slack requires human approval",
          });
        } else if (llmCallIdx === 3) {
          content = JSON.stringify({
            type: "final",
            status: "progressed",
            action: "Queued Acme Corp lead alert",
            summary: "Queued external Slack post for approval",
            nextCheckSeconds: 300,
          });
        } else if (llmCallIdx === 4) {
          content = JSON.stringify({
            type: "final",
            status: "needs_human_input",
            action: "Clarify ICP minimum ARR",
            summary: "Need minimum ARR cutoff for Tier A leads",
            inboxQuestion: "What is our minimum ARR cutoff for Tier A enterprise leads?",
            nextCheckSeconds: 300,
          });
        } else {
          content = JSON.stringify({
            type: "final",
            status: "progressed",
            action: "Enriched 12 inbound leads",
            summary: "Scored 12 inbound accounts and updated lead playbooks.",
            overallProgress: "12 inbound accounts scored; 4 qualified for Sales follow-up.",
            nextCheckSeconds: 300,
          });
        }
        return scriptedOpenAiReply(init, content, { prompt_tokens: 80, completion_tokens: 40 });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const { cp, baseUrl } = await bootServer({
      fetchImpl: mockFetch,
      nowMs: () => fixedNowMs,
    });
    await fetch(`${baseUrl}/api/org/setup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        orgName: "Northstar",
        adminName: "Dana Admin",
        teams: ["Sales", "RevOps"],
      }),
    });

    cp.secretVault.setNamed("slack", "xoxb_live_test");
    cp.secretVault.setNamed("webhook:slack", "slack_signing_secret");
    cp.secretVault.setNamed("llm:openai", "sk-test");
    await fetch(`${baseUrl}/api/models/config`, {
      method: "POST",
      headers: authHeaders(cp.adminToken),
      body: JSON.stringify({ provider: "openai", mode: "api_key", model: "gpt-4o-mini" }),
    });

    // 1. Fetch Slack directory & import Priya
    const dirRes = await fetch(`${baseUrl}/api/connectors/slack/directory`, {
      headers: authHeaders(cp.adminToken),
    });
    expect(dirRes.status).toBe(200);
    const dir = (await dirRes.json()) as {
      connected: boolean;
      members: { slackUserId: string; name: string; email?: string }[];
      channels: { id: string; name: string }[];
    };
    expect(dir.connected).toBe(true);
    expect(dir.members).toHaveLength(1);
    expect(dir.members[0]?.slackUserId).toBe("U_PRIYA");
    expect(dir.channels).toEqual([{ id: "C_LEADS", name: "leads", isPrivate: false }]);

    const importRes = await fetch(`${baseUrl}/api/org/members/import-slack`, {
      method: "POST",
      headers: authHeaders(cp.adminToken),
      body: JSON.stringify({
        members: [
          {
            slackUserId: "U_PRIYA",
            name: "Priya Sharma",
            email: "priya@northstar.dev",
            role: "builder",
            team: "Sales",
          },
        ],
      }),
    });
    expect(importRes.status).toBe(200);
    const imported = (await importRes.json()) as {
      imported: { id: string; slackUserId: string; email: string; team: string }[];
    };
    const priyaId = imported.imported[0]?.id ?? "";
    expect(imported.imported[0]?.slackUserId).toBe("U_PRIYA");
    expect(imported.imported[0]?.email).toBe("priya@northstar.dev");
    expect(imported.imported[0]?.team).toBe("Sales");

    // 2. Create crew owned by Priya on #leads & trigger tick that queues an approval write
    await fetch(`${baseUrl}/api/crews`, {
      method: "POST",
      headers: authHeaders(cp.adminToken),
      body: JSON.stringify({
        crew: makeCrew("crew/slack-leads", "Sales Qualifier", {
          ownerId: priyaId,
          channels: ["#leads"],
          guardrails: ["Ask before posting externally"],
        }),
      }),
    });

    const tick1 = await fetch(
      `${baseUrl}/api/crews/${encodeURIComponent("crew/slack-leads")}/tick`,
      { method: "POST", headers: authHeaders(cp.adminToken), body: "{}" },
    );
    expect(tick1.status).toBe(200);

    // Outbound Inbox mirroring posted Block Kit card with approve/decline buttons & saved slackMessageTs
    const state1 = (await (
      await fetch(`${baseUrl}/api/state`, { headers: authHeaders(cp.adminToken) })
    ).json()) as HorizonWorkbenchState;
    const approvalItem = state1.inbox.find((i) => i.category === "approval");
    expect(approvalItem?.assignedTo).toBe("Priya Sharma");
    expect(approvalItem?.slackChannelId).toBe("C_LEADS");
    expect(approvalItem?.slackMessageTs).toBeTruthy();

    const mirrorCall = slackCalls.find(
      (c) => c.method === "chat.postMessage" && Array.isArray(c.body.blocks),
    );
    expect(JSON.stringify(mirrorCall?.body.blocks)).toContain("horizon_inbox_approve");
    expect(JSON.stringify(mirrorCall?.body.blocks)).toContain("horizon_inbox_decline");
    expect(JSON.stringify(mirrorCall?.body.blocks)).toContain("<@U_PRIYA>");

    // 3. Stale timestamp (>5m) is rejected with 401 stale_timestamp
    const staleBody = new URLSearchParams({
      payload: JSON.stringify({
        type: "block_actions",
        user: { id: "U_PRIYA", name: "Priya Sharma" },
        actions: [{ action_id: "horizon_inbox_approve", value: approvalItem?.id }],
      }),
    }).toString();
    const staleRes = await fetch(`${baseUrl}/api/webhooks/slack`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...signSlack("slack_signing_secret", Math.floor(fixedNowMs / 1000) - 400, staleBody),
      },
      body: staleBody,
    });
    expect(staleRes.status).toBe(401);
    expect((await staleRes.json()) as { error: string }).toEqual({ error: "stale_timestamp" });

    // 4. Unmapped Slack user is rejected with 403 unauthorized_slack_user
    const unmappedBody = new URLSearchParams({
      payload: JSON.stringify({
        type: "block_actions",
        user: { id: "U_STRANGER", name: "External Person" },
        actions: [{ action_id: "horizon_inbox_approve", value: approvalItem?.id }],
      }),
    }).toString();
    const unmappedRes = await fetch(`${baseUrl}/api/webhooks/slack`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...signSlack("slack_signing_secret", Math.floor(fixedNowMs / 1000), unmappedBody),
      },
      body: unmappedBody,
    });
    expect(unmappedRes.status).toBe(403);

    const comment = JSON.stringify({
      type: "event_callback",
      event: {
        type: "message",
        user: "U_PRIYA",
        channel: approvalItem?.slackChannelId,
        thread_ts: approvalItem?.slackMessageTs,
        ts: "1750000001.0001",
        text: "Please stop.",
      },
    });
    const beforeComment = slackCalls.length;
    const commentRes = await fetch(`${baseUrl}/api/webhooks/slack`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...signSlack("slack_signing_secret", Math.floor(fixedNowMs / 1000), comment),
      },
      body: comment,
    });
    expect(commentRes.status).toBe(200);
    expect(cp.getState().inbox.find((i) => i.id === approvalItem?.id)?.status).toBe("open");
    expect(slackCalls).toHaveLength(beforeComment);

    // 5. Valid signed Block Kit approval by Priya resolves Inbox, executes pending write, and calls chat.update!
    const approveBody = new URLSearchParams({
      payload: JSON.stringify({
        type: "block_actions",
        user: { id: "U_PRIYA", name: "Priya Sharma" },
        container: {
          channel_id: approvalItem?.slackChannelId,
          message_ts: approvalItem?.slackMessageTs,
        },
        actions: [{ action_id: "horizon_inbox_approve", value: approvalItem?.id }],
      }),
    }).toString();
    const wrongCard = approveBody.replace("C_LEADS", "C_OTHER");
    const wrongCardRes = await fetch(`${baseUrl}/api/webhooks/slack`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...signSlack("slack_signing_secret", Math.floor(fixedNowMs / 1000), wrongCard),
      },
      body: wrongCard,
    });
    expect(wrongCardRes.status).toBe(403);
    const approveRes = await fetch(`${baseUrl}/api/webhooks/slack`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...signSlack("slack_signing_secret", Math.floor(fixedNowMs / 1000), approveBody),
      },
      body: approveBody,
    });
    expect(approveRes.status).toBe(200);
    const approveJson = (await approveRes.json()) as {
      ok: boolean;
      decision: string;
      executedWrite?: { tool: string };
    };
    expect(approveJson.ok).toBe(true);
    expect(approveJson.decision).toBe("approve");
    expect(approveJson.executedWrite?.tool).toBe("slack.postMessage");

    const updateCall = slackCalls.find((c) => c.method === "chat.update");
    expect(updateCall?.body.ts).toBe(approvalItem?.slackMessageTs);
    expect(String(updateCall?.body.text)).toContain("Approved by Priya Sharma");

    // 6. Tick 2 creates a known_unknown Inbox question mirrored to Slack -> threaded reply resolves it!
    const tick2 = await fetch(
      `${baseUrl}/api/crews/${encodeURIComponent("crew/slack-leads")}/tick`,
      { method: "POST", headers: authHeaders(cp.adminToken), body: "{}" },
    );
    expect(tick2.status).toBe(200);
    const state2 = (await (
      await fetch(`${baseUrl}/api/state`, { headers: authHeaders(cp.adminToken) })
    ).json()) as HorizonWorkbenchState;
    const questionItem = state2.inbox.find(
      (i) => i.category === "known_unknown" && i.status === "open",
    );
    expect(questionItem?.slackMessageTs).toBeTruthy();

    // Bot reply in thread is ignored
    const botReplyBody = JSON.stringify({
      type: "event_callback",
      event: {
        type: "message",
        bot_id: "B_HORIZON",
        channel: questionItem?.slackChannelId,
        thread_ts: questionItem?.slackMessageTs,
        ts: "1750000001.0001",
        text: "Auto-echo",
      },
    });
    const botReplyRes = await fetch(`${baseUrl}/api/webhooks/slack`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...signSlack("slack_signing_secret", Math.floor(fixedNowMs / 1000), botReplyBody),
      },
      body: botReplyBody,
    });
    expect(botReplyRes.status).toBe(200);
    expect((await botReplyRes.json()) as { ignored?: string }).toMatchObject({
      ignored: "bot_message",
    });

    // Real teammate thread reply resolves the open known_unknown item
    const threadReplyBody = JSON.stringify({
      type: "event_callback",
      event: {
        type: "message",
        user: "U_PRIYA",
        channel: questionItem?.slackChannelId,
        thread_ts: questionItem?.slackMessageTs,
        ts: "1750000002.0001",
        text: "Minimum ARR for Tier A is $50k.",
      },
    });
    const threadReplyRes = await fetch(`${baseUrl}/api/webhooks/slack`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...signSlack("slack_signing_secret", Math.floor(fixedNowMs / 1000), threadReplyBody),
      },
      body: threadReplyBody,
    });
    expect(threadReplyRes.status).toBe(200);
    expect((await threadReplyRes.json()) as { resolvedInboxItemId?: string }).toMatchObject({
      resolvedInboxItemId: questionItem?.id,
    });

    const state3 = (await (
      await fetch(`${baseUrl}/api/state`, { headers: authHeaders(cp.adminToken) })
    ).json()) as HorizonWorkbenchState;
    const resolvedQ = state3.inbox.find((i) => i.id === questionItem?.id);
    expect(resolvedQ?.status).toBe("resolved");
    expect(resolvedQ?.resolutionNote).toContain("Minimum ARR for Tier A is $50k.");

    // 7. Tick 3 makes proactive progress -> posts concise crew update to #leads
    const postCountBefore = slackCalls.filter((c) => c.method === "chat.postMessage").length;
    const tick3 = await fetch(
      `${baseUrl}/api/crews/${encodeURIComponent("crew/slack-leads")}/tick`,
      { method: "POST", headers: authHeaders(cp.adminToken), body: "{}" },
    );
    expect(tick3.status).toBe(200);
    const postMessages = slackCalls.filter((c) => c.method === "chat.postMessage");
    expect(postMessages.length).toBeGreaterThan(postCountBefore);
    const proactivePost = postMessages.at(-1);
    expect(proactivePost?.body.channel).toBe("C_LEADS");
    expect(String(proactivePost?.body.text)).toContain("Enriched 12 inbound leads");
  });

  it("uses the saved provider key for initial planning and previews offline without it", async () => {
    const requests: (string | null)[] = [];
    const { cp, baseUrl } = await bootServer({
      fetchImpl: async (_input, init) => {
        requests.push(new Headers(init?.headers).get("authorization"));
        return scriptedOpenAiReply(
          init,
          JSON.stringify({
            name: "Invoice Review",
            kpis: [
              { label: "Missing orders", target: "10%" },
              { label: "Review time", target: "< 5m" },
            ],
          }),
        );
      },
    });
    const headers = authHeaders(cp.adminToken);
    await fetch(`${baseUrl}/api/models/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({ provider: "openai", mode: "api_key", model: "gpt-4.1" }),
    });
    const plan = async () => {
      const res = await fetch(`${baseUrl}/api/crews/plan`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          goal: "Review invoices for missing purchase orders in < 5m. Include amounts up to 110% of estimate.",
        }),
      });
      expect(res.status).toBe(200);
      return res.json();
    };
    expect(await plan()).toMatchObject({
      source: "fallback",
      plan: { kpis: [{ target: "Tracked" }] },
    });
    expect(requests).toEqual([]);

    cp.secretVault.setNamed("llm:openai", "test-planner");
    expect(await plan()).toMatchObject({
      source: "llm",
      plan: {
        name: "Invoice Review",
        kpis: [
          { label: "Missing orders", target: "Tracked" },
          { label: "Review time", target: "< 5m" },
        ],
      },
    });
    expect(requests).toEqual(["Bearer test-planner"]);
  });

  it("refines a crew charter semantically via POST /api/crews/plan/refine with roster validation and zero regex parsing", async () => {
    const mockFetch: typeof fetch = async (input) => {
      if (String(input).includes("/chat/completions")) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    ownerId: "usr-2",
                    collaboratorIds: ["usr-1", "nonexistent-member-id"],
                    channels: ["#enterprise-leads"],
                    kpis: [{ label: "First response time", target: "< 5m" }],
                    guardrails: [
                      { text: "Never email enterprise accounts without Sam", enabled: true },
                    ],
                    dailyBudgetUsd: 40,
                    reply:
                      "Assigned the crew to the new owner, switched to #enterprise-leads, and added the < 5m response KPI.",
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 180, completion_tokens: 90 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const dir = mkdtempSync(join(tmpdir(), "horizon-refine-charter-"));
    cleanups.push(async () => {
      rmSync(dir, { recursive: true, force: true });
    });
    const cp = createHorizonControlPlane({
      dataDir: dir,
      fetchImpl: mockFetch,
      skipCliProbes: true,
      allowLiveCli: false,
      autoStartDaemon: false,
      enableEventPoller: false,
    });
    cleanups.push(() => cp.close());
    const baseUrl = await cp.listen(0);

    cp.secretVault.setNamed("llm:openai", "sk-test-refine");
    await fetch(`${baseUrl}/api/models/config`, {
      method: "POST",
      headers: authHeaders(cp.adminToken),
      body: JSON.stringify({ provider: "openai", mode: "api_key", model: "gpt-4.1" }),
    });

    const initialMembers = cp.getState().orgMembers;
    const ownerTarget = initialMembers[1] ?? initialMembers[0];
    const collabTarget = initialMembers[0];
    expect(ownerTarget).toBeDefined();
    expect(collabTarget).toBeDefined();

    const refineRes = await fetch(`${baseUrl}/api/crews/plan/refine`, {
      method: "POST",
      headers: authHeaders(cp.adminToken),
      body: JSON.stringify({
        plan: {
          name: "Lead Router",
          domain: "revenue",
          goal: "Route inbound leads",
          ownerId: collabTarget?.id,
          collaboratorIds: [],
          channels: ["#old-alerts"],
          kpis: [{ label: "Leads routed", target: "100%" }],
          sources: ["Slack"],
          trigger: { kind: "event", label: "Inbound lead" },
          scripts: [],
          agents: [],
          guardrails: [],
          scenarios: [],
          dailyBudgetUsd: 25,
        },
        message: "Have usr-2 lead this, replace #old-alerts with #enterprise-leads, track < 5m",
        slackChannels: ["#enterprise-leads", "#old-alerts"],
      }),
    });
    expect(refineRes.status).toBe(200);
    const refined = (await refineRes.json()) as {
      source: string;
      reply: string;
      plan: {
        ownerId?: string;
        collaboratorIds?: readonly string[];
        channels?: readonly string[];
        kpis: readonly { label: string; target: string }[];
        guardrails: readonly { text: string; enabled: boolean }[];
        dailyBudgetUsd?: number;
      };
    };
    expect(refined.source).toBe("llm");
    expect(refined.plan.channels).toEqual(["#enterprise-leads"]);
    // Invalid member IDs returned by a hallucinating model are strictly stripped against roster!
    expect(refined.plan.collaboratorIds).not.toContain("nonexistent-member-id");
    expect(refined.plan.kpis[0]).toEqual({ label: "First response time", target: "< 5m" });
    expect(refined.plan.dailyBudgetUsd).toBe(40);
  });

  it("auto-links existing members on Slack connect, falls back to public channels on missing groups:read, and surfaces scope warnings", async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("slack.com/api/auth.test")) {
        return new Response(JSON.stringify({ ok: true, team: "Northstar", user: "horizon-bot" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("slack.com/api/users.list")) {
        return new Response(
          JSON.stringify({
            ok: true,
            members: [
              {
                id: "U_ADMIN_1",
                name: "admin",
                profile: { real_name: "Maya Chen", email: "maya@northstar.dev" },
              },
              {
                id: "U_NEW_2",
                name: "alex",
                profile: { real_name: "Alex Rivera", email: "alex@northstar.dev" },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("types=public_channel,private_channel")) {
        return new Response(
          JSON.stringify({ ok: false, error: "missing_scope", needed: "groups:read" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("types=public_channel")) {
        return new Response(
          JSON.stringify({
            ok: true,
            channels: [{ id: "C_GENERAL", name: "general", is_private: false, is_archived: false }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const dir = mkdtempSync(join(tmpdir(), "horizon-slack-sync-"));
    cleanups.push(async () => {
      rmSync(dir, { recursive: true, force: true });
    });
    const cp = createHorizonControlPlane({
      dataDir: dir,
      fetchImpl: mockFetch,
      skipCliProbes: true,
      allowLiveCli: false,
      autoStartDaemon: false,
      enableEventPoller: false,
    });
    cleanups.push(() => cp.close());
    const baseUrl = await cp.listen(0);

    // Connect Slack via POST /api/connectors/test
    const connectRes = await fetch(`${baseUrl}/api/connectors/test`, {
      method: "POST",
      headers: authHeaders(cp.adminToken),
      body: JSON.stringify({ connector: "slack", token: "xoxb-test-token", scope: "service" }),
    });
    expect(connectRes.status).toBe(200);
    const connectJson = (await connectRes.json()) as { healthy: boolean };
    expect(connectJson.healthy).toBe(true);

    // Directory returns members, falls back to public channels, and reports groups:read warning
    const dirRes = await fetch(`${baseUrl}/api/connectors/slack/directory`, {
      headers: authHeaders(cp.adminToken),
    });
    expect(dirRes.status).toBe(200);
    const dirJson = (await dirRes.json()) as {
      connected: boolean;
      members: readonly { slackUserId: string; name: string }[];
      channels: readonly { id: string; name: string }[];
      warnings: readonly string[];
    };
    expect(dirJson.connected).toBe(true);
    expect(dirJson.members.map((m) => m.slackUserId)).toEqual(["U_ADMIN_1", "U_NEW_2"]);
    expect(dirJson.channels.map((c) => c.name)).toEqual(["general"]);
    expect(dirJson.warnings.some((w) => w.includes("groups:read"))).toBe(true);
  });
});
