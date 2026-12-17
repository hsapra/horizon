#!/usr/bin/env node
/**
 * Real Browser-to-Local-Server E2E Verification (Phase 4 Outcome Ownership)
 *
 * Boots an isolated local Horizon Control Plane serving the built Workbench UI
 * (`apps/workbench/dist`) backed by a temporary dataDir and stubbed external
 * services (OpenAI LLM + Slack API — zero real credentials or outbound network).
 *
 * Drives real headless Chromium via Playwright (`scripts/e2e-browser-driver.py`):
 *  1. Completes real onboarding (`#setup`) in the browser.
 *  2. Creates a noncoding Support Operations crew in NewCrewChat & inspects pending launch.
 *  3. Rejects an invalid launch (ambiguous non-numeric target) and verifies UI never shows running.
 *  4. Approves a valid launch and verifies server-acknowledged persistence.
 *  5. Triggers a crew run (`Run now`) and verifies 0 external Slack writes before approval.
 *  6. Restarts the local Control Plane server on the exact same dataDir & port mid-approval.
 *  7. Resolves the approval in Inbox, reloads the browser, and inspects the confirmed receipt
 *     and grounded measured KPI result (value, target, status, coverage, freshness, evidence, owner, next action).
 *  8. Verifies that approving an orphaned Inbox approval with a missing payload fails cleanly
 *     and never displays successful execution.
 *
 * Usage:
 *   npm run test:e2e:browser
 *   node scripts/e2e-browser-outcomes.mjs [--screenshots-dir /path/to/dir]
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");
const STATIC_DIR = join(REPO_ROOT, "apps", "workbench", "dist");

if (!existsSync(join(STATIC_DIR, "index.html"))) {
  console.error(
    `Built Workbench UI missing at ${STATIC_DIR}. Run "make build" before running test:e2e:browser.`,
  );
  process.exit(2);
}

const { createHorizonControlPlane } = await import(
  join(REPO_ROOT, "apps", "server", "dist", "server.js")
);

function parseArgs(argv) {
  let screenshotsDir = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--screenshots-dir" && argv[i + 1]) {
      screenshotsDir = resolve(argv[i + 1]);
      i += 1;
    }
  }
  return { screenshotsDir };
}

const { screenshotsDir: customScreenshotsDir } = parseArgs(process.argv.slice(2));
const dataDir = mkdtempSync(join(tmpdir(), "horizon-e2e-browser-"));
const screenshotsDir = customScreenshotsDir ?? join(dataDir, "screenshots");
mkdirSync(screenshotsDir, { recursive: true });

let nowMsValue = 1_765_900_000_000;
let externalSlackPostCount = 0;
let llmTurn = 0;
let activeCp = null;
let boundPort = 0;
let adminToken = "e2e_local_admin_token";

function makeStubFetch() {
  return async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

    // 1. Stubbed OpenAI API (models probe + chat completions)
    if (url.includes("api.openai.com/v1/models")) {
      return new Response(JSON.stringify({ data: [{ id: "gpt-4o-mini" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.includes("api.openai.com")) {
      const bodyText = typeof init?.body === "string" ? init.body : "";
      const parsed = bodyText ? JSON.parse(bodyText) : {};
      const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
      const systemText = messages.map((m) => String(m.content ?? "")).join("\n");

      // Crew planner call
      if (systemText.includes("Synthesize a concrete, domain-accurate Horizon CrewPlan")) {
        const planJson = {
          name: "Support Escalation Crew",
          domain: "account-management",
          goalSummary:
            "Keep open support escalations under 5 and post verified updates to #support-ops",
          kpis: [
            {
              id: "m-open-escalations",
              label: "Open support escalations",
              target: "< 5 escalations",
              direction: "lower_is_better",
              targetValue: 5,
              unit: "escalations",
              baselineValue: 12,
              source: "slack.readChannel",
              population: "all #support-ops escalation threads",
              window: "7d",
              minCoverage: 0.8,
              maxAgeMs: 86_400_000,
            },
          ],
          sources: ["slack.readChannel"],
          trigger: { kind: "event", label: "Inbound escalation in #support-ops" },
          scripts: [
            {
              path: "scripts/check_escalations.py",
              does: "Check open escalation count and flag breaches",
            },
          ],
          agents: [
            {
              name: "Escalation Owner",
              role: "Triages escalations and drafts stakeholder updates",
            },
          ],
          guardrails: ["Ask an owner in Inbox before posting any external update to #support-ops"],
          scenarios: [
            {
              account: "Urgent escalation spike",
              situation: "A new escalation arrives in #support-ops without an assigned owner",
              action: "Ask an owner in Inbox before posting to #support-ops",
              copy: "Holding the #support-ops escalation summary for owner review.",
            },
            {
              account: "Routine status update",
              situation: "Open escalation count drops within target",
              action: "Draft concise verified update for approval",
              copy: "Escalations dropped to 2 open items, well below the 5-item ceiling.",
            },
          ],
          dailyBudgetUsd: 30,
        };
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify(planJson) } }],
            usage: { prompt_tokens: 180, completion_tokens: 220 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      // Action Firewall guardrail evaluator (do not advance crew runner llmTurn)
      if (systemText.includes("Action Firewall evaluator")) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    decision: "require_approval",
                    trippedGuardrail:
                      "Ask an owner in Inbox before posting any external update to #support-ops",
                    reason:
                      "Active guardrail requires human owner approval before posting externally to #support-ops.",
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 70, completion_tokens: 40 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      // Inbox brief composer call (do not advance crew runner llmTurn)
      if (systemText.includes("You write short, crystal-clear Inbox messages")) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    title: "Post verified escalation summary to #support-ops",
                    summary:
                      "Support Escalation Crew inspected #support-ops and verified 2 open escalations (within the < 5 target).\n\nApproving will post the concise status update to #support-ops.",
                    proposedAction: "Post verified escalation summary to #support-ops",
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 90, completion_tokens: 70 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      // Non-runner background calls (e.g. wiki librarian / compactor): reply neutrally
      if (!systemText.includes("kpiReadings") && !systemText.includes('"action"')) {
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: "{}" } }],
            usage: { prompt_tokens: 20, completion_tokens: 5 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      // Live crew runner turns: read Slack -> propose guarded Slack write -> finish with grounded KPI
      llmTurn += 1;
      let step;
      if (llmTurn === 1) {
        step = {
          type: "tool_call",
          tool: "slack.readChannel",
          args: { channel: "C_SUPPORT_OPS", limit: 20 },
          reason: "Inspect current open escalations in #support-ops",
        };
      } else if (llmTurn === 2) {
        step = {
          type: "tool_call",
          tool: "slack.postMessage",
          args: {
            channel: "C_SUPPORT_OPS",
            text: "Verified escalation summary: 2 open escalations (< 5 target).",
          },
          reason: "Post verified escalation status update to #support-ops",
        };
      } else {
        step = {
          type: "final",
          status: "waiting",
          summary:
            "Observed 2 open escalations in #support-ops (below < 5 target) and queued the stakeholder update in Inbox for approval.",
          overallProgress:
            "Measured 2 open escalations from #support-ops; update awaits Inbox approval.",
          nextStep: "Wait for Inbox approval of #support-ops escalation summary.",
          waitingReason: "Waiting for human Inbox approval before posting to #support-ops",
          waitingDependency: "inbox_approval",
          kpiReadings: {
            "m-open-escalations": {
              value: 2,
              unit: "escalations",
              display: "2 escalations",
              evidence: "Counted 2 open escalations in #support-ops (100% channel coverage)",
              measuredAtMs: nowMsValue,
              sampleSize: 2,
              populationSize: 2,
              source: "slack.readChannel",
              sourceRevision: "slack_rev_1",
            },
          },
        };
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify(step) } }],
          usage: { prompt_tokens: 160, completion_tokens: 90 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    // 2. Stubbed Slack Web API
    if (url.includes("slack.com/api/auth.test")) {
      return new Response(
        JSON.stringify({ ok: true, team: "Acme Stub Slack", user: "horizon-bot" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("slack.com/api/conversations.list")) {
      return new Response(
        JSON.stringify({
          ok: true,
          channels: [{ id: "C_SUPPORT_OPS", name: "support-ops", is_private: false }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("slack.com/api/conversations.history")) {
      return new Response(
        JSON.stringify({
          ok: true,
          messages: [
            {
              ts: "1765900001.000100",
              user: "U_OPS1",
              text: "Escalation #101: billing sync delay",
            },
            {
              ts: "1765900002.000200",
              user: "U_OPS2",
              text: "Escalation #102: SSO metadata refresh",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("slack.com/api/chat.postMessage")) {
      const postBody = typeof init?.body === "string" ? JSON.parse(init.body) : {};
      // Distinguish Horizon's Slack Inbox notification card (Block Kit `blocks`) from the guarded
      // external crew write action (`slack.postMessage` with plain `text` payload).
      if (!Array.isArray(postBody.blocks)) {
        externalSlackPostCount += 1;
      }
      return new Response(
        JSON.stringify({
          ok: true,
          channel: postBody.channel ?? "C_SUPPORT_OPS",
          ts: `1765900100.000${externalSlackPostCount}`,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    return new Response(JSON.stringify({ ok: false, error: `unmocked_url:${url}` }), {
      status: 502,
      headers: { "content-type": "application/json" },
    });
  };
}

async function startControlPlane(port = 0) {
  const cp = createHorizonControlPlane({
    dataDir,
    staticDir: STATIC_DIR,
    nowMs: () => nowMsValue,
    fetchImpl: makeStubFetch(),
    autoStartDaemon: false,
    allowLiveCli: false,
    skipCliProbes: true,
    adminToken,
  });
  const baseUrl = await cp.listen(port, "127.0.0.1");
  const parsedPort = Number(new URL(baseUrl).port);
  boundPort = parsedPort;
  adminToken = cp.adminToken;
  activeCp = cp;
  return baseUrl;
}

async function configureStubProviders(baseUrl) {
  const headers = {
    "content-type": "application/json",
    authorization: `Bearer ${adminToken}`,
  };
  const r1 = await fetch(`${baseUrl}/api/models/test`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      provider: "openai",
      mode: "api_key",
      apiKey: "sk-e2e-stub-key",
      save: true,
    }),
  });
  if (!r1.ok) {
    throw new Error(`Failed to configure stub model key: ${r1.status} ${await r1.text()}`);
  }
  const r2 = await fetch(`${baseUrl}/api/models/config`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      provider: "openai",
      mode: "api_key",
      model: "gpt-4o-mini",
    }),
  });
  if (!r2.ok) {
    throw new Error(`Failed to save stub org model: ${r2.status} ${await r2.text()}`);
  }
  const r3 = await fetch(`${baseUrl}/api/connectors/test`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      connector: "slack",
      mode: "token",
      token: "xoxb-e2e-stub-slack",
      save: true,
    }),
  });
  if (!r3.ok) {
    throw new Error(`Failed to configure stub Slack connector: ${r3.status} ${await r3.text()}`);
  }
}

const baseUrl = await startControlPlane(0);
await configureStubProviders(baseUrl);

// Local test-control server so Playwright can trigger a real Control Plane restart mid-approval,
// query external side-effect counts, and inject an orphaned historical approval without payload.
const controllerServer = createServer(async (req, res) => {
  const send = (status, data) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(data));
  };
  try {
    if (req.method === "GET" && req.url === "/__test/stats") {
      send(200, {
        externalSlackPostCount,
        crews: activeCp ? activeCp.getState().crews.map((c) => ({ id: c.id, name: c.name })) : [],
        openApprovals: activeCp
          ? activeCp
              .getState()
              .inbox.filter((i) => i.category === "approval" && i.status === "open")
              .map((i) => ({ id: i.id, title: i.title }))
          : [],
      });
      return;
    }
    if (req.method === "POST" && req.url === "/__test/restart") {
      if (activeCp) {
        await activeCp.close();
        activeCp = null;
      }
      nowMsValue += 30_000;
      const restartedUrl = await startControlPlane(boundPort);
      send(200, { ok: true, baseUrl: restartedUrl, restartedAtMs: nowMsValue });
      return;
    }
    if (req.method === "POST" && req.url === "/__test/inject-orphaned-approval") {
      if (!activeCp) {
        send(500, { ok: false, error: "no_cp" });
        return;
      }
      const state = activeCp.getState();
      const firstCrew = state.crews[0];
      const orphanId = "inb_orphaned_lost_payload";
      const orphanItem = {
        id: orphanId,
        crewId: firstCrew?.id ?? "crew/support-escalation-crew",
        crewName: firstCrew?.name ?? "Support Escalation Crew",
        category: "approval",
        title: "Orphaned legacy approval (payload lost)",
        summary:
          "Legacy approval item whose persisted execution payload was lost before approval. Must fail closed and never display successful execution.",
        proposedAction: "Post update to #support-ops",
        contextEntity: "escalation/legacy-999",
        assignedTo: "Ada Park",
        assignedRole: "Org Admin",
        createdAt: "2m ago",
        status: "open",
        pausedBy: "Ask an owner in Inbox before posting any external update to #support-ops",
      };
      // Write directly into persisted workbench state WITHOUT creating a RuntimeStore approval record
      const { loadPersistedData, savePersistedData } = await import(
        join(REPO_ROOT, "apps", "server", "dist", "persistence.js")
      );
      const persisted = loadPersistedData(dataDir);
      if (persisted) {
        savePersistedData(dataDir, {
          ...persisted,
          state: {
            ...persisted.state,
            inbox: [orphanItem, ...persisted.state.inbox.filter((i) => i.id !== orphanId)],
          },
        });
      }
      // Restart Control Plane so state loads cleanly with the orphaned Inbox item
      await activeCp.close();
      activeCp = null;
      await startControlPlane(boundPort);
      send(200, { ok: true, orphanId });
      return;
    }
    send(404, { error: "not_found" });
  } catch (err) {
    send(500, { error: err instanceof Error ? err.message : String(err) });
  }
});

await new Promise((resolveListen) => controllerServer.listen(0, "127.0.0.1", resolveListen));
const ctrlAddr = controllerServer.address();
const controlUrl = `http://127.0.0.1:${typeof ctrlAddr === "object" && ctrlAddr ? ctrlAddr.port : 0}`;

const driverPath = join(REPO_ROOT, "scripts", "e2e-browser-driver.py");
let exitCode = 1;
try {
  exitCode = await new Promise((resolveExit) => {
    const child = spawn("python3", [driverPath, baseUrl, controlUrl, screenshotsDir], {
      stdio: "inherit",
      env: { ...process.env },
    });
    child.on("close", (code) => resolveExit(code ?? 1));
    child.on("error", (err) => {
      console.error("Failed to spawn Playwright Python driver:", err);
      resolveExit(2);
    });
  });
} finally {
  controllerServer.close();
  if (activeCp) {
    await activeCp.close().catch(() => undefined);
  }
  if (!customScreenshotsDir) {
    rmSync(dataDir, { recursive: true, force: true });
  }
}

process.exit(exitCode);
