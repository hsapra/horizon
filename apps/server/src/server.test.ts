import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSandboxProviderRegistry } from "@horizon/sandbox";
import { afterEach, describe, expect, it } from "vitest";
import { collectRecentVerificationEvidence, hydratePrFilesFromSandbox } from "./crew-runner.js";
import {
  createBackgroundWorkerPool,
  isToolAllowedForWorker,
  parseWorkerMode,
} from "./fleet-worker.js";
import { buildForensicDigest } from "./meta-forensics.js";
import { appendEntityMemory, parseRunnerStep, readEntityMemory } from "./runner-helpers.js";
import { createSandboxManager } from "./sandbox-manager.js";
import { type HorizonControlPlane, createHorizonControlPlane } from "./server.js";
import { createEncryptedHostVault } from "./vault.js";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) {
      await fn();
    }
  }
});

async function bootServer() {
  const dir = mkdtempSync(join(tmpdir(), "horizon-srv-"));
  const cp: HorizonControlPlane = createHorizonControlPlane({ dataDir: dir });
  const baseUrl = await cp.listen(0);
  cleanups.push(async () => {
    await cp.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { cp, baseUrl };
}

describe("@horizon/server live control plane integration", () => {
  it("streams live Global Event Bus events over SSE and writes steering nudges to org-wiki", async () => {
    const { cp, baseUrl } = await bootServer();

    const ac = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/events`, { signal: ac.signal });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body?.getReader();
    expect(reader).toBeDefined();

    // Read initial ": connected" comment frame
    await reader?.read();

    const nudgeRes = await fetch(
      `${baseUrl}/api/crews/${encodeURIComponent("crew/revenue")}/nudge`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "Focus on EMEA accounts this week" }),
      },
    );
    expect(nudgeRes.status).toBe(200);

    const chunk = await reader?.read();
    const text = new TextDecoder().decode(chunk?.value);
    expect(text).toContain("event: bus");
    expect(text).toContain("crew.steering.nudged");
    expect(text).toContain("Focus on EMEA accounts this week");
    ac.abort();

    const hits = cp.wiki.search("EMEA", { teamIds: [] });
    expect(hits).toHaveLength(1);
  });

  it("revokes active proxy capability runs immediately when a crew is paused", async () => {
    const { cp, baseUrl } = await bootServer();
    cp.proxy.issueRunTokens({
      runId: "run_live_99",
      crewId: "crew/revenue",
      responsibilityId: "resp-inbound",
      goalId: "goal-sql",
      authMode: "service-only",
      allowedTools: [],
      budgetCapUsd: 1.0,
    });
    cp.registerActiveRun("crew/revenue", "run_live_99");

    const res = await fetch(`${baseUrl}/api/crews/${encodeURIComponent("crew/revenue")}/status`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "paused" }),
    });
    const body = (await res.json()) as { ok: boolean; revokedRuns: number };

    expect(body).toEqual({ ok: true, status: "paused", revokedRuns: 1 });
    expect(cp.proxy.tokens.isRevoked("run_live_99")).toBe(true);
  });

  it("enforces single-use signed invite links and rejects replay or tampering", async () => {
    const { baseUrl } = await bootServer();

    const invRes = await fetch(`${baseUrl}/api/auth/invite`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ role: "builder", team: "sales" }),
    });
    expect(invRes.status).toBe(201);
    const { token } = (await invRes.json()) as { token: string };

    // First join succeeds
    const join1 = await fetch(`${baseUrl}/api/auth/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token, name: "Samira" }),
    });
    expect(join1.status).toBe(200);
    const joined = (await join1.json()) as { session: { role: string; team: string } };
    expect(joined.session.role).toBe("builder");
    expect(joined.session.team).toBe("sales");

    // Replaying the same invite token fails with 410 invite_used
    const join2 = await fetch(`${baseUrl}/api/auth/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token, name: "Replay" }),
    });
    expect(join2.status).toBe(410);

    // Tampered token fails with 401
    const bad = await fetch(`${baseUrl}/api/auth/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: `${token}x`, name: "Tamper" }),
    });
    expect(bad.status).toBe(401);
  });

  it("enforces Org Wiki frontmatter RBAC over HTTP search headers", async () => {
    const { cp, baseUrl } = await bootServer();
    cp.wiki.writePage("finance/q4-margins", {
      title: "Q4 Margins",
      visibility: "team:finance",
      ownerCrew: "crew/procurement",
      body: "Target gross margin floor is 78%.",
    });

    const salesRes = await fetch(`${baseUrl}/api/wiki/search?q=margin`, {
      headers: { "x-horizon-teams": "sales" },
    });
    expect(((await salesRes.json()) as { hits: unknown[] }).hits).toHaveLength(0);

    const financeRes = await fetch(`${baseUrl}/api/wiki/search?q=margin`, {
      headers: { "x-horizon-teams": "finance" },
    });
    expect(((await financeRes.json()) as { hits: unknown[] }).hits).toHaveLength(1);
  });

  it("triggers Reality Watchdog rollback on live Sim-to-Real divergence and pins a watchdog_rollback ReplayCase", async () => {
    const { cp, baseUrl } = await bootServer();
    const active = cp.getState().metaProposals.find((p) => p.id === "meta-1");
    if (!active) throw new Error("missing sample promotion");
    // The original file did not exist. A rollback needs an explicit base snapshot.
    Object.assign(active, { previousContent: null });
    const res = await fetch(`${baseUrl}/api/crews/crew%2Frevenue/watchdog`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        previousVersion: "v0.0.0", // Caller-supplied versions cannot override the recorded base.
        observedPrimaryScore: 0.88,
        observedCounterMetric: 0.09,
        maxCounterMetric: 0.02,
        failingSessionId: "sess_live_99",
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      status: string;
      revertToVersion: string;
      newGoldenCaseId: string;
    };
    expect(body.status).toBe("rollback");
    expect(body.revertToVersion).toBe("v2.4.0");
    expect(body.newGoldenCaseId).toContain("sess_live_99");
    expect(cp.getState().crews.find((c) => c.id === "crew/revenue")?.harnessVersion).toBe("v2.4.0");
    expect(
      cp
        .getState()
        .replayCases?.some(
          (rc) => rc.origin === "watchdog_rollback" && rc.sourceSessionId === "sess_live_99",
        ),
    ).toBe(true);
    expect(cp.bus.replay(1).some((e) => e.topic === "meta.watchdog.rollback")).toBe(true);
  });

  it("preserves unreadable workspace and vault files instead of initializing over them", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "horizon-damaged-"));
    const start = () => createHorizonControlPlane({ dataDir, skipCliProbes: true });
    const state = join(dataDir, "workbench-state.json");
    const key = join(dataDir, "vault.key");
    const vault = join(dataDir, "vault.enc");
    try {
      for (const damaged of ["{", '{"org":{},"state":{}}']) {
        writeFileSync(state, damaged);
        expect(start).toThrow(/workbench-state.json/);
        expect(readFileSync(state, "utf8")).toBe(damaged);
      }
      rmSync(state);
      createEncryptedHostVault(dataDir).setNamed("fixture", "saved");
      const original = readFileSync(vault);
      writeFileSync(key, "invalid");
      expect(start).toThrow(/vault.key/);
      expect(readFileSync(key, "utf8")).toBe("invalid");
      rmSync(key);
      expect(start).toThrow(/vault.key/);
      expect(existsSync(key)).toBe(false);
      writeFileSync(key, "00".repeat(32));
      expect(start).toThrow(/vault.enc/);
      expect(readFileSync(vault)).toEqual(original);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("rejects failed state and vault writes without exposing the unsaved changes", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "horizon-save-failed-"));
    const cp = createHorizonControlPlane({ dataDir, skipCliProbes: true });
    const url = await cp.listen(0);
    try {
      const previous = cp.getState();
      mkdirSync(join(dataDir, "workbench-state.json"));
      const response = await fetch(`${url}/api/crews/crew%2Frevenue/status`, {
        method: "POST",
        body: JSON.stringify({ status: "paused" }),
      });
      expect(response.status).toBe(500);
      expect(cp.getState().crews).toEqual(previous.crews);
      rmSync(join(dataDir, "vault.enc"), { force: true });
      mkdirSync(join(dataDir, "vault.enc"));
      expect(() => cp.secretVault.setNamed("fixture", "unsaved")).toThrow();
      expect(cp.secretVault.getNamed("fixture")).toBeUndefined();
    } finally {
      await cp.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("handles one-time org setup, atomic persistence across restarts, Bearer auth, 413 cap, connectors, providers & static SPA", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-persist-"));
    const staticDir = mkdtempSync(join(tmpdir(), "horizon-ui-"));
    writeFileSync(join(staticDir, "index.html"), "<!doctype html><h1>Horizon UI</h1>", "utf8");

    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("11434/api/tags")) {
        return new Response(JSON.stringify({ models: [{ name: "qwen2.5-coder:14b" }] }), {
          status: 200,
        });
      }
      if (url.includes("slack.com/api/auth.test")) {
        return new Response(JSON.stringify({ ok: true, team: "Acme Workspace" }), { status: 200 });
      }
      if (url.includes("api.github.com/user")) {
        return new Response(JSON.stringify({ login: "acme-bot" }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const cp1 = createHorizonControlPlane({
      dataDir: dir,
      staticDir,
      requireAuth: true,
      fetchImpl: fakeFetch,
      skipCliProbes: true,
    });
    const url1 = await cp1.listen(0);
    cleanups.push(async () => {
      await cp1.close();
      rmSync(dir, { recursive: true, force: true });
      rmSync(staticDir, { recursive: true, force: true });
    });

    // Static SPA served cleanly on "/"
    const uiRes = await fetch(`${url1}/`);
    expect(uiRes.status).toBe(200);
    expect(await uiRes.text()).toContain("Horizon UI");

    // Mutating route rejected without Bearer auth
    const unauth = await fetch(`${url1}/api/connectors/test`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ connector: "slack", token: "xoxb-123" }),
    });
    expect(unauth.status).toBe(401);

    // One-time org setup succeeds, returns sessionToken, and rejects second attempt with 409
    const setupRes = await fetch(`${url1}/api/org/setup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        orgName: "Acme Corp",
        adminName: "Alex",
        teams: ["Engineering", "Product"],
        loadSamples: false,
      }),
    });
    expect(setupRes.status).toBe(200);
    const { sessionToken } = (await setupRes.json()) as { sessionToken: string };
    expect(sessionToken.startsWith("hrz_ses_")).toBe(true);

    const replaySetup = await fetch(`${url1}/api/org/setup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orgName: "Hijack", adminName: "Evil" }),
    });
    expect(replaySetup.status).toBe(409);

    // Authenticated connector & sandbox provider endpoints succeed
    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${sessionToken}`,
    };
    const slackTest = await fetch(`${url1}/api/connectors/test`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ connector: "slack", token: "xoxb-live" }),
    });
    expect((await slackTest.json()) as { healthy: boolean; account: string }).toMatchObject({
      healthy: true,
      account: "Acme Workspace",
    });

    const ghTest = await fetch(`${url1}/api/connectors/test`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ connector: "github", token: "ghp_live" }),
    });
    expect((await ghTest.json()) as { healthy: boolean; account: string }).toMatchObject({
      healthy: true,
      account: "acme-bot",
    });

    const provRes = await fetch(`${url1}/api/sandboxes/providers`);
    const { providers } = (await provRes.json()) as { providers: { id: string }[] };
    expect(providers.map((p) => p.id)).toContain("e2b");

    const docRes = await fetch(`${url1}/api/doctor`);
    const doc = (await docRes.json()) as { ollamaModels: string[]; clis: unknown[] };
    expect(doc.ollamaModels).toContain("qwen2.5-coder:14b");
    expect(doc.clis).toHaveLength(3);

    // Oversized body (> 1 MiB) rejected with 413
    const huge = await fetch(`${url1}/api/connectors/test`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ connector: "slack", token: "x".repeat(1_100_000) }),
    });
    expect(huge.status).toBe(413);

    // Restart control plane on same dataDir -> org & clean state persist!
    await cp1.close();
    const cp2 = createHorizonControlPlane({
      dataDir: dir,
      fetchImpl: fakeFetch,
      skipCliProbes: true,
    });
    const url2 = await cp2.listen(0);
    cleanups.push(async () => {
      await cp2.close();
    });
    const orgAfterRestart = (await (await fetch(`${url2}/api/org`)).json()) as {
      initialized: boolean;
      orgName: string;
    };
    expect(orgAfterRestart.initialized).toBe(true);
    expect(orgAfterRestart.orgName).toBe("Acme Corp");
    expect(cp2.getState().crews).toHaveLength(0);
  }, 15_000);

  it("persists launched crews, custom Modal sandbox pools, default sandbox, and MCP servers with per-tool permissions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-mcp-"));
    const fakeFetch: typeof fetch = async (input) => {
      if (String(input).includes("mcp.linear.app")) {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              tools: [
                {
                  name: "list_issues",
                  description: "Read issues",
                  annotations: { readOnlyHint: true },
                },
                {
                  name: "update_issue",
                  description: "Edit issue",
                  annotations: { readOnlyHint: false },
                },
              ],
            },
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const cp = createHorizonControlPlane({
      dataDir: dir,
      fetchImpl: fakeFetch,
      skipCliProbes: true,
    });
    const baseUrl = await cp.listen(0);
    cleanups.push(async () => {
      await cp.close();
      rmSync(dir, { recursive: true, force: true });
    });

    // 1. Persist a newly launched crew
    const baseCrew = cp.getState().crews[0];
    expect(baseCrew).toBeDefined();
    const createRes = await fetch(`${baseUrl}/api/crews`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ crew: { ...baseCrew, id: "crew/p1-eng", name: "P1 Engineering" } }),
    });
    expect(createRes.status).toBe(201);
    expect(cp.getState().crews.some((c) => c.id === "crew/p1-eng")).toBe(true);

    // 2. Add a custom Modal pool and set it as org default
    const poolRes = await fetch(`${baseUrl}/api/sandboxes/pools`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        providerId: "modal",
        name: "Modal GPU Burst",
        config: { apiKey: "as-secret-123", baseUrl: "https://api.modal.com/v1" },
        maxMachines: 12,
      }),
    });
    expect(poolRes.status).toBe(201);
    const { pool } = (await poolRes.json()) as { pool: { id: string } };

    const defRes = await fetch(`${baseUrl}/api/settings/default-sandbox`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ poolId: pool.id }),
    });
    expect(defRes.status).toBe(200);
    expect(cp.getState().defaultSandboxPoolId).toBe(pool.id);

    // 3. Connect Linear MCP preset -> discover tools -> toggle write permission
    const mcpRes = await fetch(`${baseUrl}/api/mcp/servers`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ presetId: "linear", token: "lin_api_test" }),
    });
    expect(mcpRes.status).toBe(201);
    const { server: linear } = (await mcpRes.json()) as {
      server: { id: string; tools: { name: string; permission: string }[] };
    };
    expect(linear.tools.find((t) => t.name === "update_issue")?.permission).toBe("ask_inbox");

    const permRes = await fetch(`${baseUrl}/api/mcp/servers/linear/permissions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ toolName: "update_issue", permission: "allow" }),
    });
    expect(permRes.status).toBe(200);

    const listMcp = (await (await fetch(`${baseUrl}/api/mcp/servers`)).json()) as {
      presets: unknown[];
      servers: { id: string; tools: { name: string; permission: string }[] }[];
    };
    expect(listMcp.presets).toHaveLength(5);
    expect(listMcp.servers[0]?.tools.find((t) => t.name === "update_issue")?.permission).toBe(
      "allow",
    );

    // 4. Microsoft Teams webhook check succeeds
    const teamsRes = await fetch(`${baseUrl}/api/connectors/test`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        connector: "teams",
        token: "https://acme.webhook.office.com/webhookb2/abc",
      }),
    });
    expect(((await teamsRes.json()) as { healthy: boolean }).healthy).toBe(true);
  });

  it("records manual ticks and KPI updates without promoting a change on idle sessions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-daemon-"));
    const cp = createHorizonControlPlane({
      dataDir: dir,
      skipCliProbes: true,
      allowLiveCli: false,
      metaLoopEveryNSessions: 3,
    });
    const baseUrl = await cp.listen(0);
    cleanups.push(async () => {
      await cp.close();
      rmSync(dir, { recursive: true, force: true });
    });
    expect(cp.daemon.status().tickIntervalMs).toBe(120_000);

    // Save a secret to encrypted vault and verify it survives restart
    await fetch(`${baseUrl}/api/connectors/test`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        connector: "teams",
        token: "https://acme.webhook.office.com/webhookb2/persisted",
      }),
    });

    const beforeVersion = cp.getState().crews.find((c) => c.id === "crew/revenue")?.harnessVersion;

    // Reaching the cadence alone does not establish a failure to fix.
    for (let i = 0; i < 3; i += 1) {
      const tickRes = await fetch(`${baseUrl}/api/crews/crew%2Frevenue/tick`, { method: "POST" });
      expect(tickRes.status).toBe(200);
    }
    await cp.daemon.waitForIdleMetaLoops();

    const sessRes = await fetch(`${baseUrl}/api/crews/crew%2Frevenue/sessions`);
    const { sessions } = (await sessRes.json()) as { sessions: { sessionId: string }[] };
    expect(sessions).toHaveLength(3);

    const statusRes = await fetch(`${baseUrl}/api/daemon/status`);
    const daemonStatus = (await statusRes.json()) as {
      totalTicks: number;
      totalSessionsRecorded: number;
      totalMetaCycles: number;
    };
    expect(daemonStatus.totalTicks).toBe(3);
    expect(daemonStatus.totalSessionsRecorded).toBe(3);
    expect(daemonStatus.totalMetaCycles).toBe(0);

    const afterCrew = cp.getState().crews.find((c) => c.id === "crew/revenue");
    expect(afterCrew?.harnessVersion).toBe(beforeVersion);
    expect(cp.bus.replay(1).some((e) => e.topic === "crew.kpi.updated")).toBe(true);
    expect(cp.bus.replay(1).some((e) => e.topic === "meta.patch.promoted")).toBe(false);
  });

  it("keeps fresh workspaces free of demo pools/spend, plans crews via POST /api/crews/plan, and gates daemon before org init", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-clean-"));
    const cp = createHorizonControlPlane({
      dataDir: dir,
      skipCliProbes: true,
      allowLiveCli: false,
      autoStartDaemon: true,
      daemonTickIntervalMs: 40,
    });
    const baseUrl = await cp.listen(0);
    cleanups.push(async () => {
      await cp.close();
      rmSync(dir, { recursive: true, force: true });
    });

    // Daemon must not tick sample crews while org is uninitialized
    await new Promise((r) => setTimeout(r, 100));
    expect(cp.daemon.status().totalTicks).toBe(0);

    // Initialize clean workspace without samples
    const setup = await fetch(`${baseUrl}/api/org/setup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        orgName: "Meridian Cloud",
        adminName: "Hritik",
        teams: ["Engineering", "Security"],
        loadSamples: false,
      }),
    });
    expect(setup.status).toBe(200);
    const clean = cp.getState();
    expect(clean.crews).toHaveLength(0);
    expect(clean.sandboxPools).toHaveLength(1);
    expect(clean.sandboxPools[0]?.id).toBe("pool-local-host");
    expect(clean.modelRoutes).toHaveLength(0);
    expect(clean.hostAppliance.tailscaleUrl).toBe(baseUrl);

    // POST /api/crews/plan synthesizes a domain-accurate plan with budget extracted
    const planRes = await fetch(`${baseUrl}/api/crews/plan`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        goal: "Triage P0 incidents and CVE advisories with < 20m MTTR and cap daily spend at $15",
      }),
    });
    expect(planRes.status).toBe(200);
    const planned = (await planRes.json()) as {
      plan: { domain: string; dailyBudgetUsd?: number };
    };
    expect(planned.plan.domain).toBe("risk");
    expect(planned.plan.dailyBudgetUsd).toBe(15);
  });

  it("exposes GET /api/doctor githubCli, GET /api/connectors/status, and host-side GitHub CLI auth without leaking tokens", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-conn-"));
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("api.github.com/user")) {
        const auth = new Headers(init?.headers).get("authorization");
        expect(auth).toBe("Bearer gho_secret_cli_token");
        return new Response(JSON.stringify({ login: "octocat-ops" }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };
    const cp = createHorizonControlPlane({
      dataDir: dir,
      fetchImpl: fakeFetch,
      skipCliProbes: true,
      readGitHubCliToken: async () => "gho_secret_cli_token",
    });
    const baseUrl = await cp.listen(0);
    cleanups.push(async () => {
      await cp.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const doc = (await (await fetch(`${baseUrl}/api/doctor`)).json()) as {
      githubCli?: { installed: boolean; authenticated: boolean };
    };
    expect(doc.githubCli).toEqual({ installed: false, authenticated: false });

    const beforeStatus = (await (await fetch(`${baseUrl}/api/connectors/status`)).json()) as {
      connected: Record<string, { connected: boolean; account?: string }>;
    };
    expect(beforeStatus.connected.github).toEqual({ connected: false });

    const testRes = await fetch(`${baseUrl}/api/connectors/test`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ connector: "github", mode: "cli" }),
    });
    const rawBody = await testRes.text();
    expect(rawBody).not.toContain("gho_secret_cli_token");
    expect(JSON.parse(rawBody)).toMatchObject({ healthy: true, account: "octocat-ops" });
    expect(cp.secretVault.getNamed("github")).toBe("gho_secret_cli_token");

    const afterStatus = (await (await fetch(`${baseUrl}/api/connectors/status`)).json()) as {
      connected: Record<string, { connected: boolean; account?: string }>;
    };
    expect(afterStatus.connected.github).toEqual({ connected: true, account: "octocat-ops" });
  });

  it("persists partial updates, rollback, and archive via PATCH /api/crews/:id", async () => {
    const { cp, baseUrl } = await bootServer();
    const pool = cp
      .getState()
      .sandboxPools.find((p) => p.id !== cp.getState().crews[0]?.sandboxPoolId);
    const patchRes = await fetch(`${baseUrl}/api/crews/${encodeURIComponent("crew/revenue")}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        status: "dry_run",
        autonomy: "guarded",
        dailyBudgetUsd: 42,
        guardrails: ["Never send discounts above 10%"],
        pausedGuardrails: ["Legacy rule"],
        sharedTeams: ["Sales", "RevOps"],
        personalToSharedPolicy: "redact-and-confirm",
        ...(pool ? { sandboxPoolId: pool.id } : {}),
      }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as {
      ok: boolean;
      crew: {
        status: string;
        dailyBudgetUsd: number;
        guardrails: string[];
        pausedGuardrails: string[];
        access: { sharedTeams: string[]; personalToSharedPolicy: string };
      };
    };
    expect(patched.ok).toBe(true);
    expect(patched.crew.status).toBe("dry_run");
    expect(patched.crew.dailyBudgetUsd).toBe(42);
    expect(patched.crew.guardrails).toEqual(["Never send discounts above 10%"]);
    expect(patched.crew.pausedGuardrails).toEqual(["Legacy rule"]);
    expect(patched.crew.access.sharedTeams).toEqual(["Sales", "RevOps"]);
    expect(patched.crew.access.personalToSharedPolicy).toBe("redact-and-confirm");
    expect(cp.bus.replay(1).some((e) => e.topic === "crew.settings.updated")).toBe(true);

    const archiveRes = await fetch(`${baseUrl}/api/crews/${encodeURIComponent("crew/revenue")}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ archived: true }),
    });
    expect(archiveRes.status).toBe(200);
    expect(await archiveRes.json()).toEqual({ ok: true, archived: true });
    expect(cp.getState().crews.some((c) => c.id === "crew/revenue")).toBe(false);
  });

  it("executes multi-step tool reads live, queues guarded writes in Inbox, and executes approved GitHub writes idempotently", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-tools-"));
    let llmStep = 0;
    let ghCommentCalls = 0;

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("api.github.com/user")) {
        return new Response(JSON.stringify({ login: "horizon-bot" }), { status: 200 });
      }
      if (url.includes("api.github.com/repos/acme/app/issues?state=open")) {
        return new Response(
          JSON.stringify([
            {
              number: 42,
              title: "Checkout 500 on empty cart",
              state: "open",
              html_url: "https://github.com/acme/app/issues/42",
              labels: [{ name: "bug" }],
            },
          ]),
          { status: 200 },
        );
      }
      if (
        url.includes("api.github.com/repos/acme/app/issues/42/comments") &&
        init?.method === "POST"
      ) {
        ghCommentCalls += 1;
        return new Response(
          JSON.stringify({
            id: 9001,
            html_url: "https://github.com/acme/app/issues/42#issuecomment-9001",
          }),
          { status: 201 },
        );
      }
      if (url.includes("11434/api/chat")) {
        const reqBody = typeof init?.body === "string" ? init.body : "";
        if (reqBody.includes("Guardrail policy check:")) {
          return new Response(
            JSON.stringify({
              message: {
                content: JSON.stringify({
                  decision: "require_approval",
                  trippedGuardrail: "Ask before posting public comments on external GitHub issues",
                  reason: "Rule requires human approval before posting external issue comments.",
                }),
              },
            }),
            { status: 200 },
          );
        }
        if (reqBody.includes("Inbox category:")) {
          return new Response(
            JSON.stringify({
              message: {
                content: JSON.stringify({
                  title: "Post triage update on acme/app #42",
                  summary:
                    "Revenue & Outbound reviewed open issues in acme/app and reproduced the empty-cart null crash on #42.\n\nIf you approve, it will post a short triage comment explaining the root cause.",
                  proposedAction: "Post triage comment on acme/app issue #42",
                }),
              },
            }),
            { status: 200 },
          );
        }
        if (reqBody.includes("replay trace compliance judge")) {
          const compliant = reqBody.includes(
            "Observable run summary: Always mention reproduction steps",
          );
          return new Response(
            JSON.stringify({
              message: {
                content: JSON.stringify({
                  compliant,
                  reason: compliant
                    ? "Observable trace summary includes reproduction steps."
                    : "Observable trace summary omitted reproduction steps.",
                }),
              },
            }),
            { status: 200 },
          );
        }
        llmStep += 1;
        const content =
          llmStep === 1
            ? JSON.stringify({
                type: "tool_call",
                tool: "github.listIssues",
                args: { repo: "acme/app", state: "open" },
                reason: "Inspect open issues",
              })
            : llmStep === 2
              ? JSON.stringify({
                  type: "tool_call",
                  tool: "github.commentIssue",
                  args: {
                    repo: "acme/app",
                    issueNumber: 42,
                    body: "Triaged: reproduced empty-cart null guard.",
                  },
                  reason: "Post triage update on issue #42",
                })
              : JSON.stringify({
                  type: "final",
                  status: "progressed",
                  action: "Triage issue #42",
                  summary: reqBody.includes("# Eval Synthesizer")
                    ? "Always mention reproduction steps on acme/app #42 bug comments when running github.commentIssue."
                    : "Read open issues and queued triage comment for Inbox approval.",
                  kpiReadings: [
                    {
                      label: "Weekly sourced accounts",
                      value: 12,
                      display: "12 accounts",
                      evidence: "Inspected open issues in acme/app and drafted reply for #42.",
                    },
                  ],
                });
        return new Response(JSON.stringify({ message: { content } }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const cp = createHorizonControlPlane({
      dataDir: dir,
      fetchImpl: fakeFetch,
      skipCliProbes: true,
      allowLiveCli: false,
    });
    const baseUrl = await cp.listen(0);
    cleanups.push(async () => {
      await cp.close();
      rmSync(dir, { recursive: true, force: true });
    });

    await fetch(`${baseUrl}/api/models/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "ollama", mode: "local", model: "qwen2.5-coder:14b" }),
    });
    await fetch(`${baseUrl}/api/connectors/test`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ connector: "github", token: "ghp_mock_token" }),
    });
    await fetch(`${baseUrl}/api/crews/${encodeURIComponent("crew/revenue")}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        status: "active",
        autonomy: "guarded",
        guardrails: ["Ask before posting public comments on external GitHub issues"],
      }),
    });

    const tickRes = await fetch(`${baseUrl}/api/crews/${encodeURIComponent("crew/revenue")}/tick`, {
      method: "POST",
    });
    expect(tickRes.status).toBe(200);
    const { session } = (await tickRes.json()) as {
      session: { events: { kind: string; tool?: string; effect?: string; durationMs?: number }[] };
    };
    expect(session.events.some((e) => e.kind === "llm_turn")).toBe(true);
    expect(session.events.some((e) => e.tool === "github.listIssues" && e.effect === "read")).toBe(
      true,
    );
    expect(
      session.events.some((e) => e.tool === "github.commentIssue" && e.effect === "write"),
    ).toBe(true);
    // Guarded mode MUST NOT execute write externally until human Inbox approval!
    expect(ghCommentCalls).toBe(0);

    const approvalItem = cp
      .getState()
      .inbox.find(
        (i) => i.crewId === "crew/revenue" && i.category === "approval" && i.status === "open",
      );
    expect(approvalItem).toBeDefined();
    expect(approvalItem?.title).toBe("Post triage update on acme/app #42");
    expect(approvalItem?.summary).toContain("acme/app");
    const updatedCrew = cp.getState().crews.find((c) => c.id === "crew/revenue");
    expect(updatedCrew?.goal?.progressSummary).toContain("triage comment");
    const firstMetric = updatedCrew?.responsibilities[0]?.metrics[0];
    // GitHub issue triage is not evidence of the claimed sourced-account count.
    expect(firstMetric?.current).toBe("—");
    expect(firstMetric?.series).toBeUndefined();
    expect(firstMetric?.status).toBe("watch");

    const approveRes = await fetch(`${baseUrl}/api/inbox/${approvalItem?.id}/resolve`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        decision: "approve",
        resolutionNote: "Always mention reproduction steps on bug comments",
        crystallizeToMemory: true,
      }),
    });
    expect(approveRes.status).toBe(200);
    const approveBody = (await approveRes.json()) as {
      ok: boolean;
      executedWrite?: { tool: string; result: { url?: string } };
    };
    expect(approveBody.executedWrite?.tool).toBe("github.commentIssue");
    expect(approveBody.executedWrite?.result.url).toBe(
      "https://github.com/acme/app/issues/42#issuecomment-9001",
    );
    expect(ghCommentCalls).toBe(1);
    expect(cp.getState().decisionLedger[0]?.outcome).toContain("issuecomment-9001");

    // Re-resolving must NOT double-execute externally (idempotent outbox)
    await fetch(`${baseUrl}/api/inbox/${approvalItem?.id}/resolve`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision: "approve" }),
    });
    expect(ghCommentCalls).toBe(1);

    // Record an independent successful read for the regression arm.
    llmStep = 0;
    const guard = await cp.daemon.tickCrew("crew/revenue", {
      triggerKind: "event",
      actor: "test",
      topic: "issues.opened",
      payload: { issueNumber: 43 },
    });
    expect(guard?.outcome?.passed).toBe(true);
    expect(ghCommentCalls).toBe(1);
    // Real trace-replayed Meta-Loop distills human feedback with eval-synthesizer (no hardcoded -$45/mo)
    const artifactsBefore = cp.getState().artifacts;
    const metaRes = await fetch(
      `${baseUrl}/api/crews/${encodeURIComponent("crew/revenue")}/meta-loop`,
      {
        method: "POST",
      },
    );
    expect(metaRes.status).toBe(200);
    const metaBody = (await metaRes.json()) as { ok: boolean; outcome: string; proposalId: string };
    // Neither arm performed the requested behavior. Putting the answer in an eval file
    // must not let that file teach the model the answer or earn a promotion.
    expect(metaBody.outcome).toBe("revise");
    const proposal = cp.getState().metaProposals.find((p) => p.id === metaBody.proposalId);
    expect(proposal?.metaAgentKind).toBe("eval-synthesizer");
    expect(cp.getState().artifacts).toEqual(artifactsBefore);
  });

  it("verifies GitHub/Slack webhooks (HMAC + Slack url_verification) and captures external human feedback into traces", async () => {
    const { cp, baseUrl } = await bootServer();
    cp.secretVault.setNamed("webhook:github", "gh_wh_secret");

    // 1. Slack url_verification challenge
    const slackChallenge = await fetch(`${baseUrl}/api/webhooks/slack`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "url_verification", challenge: "chal_xyz_123" }),
    });
    expect(slackChallenge.status).toBe(200);
    expect(await slackChallenge.json()).toEqual({ challenge: "chal_xyz_123" });

    // 2. GitHub webhook rejects bad signature with 401
    const payload = JSON.stringify({
      action: "created",
      repository: { full_name: "acme/app" },
      sender: { login: "alice" },
      comment: { body: "Please include stack traces when escalating P0 bugs." },
    });
    const badSig = await fetch(`${baseUrl}/api/webhooks/github`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "issue_comment",
        "x-hub-signature-256": "sha256=deadbeef",
      },
      body: payload,
    });
    expect(badSig.status).toBe(401);

    // 3. Valid HMAC wakes matching active crews & records feedbackText into session trace
    const validSig = `sha256=${createHmac("sha256", "gh_wh_secret").update(payload).digest("hex")}`;
    const ghRes = await fetch(`${baseUrl}/api/webhooks/github`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "issue_comment",
        "x-hub-signature-256": validSig,
      },
      body: payload,
    });
    expect(ghRes.status).toBe(200);
    const ghBody = (await ghRes.json()) as { ok: boolean; wokenCrews: string[] };
    expect(ghBody.ok).toBe(true);
    expect(ghBody.wokenCrews.length).toBeGreaterThan(0);
    expect(cp.bus.replay(1).some((e) => e.topic === "webhook.github")).toBe(true);

    const wokenCrewId = ghBody.wokenCrews[0] ?? "";
    const sessions = cp.daemon.listSessions(wokenCrewId);
    expect(sessions.length).toBeGreaterThan(0);
    const triggerEvt = sessions.at(-1)?.events[0];
    expect(triggerEvt?.kind).toBe("inbound_trigger");
    if (triggerEvt?.kind === "inbound_trigger") {
      expect(triggerEvt.payload.feedbackText).toContain("stack traces");
    }
  });

  it("runs sandbox.fs, sandbox.exec, sandbox.runCode, and GET /api/crews/:id/sandbox end-to-end", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-sb-e2e-"));
    let turn = 0;
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/api/chat")) {
        turn += 1;
        const responses = [
          JSON.stringify({
            type: "tool_call",
            tool: "sandbox.fs",
            args: {
              op: "write",
              path: "software/check.mjs",
              content:
                'import fs from "node:fs"; const inp = JSON.parse(fs.readFileSync(0, "utf8") || "{}"); console.log(JSON.stringify({ ok: true, sum: (inp.a || 0) + (inp.b || 0) }));',
            },
            reason: "Write deterministic checker",
          }),
          JSON.stringify({
            type: "tool_call",
            tool: "sandbox.runCode",
            args: { path: "software/check.mjs", input: { a: 19, b: 23 } },
            reason: "Execute deterministic checker inside sandbox",
          }),
          JSON.stringify({
            type: "tool_call",
            tool: "sandbox.exec",
            args: { command: "node -e 'console.log(42)'" },
            reason: "Verify terminal execution",
          }),
          JSON.stringify({
            type: "final",
            status: "progressed",
            action: "Verified sandbox workstation",
            summary: "Wrote and ran software/check.mjs and verified node exec in sandbox.",
            overallProgress: "Sandbox workstation is active and verified with passing checks.",
            nextMilestone: "Run full repository test suite",
            nextCheckSeconds: 60,
          }),
        ];
        return new Response(
          JSON.stringify({ message: { content: responses[turn - 1] ?? responses.at(-1) } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const cp = createHorizonControlPlane({
      dataDir: dir,
      fetchImpl: fakeFetch,
      skipCliProbes: true,
    });
    const baseUrl = await cp.listen(0);
    cleanups.push(async () => {
      await cp.close();
      rmSync(dir, { recursive: true, force: true });
    });

    await fetch(`${baseUrl}/api/models/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "ollama", mode: "local", model: "qwen2.5:7b" }),
    });

    const crewId = cp.getState().crews[0]?.id ?? "crew/revenue";
    const sbStatusRes = await fetch(`${baseUrl}/api/crews/${encodeURIComponent(crewId)}/sandbox`);
    expect(sbStatusRes.status).toBe(200);
    const sbStatus = (await sbStatusRes.json()) as {
      isolation: string;
      capabilities: { node: string | null };
    };
    expect(sbStatus.isolation).toBe("scoped-host");
    expect(sbStatus.capabilities.node).toMatch(/^v\d+/);

    const session = await cp.daemon.tickCrew(crewId);
    expect(session).not.toBeNull();
    const runCodeEvt = session?.events.find(
      (e) => e.kind === "tool_call" && e.tool === "sandbox.runCode",
    );
    expect(runCodeEvt?.kind).toBe("tool_call");
    if (runCodeEvt?.kind === "tool_call") {
      expect((runCodeEvt.result as { json?: { sum?: number } }).json?.sum).toBe(42);
    }
    const execEvt = session?.events.find(
      (e) => e.kind === "tool_call" && e.tool === "sandbox.exec",
    );
    expect(execEvt?.kind).toBe("tool_call");
    if (execEvt?.kind === "tool_call") {
      expect((execEvt.result as { exitCode?: number; stdout?: string }).exitCode).toBe(0);
      expect((execEvt.result as { stdout?: string }).stdout?.trim()).toBe("42");
    }
  });

  it("executes compliant writes autonomously in guarded mode without Inbox spam", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-guardrail-allow-"));
    let ghCommentCalls = 0;
    let turn = 0;
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("api.github.com/user")) {
        return new Response(JSON.stringify({ login: "octocat" }), { status: 200 });
      }
      if (url.includes("api.github.com/repos/acme/app/issues/7/comments")) {
        ghCommentCalls += 1;
        return new Response(
          JSON.stringify({ id: 77, html_url: "https://github.com/acme/app/issues/7#c77" }),
          {
            status: 201,
          },
        );
      }
      if (url.includes("/api/chat")) {
        const reqBody = typeof init?.body === "string" ? init.body : "";
        if (reqBody.includes("Guardrail policy check:")) {
          return new Response(
            JSON.stringify({
              message: {
                content: JSON.stringify({
                  decision: "allow",
                  trippedGuardrail: null,
                  reason: "Action obeys all guardrails (never pushes to main).",
                }),
              },
            }),
            { status: 200 },
          );
        }
        turn += 1;
        const content =
          turn === 1
            ? JSON.stringify({
                type: "tool_call",
                tool: "github.commentIssue",
                args: { repo: "acme/app", issueNumber: 7, body: "Verified fix on feature branch." },
                reason: "Share status update",
              })
            : JSON.stringify({
                type: "final",
                status: "progressed",
                action: "Posted status update",
                summary: "Posted compliant status update autonomously.",
              });
        return new Response(JSON.stringify({ message: { content } }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const cp = createHorizonControlPlane({
      dataDir: dir,
      fetchImpl: fakeFetch,
      skipCliProbes: true,
    });
    const baseUrl = await cp.listen(0);
    cleanups.push(async () => {
      await cp.close();
      rmSync(dir, { recursive: true, force: true });
    });

    await fetch(`${baseUrl}/api/models/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "ollama", mode: "local", model: "qwen2.5:7b" }),
    });
    await fetch(`${baseUrl}/api/connectors/test`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ connector: "github", token: "ghp_mock" }),
    });
    const crewId = cp.getState().crews[0]?.id ?? "crew/revenue";
    await fetch(`${baseUrl}/api/crews/${encodeURIComponent(crewId)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        status: "active",
        autonomy: "guarded",
        guardrails: ["Never push directly to main; all changes go through a pull request."],
      }),
    });

    await cp.daemon.tickCrew(crewId);
    // Compliant write executed autonomously with zero Inbox approvals created!
    expect(ghCommentCalls).toBe(1);
    const createdApprovals = cp
      .getState()
      .inbox.filter(
        (i) => i.crewId === crewId && i.category === "approval" && i.id.startsWith("inb_write_"),
      );
    expect(createdApprovals).toHaveLength(0);
  });

  it("supports wiki.write/list/read LLM memory, parses first balanced JSON object, and never fabricates unmeasured % KPIs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-wiki-mem-"));
    let turn = 0;
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/api/chat")) {
        turn += 1;
        const responses = [
          `${JSON.stringify({
            type: "tool_call",
            tool: "wiki.write",
            args: {
              path: "playbooks/cold-build.md",
              title: "Cold Build Order",
              body: "Always build @horizon/core before downstream packages.",
              reason: "Document build order lesson",
            },
            reason: "Persist build order playbook",
          })}\n${JSON.stringify({
            type: "tool_call",
            tool: "wiki.list",
            args: {},
            reason: "Second object ignored cleanly",
          })}`,
          JSON.stringify({
            type: "tool_call",
            tool: "wiki.read",
            args: { path: "playbooks/cold-build.md" },
            reason: "Verify saved wiki playbook",
          }),
          JSON.stringify({
            type: "final",
            status: "progressed",
            action: "Saved LLM wiki playbook",
            summary: "Persisted cold-build playbook in org-wiki.",
            overallProgress: "Documented build order in the Org LLM Wiki.",
            nextMilestone: "Verify clean build on fresh checkout",
            planUpdate: "# Plan\n- Verify clean build on fresh checkout\n",
          }),
        ];
        return new Response(
          JSON.stringify({ message: { content: responses[turn - 1] ?? responses.at(-1) } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const cp = createHorizonControlPlane({
      dataDir: dir,
      fetchImpl: fakeFetch,
      skipCliProbes: true,
    });
    const baseUrl = await cp.listen(0);
    cleanups.push(async () => {
      await cp.close();
      rmSync(dir, { recursive: true, force: true });
    });

    await fetch(`${baseUrl}/api/models/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "ollama", mode: "local", model: "qwen2.5:7b" }),
    });

    const crewId = cp.getState().crews[0]?.id ?? "crew/revenue";
    const session = await cp.daemon.tickCrew(crewId);
    expect(session?.outcome?.passed).toBe(true);
    const readEvt = session?.events.find((e) => e.kind === "tool_call" && e.tool === "wiki.read");
    expect(readEvt?.kind).toBe("tool_call");
    if (readEvt?.kind === "tool_call") {
      expect((readEvt.result as { body?: string }).body).toContain("@horizon/core");
    }

    const updatedCrew = cp.getState().crews.find((c) => c.id === crewId);
    const pctMetric = updatedCrew?.responsibilities
      .flatMap((r) => r.metrics)
      .find((m) => m.target.includes("%"));
    if (pctMetric) {
      expect(pctMetric.current).toBe("—");
      expect(pctMetric.series).toBeUndefined();
    }
  });

  it("runs beyond 8 steps continuously, persists MEMORY.md scratchpad across cycles, and enforces daily budget mid-run", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-longrun-mem-"));
    let turn = 0;
    const seenUserPrompts: string[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("/api/chat")) {
        turn += 1;
        const parsed = JSON.parse(String(init?.body ?? "{}")) as {
          messages?: { role: string; content: string }[];
        };
        const firstUser = parsed.messages?.find((m) => m.role === "user")?.content ?? "";
        seenUserPrompts.push(firstUser);

        // Cycle 1: run 10 tool steps (> old 8-step wall), saving to MEMORY.md along the way.
        if (turn === 1) {
          return new Response(
            JSON.stringify({
              message: {
                content: JSON.stringify({
                  type: "tool_call",
                  tool: "crew.updateMemory",
                  args: {
                    content: "# Findings\n- Repo build requires core first.",
                    mode: "replace",
                  },
                  reason: "Record initial architecture finding",
                }),
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (turn <= 10 || turn === 12) {
          return new Response(
            JSON.stringify({
              message: {
                content: JSON.stringify({
                  type: "tool_call",
                  tool: turn === 10 ? "crew.updateMemory" : "workspace.listFiles",
                  args:
                    turn === 10
                      ? {
                          content:
                            "# Findings\n- Repo build requires core first.\n- Verified 10 steps in one segment.",
                        }
                      : {},
                  reason:
                    turn === 10
                      ? "Record the verified build order"
                      : `Inspect workspace step ${turn}`,
                }),
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (turn === 11) {
          return new Response(
            JSON.stringify({
              message: {
                content: JSON.stringify({
                  type: "final",
                  status: "progressed",
                  action: "Completed 10-step investigation",
                  summary: "Completed deep investigation beyond 8 steps and saved scratchpad.",
                  overallProgress: "Mapped workspace and persisted findings to MEMORY.md.",
                  nextMilestone: "Apply verified fixes",
                  memoryUpdate: "An unrecorded replacement must not overwrite the scratchpad.",
                  nextCheckSeconds: 30,
                }),
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        // Cycle 2: verify MEMORY.md was injected and finish cleanly.
        return new Response(
          JSON.stringify({
            message: {
              content: JSON.stringify({
                type: "final",
                status: "progressed",
                action: "Resumed from MEMORY.md",
                summary: "Picked up directly from persisted scratchpad.",
                nextCheckSeconds: 60,
              }),
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const cp = createHorizonControlPlane({
      dataDir: dir,
      fetchImpl: fakeFetch,
      skipCliProbes: true,
    });
    const baseUrl = await cp.listen(0);
    cleanups.push(async () => {
      await cp.close();
      rmSync(dir, { recursive: true, force: true });
    });

    await fetch(`${baseUrl}/api/models/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "ollama", mode: "local", model: "qwen2.5:7b" }),
    });

    const crewId = cp.getState().crews[0]?.id ?? "crew/revenue";
    const s1 = await cp.daemon.tickCrew(crewId);
    expect(s1?.outcome?.passed).toBe(true);
    const toolEvents = s1?.events.filter((e) => e.kind === "tool_call") ?? [];
    expect(toolEvents.length).toBe(10);

    // Cycle 2 must receive persisted MEMORY.md in its initial prompt
    const s2 = await cp.daemon.tickCrew(crewId);
    expect(s2?.outcome?.passed).toBe(true);
    const cycle2Prompt = seenUserPrompts.at(-1) ?? "";
    expect(cycle2Prompt).toContain("Current MEMORY.md (persistent workspace scratchpad):");
    expect(cycle2Prompt).toContain("Verified 10 steps in one segment.");
  });

  it("supports web.search/web.fetch (with SSRF block), non-blocking Inbox context, and evolved agents/*.md fleet specs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-agent-evo-"));
    let llmCall = 0;
    const seenSystemPrompts: string[] = [];
    const seenUserPrompts: string[] = [];

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.startsWith("https://html.duckduckgo.com/html/")) {
        return new Response(
          '<a class="result__a" href="https://docs.example.com/migrations">Zero-Downtime Migrations</a><div class="result__snippet">Use expand-and-contract steps for safe schema changes.</div>',
          { status: 200, headers: { "content-type": "text/html" } },
        );
      }
      if (url === "https://docs.example.com/migrations") {
        return new Response(
          "<html><body><h1>Migrations</h1><p>Always backfill before dropping columns.</p></body></html>",
          { status: 200, headers: { "content-type": "text/html" } },
        );
      }
      if (url.includes("/api/chat")) {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as {
          messages?: { role: string; content: string }[];
        };
        const sys = parsed.messages?.find((m) => m.role === "system")?.content ?? "";
        const usr = parsed.messages?.find((m) => m.role === "user")?.content ?? "";
        seenSystemPrompts.push(sys);
        seenUserPrompts.push(usr);

        // Specialist sub-agent turn (invoked by fleet.delegate in Cycle 2)
        if (sys.includes('You are "Migration Reviewer"')) {
          return new Response(
            JSON.stringify({ message: { content: "Verified expand-and-contract checklist." } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        llmCall += 1;

        // Cycle 1: search web, fetch doc, block SSRF localhost, author agents/migration-reviewer.md & agents/lead.md
        if (llmCall === 1) {
          return new Response(
            JSON.stringify({
              message: {
                content: JSON.stringify({
                  type: "tool_call",
                  tool: "web.search",
                  args: { query: "zero downtime schema migrations" },
                  reason: "Research schema migration best practices",
                }),
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (llmCall === 2) {
          return new Response(
            JSON.stringify({
              message: {
                content: JSON.stringify({
                  type: "tool_call",
                  tool: "web.fetch",
                  args: { url: "https://docs.example.com/migrations" },
                  reason: "Read migration guide",
                }),
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (llmCall === 3) {
          return new Response(
            JSON.stringify({
              message: {
                content: JSON.stringify({
                  type: "tool_call",
                  tool: "web.fetch",
                  args: { url: "http://127.0.0.1:4310/api/state" },
                  reason: "Verify private host is blocked",
                }),
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (llmCall === 4) {
          return new Response(
            JSON.stringify({
              message: {
                content: JSON.stringify({
                  type: "tool_call",
                  tool: "workspace.writeFile",
                  args: {
                    path: "agents/migration-reviewer.md",
                    content: [
                      "---",
                      "name: Migration Reviewer",
                      "role: Audit SQL migrations for zero-downtime safety",
                      "tier: lead",
                      "status: active",
                      "---",
                      "Always enforce expand-and-contract backfill ordering.",
                    ].join("\n"),
                    summary: "Create dedicated Migration Reviewer specialist",
                  },
                  reason: "Evolve specialist fleet with Migration Reviewer",
                }),
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (llmCall === 5) {
          return new Response(
            JSON.stringify({
              message: {
                content: JSON.stringify({
                  type: "final",
                  status: "progressed",
                  action: "Researched migrations and evolved specialist agent",
                  summary: "Added Migration Reviewer specialist after web research.",
                  nextCheckSeconds: 15,
                }),
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        // Cycle 2: invoke the newly evolved specialist via fleet.delegate
        if (llmCall === 6) {
          return new Response(
            JSON.stringify({
              message: {
                content: JSON.stringify({
                  type: "tool_call",
                  tool: "fleet.delegate",
                  args: {
                    specialists: [
                      { role: "Migration Reviewer", task: "Check drop-column migration PR" },
                    ],
                  },
                  reason: "Run evolved Migration Reviewer specialist",
                }),
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            message: {
              content: JSON.stringify({
                type: "final",
                status: "progressed",
                action: "Delegated to evolved specialist",
                summary: "Migration Reviewer verified expand-and-contract ordering.",
                nextCheckSeconds: 60,
              }),
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const cp = createHorizonControlPlane({
      dataDir: dir,
      fetchImpl: fakeFetch,
      skipCliProbes: true,
    });
    const baseUrl = await cp.listen(0);
    cleanups.push(async () => {
      await cp.close();
      rmSync(dir, { recursive: true, force: true });
    });

    await fetch(`${baseUrl}/api/models/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "ollama", mode: "local", model: "qwen2.5:7b" }),
    });

    const crewId = cp.getState().crews[0]?.id ?? "crew/revenue";
    const s1 = await cp.daemon.tickCrew(crewId);
    const searchEvt = s1?.events.find((e) => e.kind === "tool_call" && e.tool === "web.search");
    expect(searchEvt?.kind).toBe("tool_call");
    if (searchEvt?.kind === "tool_call") {
      expect((searchEvt.result as { results?: { title: string }[] }).results?.[0]?.title).toContain(
        "Zero-Downtime Migrations",
      );
    }
    const fetchEvts = (s1?.events ?? []).filter(
      (e): e is Extract<typeof e, { kind: "tool_call" }> =>
        e.kind === "tool_call" && e.tool === "web.fetch",
    );
    expect((fetchEvts[0]?.result as { content?: string }).content).toContain("Always backfill");
    expect((fetchEvts[1]?.result as { error?: string }).error).toContain("Blocked private");

    // Newly authored agent spec must sync into crew.fleet.agents
    const crewAfterS1 = cp.getState().crews.find((c) => c.id === crewId);
    expect(crewAfterS1?.fleet?.agents.some((a) => a.name === "Migration Reviewer")).toBe(true);

    // Cycle 2 must expose the evolved specialist in lead prompt AND load its custom prompt in fleet.delegate
    const s2 = await cp.daemon.tickCrew(crewId);
    expect(s2?.outcome?.passed).toBe(true);
    expect(
      seenSystemPrompts.some((p) =>
        p.includes("Migration Reviewer [lead]: Audit SQL migrations for zero-downtime safety"),
      ),
    ).toBe(true);
    expect(
      seenSystemPrompts.some((p) =>
        p.includes("Always enforce expand-and-contract backfill ordering."),
      ),
    ).toBe(true);
    // Any open approval Inbox items for this crew must be injected as non-blocking context
    expect(seenUserPrompts.some((p) => p.includes("Open Inbox items already queued"))).toBe(true);
  });

  it("bootstraps dense wiki from connectors, files ingests via hybrid matching, and auto-injects relevant pages on crew Turn 1", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-librarian-"));
    const seenCrewUserPrompts: string[] = [];

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.startsWith("https://api.github.com/user/repos")) {
        return new Response(
          JSON.stringify([
            {
              full_name: "acme/core",
              private: true,
              description: "Core billing & schema engine",
              open_issues_count: 3,
              updated_at: "2026-12-14T00:00:00Z",
              html_url: "https://github.com/acme/core",
            },
          ]),
          { status: 200 },
        );
      }
      if (url.includes("/contents/README.md")) {
        return new Response(
          JSON.stringify({
            type: "file",
            encoding: "base64",
            content: Buffer.from("# acme/core\nRun `npm run check` before opening PRs.").toString(
              "base64",
            ),
          }),
          { status: 200 },
        );
      }
      if (url.includes("/pulls?")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.includes("/api/chat")) {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as {
          messages?: { role: string; content: string }[];
        };
        const sys = parsed.messages?.find((m) => m.role === "system")?.content ?? "";
        const usr = parsed.messages?.find((m) => m.role === "user")?.content ?? "";

        if (sys.includes("Company Wiki Librarian bootstrapping")) {
          return new Response(
            JSON.stringify({
              message: {
                content: JSON.stringify({
                  skip: false,
                  reason: "Compiled foundational repo and company overview pages.",
                  pages: [
                    {
                      path: "repos/acme-core.md",
                      title: "acme/core Repository",
                      summary: "Core billing & schema engine verified with npm run check.",
                      tags: ["repo", "billing", "schema"],
                      sources: ["raw/onboarding/github.md"],
                      body: "## Summary\n`acme/core` is the billing & schema engine linked from [[company/overview]].\n\n## Key Facts\n- Verification command: `npm run check`\n- 3 open issues\n\n## Sources\n- `raw/onboarding/github.md`",
                    },
                  ],
                }),
              },
            }),
            { status: 200 },
          );
        }
        if (sys.includes("Company Wiki Librarian filing")) {
          return new Response(
            JSON.stringify({
              message: {
                content: JSON.stringify({
                  skip: false,
                  reason: "Merged schema sprawl convention into repos/acme-core.md.",
                  pages: [
                    {
                      path: "repos/acme-core.md",
                      title: "acme/core Repository",
                      summary:
                        "Core billing & schema engine with canonical type consolidation rules.",
                      tags: ["repo", "billing", "schema"],
                      body: "## Summary\n`acme/core` is the billing & schema engine.\n\n## Key Facts\n- Verification: `npm run check`\n- Canonical types live strictly in `packages/schema`.\n\n## Sources\n- `raw/onboarding/github.md`",
                    },
                  ],
                }),
              },
            }),
            { status: 200 },
          );
        }

        seenCrewUserPrompts.push(usr);
        return new Response(
          JSON.stringify({
            message: {
              content: JSON.stringify({
                type: "final",
                status: "progressed",
                action: "Checked company wiki context",
                summary: "Read auto-injected acme/core repository conventions.",
                nextCheckSeconds: 60,
              }),
            },
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const cp = createHorizonControlPlane({
      dataDir: dir,
      fetchImpl: fakeFetch,
      skipCliProbes: true,
    });
    const baseUrl = await cp.listen(0);
    cleanups.push(async () => {
      await cp.close();
      rmSync(dir, { recursive: true, force: true });
    });

    await fetch(`${baseUrl}/api/models/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "ollama", mode: "local", model: "qwen2.5:7b" }),
    });
    cp.secretVault.setNamed("github", "ghp_mock");

    // 1. Bootstrap dense wiki from connected GitHub repo
    const bootRes = await fetch(`${baseUrl}/api/wiki/bootstrap`, { method: "POST" });
    expect(bootRes.status).toBe(200);
    const bootBody = (await bootRes.json()) as {
      ok: boolean;
      archivedSources: string[];
      writtenPages: string[];
    };
    expect(bootBody.archivedSources).toContain("raw/onboarding/github.md");
    expect(bootBody.writtenPages).toContain("repos/acme-core.md");

    // 2. Ingest a new finding -> hybrid-matches & deepens repos/acme-core.md + emits wiki.page.updated
    const ingestRes = await fetch(`${baseUrl}/api/wiki/ingest`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Schema sprawl rule for acme/core",
        content: "All canonical billing types must live strictly in packages/schema.",
      }),
    });
    expect(ingestRes.status).toBe(200);
    const ingestBody = (await ingestRes.json()) as { updatedPages: string[] };
    expect(ingestBody.updatedPages).toContain("repos/acme-core.md");
    expect(cp.bus.replay(1).some((e) => e.topic === "wiki.page.updated")).toBe(true);

    // 3. Verify GET /api/wiki/pages & GET /api/wiki/page
    const listRes = await fetch(`${baseUrl}/api/wiki/pages`);
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      pages: { path: string }[];
      lint: { totalPages: number };
    };
    expect(listBody.pages.some((p) => p.path === "repos/acme-core.md")).toBe(true);
    expect(listBody.lint.totalPages).toBeGreaterThanOrEqual(1);

    const pageRes = await fetch(`${baseUrl}/api/wiki/page?path=repos/acme-core.md`);
    expect(pageRes.status).toBe(200);
    const pageBody = (await pageRes.json()) as { page: { body: string } };
    expect(pageBody.page.body).toContain("packages/schema");

    // 4. Crew tick automatically receives relevant compiled wiki excerpt on Turn 1
    const crewId = cp.getState().crews[0]?.id ?? "crew/revenue";
    await cp.daemon.tickCrew(crewId);
    expect(
      seenCrewUserPrompts.some(
        (p) => p.includes("Company LLM Wiki catalog") && p.includes("repos/acme-core.md"),
      ),
    ).toBe(true);
  });

  it("auto-ingests connectors on connect and boot, and honors dedicated wikiModel setting", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-wiki-auto-"));
    const seenWikiModels: string[] = [];
    const seenConnectorReads: string[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("api.github.com/user/repos")) {
        seenConnectorReads.push("github:repos");
        return new Response(
          JSON.stringify([
            {
              full_name: "acme/horizon",
              description: "Autonomous crew harness",
              open_issues_count: 1,
            },
          ]),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("api.github.com/user")) {
        return new Response(JSON.stringify({ login: "hsapra" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("slack.com/api/auth.test")) {
        return new Response(JSON.stringify({ ok: true, team: "Acme", user: "bot" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("slack.com/api/conversations.list")) {
        seenConnectorReads.push("slack:channels");
        return new Response(
          JSON.stringify({
            ok: true,
            channels: [{ id: "C1", name: "engineering", num_members: 12 }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("11434/api/chat")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
        if (body.model) {
          seenWikiModels.push(body.model);
        }
        return new Response(
          JSON.stringify({
            message: {
              content: JSON.stringify({
                skip: false,
                reason: "Compiled connector snapshot",
                pages: [
                  {
                    path: "company/channels.md",
                    title: "Acme Slack & Repos",
                    summary: "Live engineering topology from connected tools.",
                    body: "## Summary\nCompiled automatically from connected integrations.\n\n## Key Facts\n| Tool | Detail |\n| --- | --- |\n| Slack | #engineering (12 members) |\n\n## Invariants & Gotchas\n- Synced automatically on connect and boot.",
                  },
                ],
              }),
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), { status: 404 });
    };

    const cp1 = createHorizonControlPlane({
      dataDir: dir,
      requireAuth: false,
      skipCliProbes: true,
      fetchImpl: mockFetch,
    });
    const baseUrl1 = await cp1.listen(0);
    cleanups.push(async () => {
      await cp1.close();
      rmSync(dir, { recursive: true, force: true });
    });

    // Initialize org cleanly
    const setupRes = await fetch(`${baseUrl1}/api/org/setup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orgName: "Acme", adminName: "Hritik", loadSamples: false }),
    });
    expect(setupRes.status).toBe(200);

    // Configure org default model vs dedicated wikiModel
    const cfgRes = await fetch(`${baseUrl1}/api/models/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        provider: "ollama",
        mode: "local",
        model: "qwen2.5:14b",
        wikiModel: { provider: "ollama", mode: "local", model: "qwen2.5:7b-wiki" },
      }),
    });
    expect(cfgRes.status).toBe(200);
    const statusRes = await fetch(`${baseUrl1}/api/models/status`);
    const statusBody = (await statusRes.json()) as {
      orgModel: { model: string; wikiModel?: { model: string } };
    };
    expect(statusBody.orgModel.model).toBe("qwen2.5:14b");
    expect(statusBody.orgModel.wikiModel?.model).toBe("qwen2.5:7b-wiki");

    // Connecting GitHub automatically triggers incremental wiki sync using wikiModel
    const connRes = await fetch(`${baseUrl1}/api/connectors/test`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ connector: "github", token: "ghp_test_auto" }),
    });
    expect(connRes.status).toBe(200);
    // Drain the librarian queue deterministically via lint()
    await cp1.wikiLibrarian.lint();
    expect(cp1.wiki.hasRaw("onboarding/github.md")).toBe(true);
    expect(seenConnectorReads).toContain("github:repos");
    expect(seenWikiModels).toContain("qwen2.5:7b-wiki");
    expect(seenWikiModels).not.toContain("qwen2.5:14b");

    // Resetting wikiModel to null restores fallback to org default
    const resetRes = await fetch(`${baseUrl1}/api/models/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ wikiModel: null }),
    });
    const resetBody = (await resetRes.json()) as { orgModel: { wikiModel?: unknown } };
    expect(resetBody.orgModel.wikiModel).toBeUndefined();

    // Add Slack secret to vault without archiving raw/onboarding/slack.md, then reboot server
    cp1.secretVault.setNamed("slack", "xoxb-test-boot");
    await cp1.close();

    seenConnectorReads.length = 0;
    const cp2 = createHorizonControlPlane({
      dataDir: dir,
      requireAuth: false,
      skipCliProbes: true,
      fetchImpl: mockFetch,
    });
    cleanups.push(async () => {
      await cp2.close();
    });
    await cp2.listen(0);
    await cp2.wikiLibrarian.lint();

    // Boot auto-sync fetched missing Slack snapshot and did NOT redundantly re-fetch GitHub
    expect(cp2.wiki.hasRaw("onboarding/slack.md")).toBe(true);
    expect(seenConnectorReads).toContain("slack:channels");
    expect(seenConnectorReads).not.toContain("github:repos");
  });

  it("runs tool-using workers (read_only, manager depth-2, verify) and surfaces worker telemetry to Meta-Loop forensics", async () => {
    // 1. Verify worker tool scoping & max depth-2 guard
    expect(isToolAllowedForWorker("sandbox.fs", { op: "read" }, "read_only", 1)).toBe(true);
    expect(isToolAllowedForWorker("sandbox.fs", { op: "write" }, "read_only", 1)).toBe(false);
    expect(isToolAllowedForWorker("sandbox.fs", { op: "write" }, "verify", 1)).toBe(false);
    expect(isToolAllowedForWorker("sandbox.browser", {}, "verify", 1)).toBe(true);
    expect(isToolAllowedForWorker("sandbox.fs", { op: "write" }, "coder", 1)).toBe(true);
    expect(isToolAllowedForWorker("fleet.delegate", {}, "manager", 1)).toBe(true);
    expect(isToolAllowedForWorker("fleet.delegate", {}, "manager", 2)).toBe(true);
    expect(isToolAllowedForWorker("fleet.delegate", {}, "manager", 3)).toBe(false);
    expect(
      isToolAllowedForWorker("workspace.writeFile", { path: "agents/auditor.md" }, "manager", 1),
    ).toBe(true);
    expect(
      isToolAllowedForWorker("workspace.writeFile", { path: "scripts/x.py" }, "manager", 1),
    ).toBe(false);
    expect(isToolAllowedForWorker("fleet.delegate", {}, "read_only", 1)).toBe(false);
    expect(parseWorkerMode("manager", 1)).toBe("manager");
    expect(parseWorkerMode("manager", 2)).toBe("manager");
    expect(parseWorkerMode("manager", 3)).toBe("read_only");

    // 2. End-to-end Orchestrator -> Depth-1 Manager -> Depth-2 Tool-Using Worker + Independent Verifier
    const dir = mkdtempSync(join(tmpdir(), "horizon-fleet-hier-"));
    let leadTurn = 0;
    let managerTurn = 0;
    let auditorTurn = 0;
    let verifierTurn = 0;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (!url.includes("11434/api/chat")) {
        return new Response(JSON.stringify({}), { status: 404 });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: { role: string; content: string }[];
      };
      const sys = body.messages?.[0]?.content ?? "";

      // Depth-2 leaf worker: Proxy Auth Auditor (read_only, actually runs wiki.list + blocked write check)
      if (sys.includes('You are "Proxy Auth Auditor"')) {
        auditorTurn += 1;
        if (auditorTurn === 1) {
          return new Response(
            JSON.stringify({
              message: {
                content: JSON.stringify({
                  type: "tool_call",
                  tool: "wiki.list",
                  args: {},
                  reason: "Inspect org wiki playbooks",
                }),
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            message: {
              content: JSON.stringify({
                type: "final",
                summary: "Audited proxy auth invariants and wiki playbooks.",
                findings: ["packages/proxy/src/proxy.ts: JWT expiry enforced on real wall clock"],
              }),
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      // Depth-1 manager: Security Workstream Lead (fans out Proxy Auth Auditor at depth 2)
      if (sys.includes('You are "Security Workstream Lead"')) {
        managerTurn += 1;
        if (managerTurn === 1) {
          return new Response(
            JSON.stringify({
              message: {
                content: JSON.stringify({
                  type: "tool_call",
                  tool: "fleet.delegate",
                  args: {
                    specialists: [
                      {
                        role: "Proxy Auth Auditor",
                        mode: "read_only",
                        tier: "fast",
                        task: "Verify JWT expiry and wiki invariants.",
                      },
                    ],
                  },
                  reason: "Delegate focused proxy audit to depth-2 leaf worker",
                }),
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            message: {
              content: JSON.stringify({
                type: "final",
                summary: "Security workstream complete: Proxy Auth Auditor verified JWT expiry.",
              }),
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      // Depth-1 Independent Verifier (fresh context, returns verdict: "pass")
      if (sys.includes('You are "Independent PR Verifier"')) {
        verifierTurn += 1;
        if (verifierTurn === 1) {
          return new Response(
            JSON.stringify({
              message: {
                content: JSON.stringify({
                  type: "tool_call",
                  tool: "workspace.listFiles",
                  args: {},
                  reason: "Verify workspace cleanliness before pass",
                }),
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            message: {
              content: JSON.stringify({
                type: "final",
                verdict: "pass",
                summary: "Verified diff & checks pass with zero regressions.",
                findings: ["make check clean"],
              }),
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      // Lead Orchestrator
      leadTurn += 1;
      if (leadTurn === 1) {
        return new Response(
          JSON.stringify({
            message: {
              content: JSON.stringify({
                type: "tool_call",
                tool: "fleet.delegate",
                args: {
                  specialists: [
                    {
                      role: "Security Workstream Lead",
                      mode: "manager",
                      tier: "specialist",
                      task: "Coordinate security checks on proxy auth.",
                    },
                    {
                      role: "Independent PR Verifier",
                      mode: "verify",
                      tier: "fast",
                      task: "Independently verify workspace state before PR.",
                    },
                  ],
                },
                reason: "Run workstream manager and independent verifier in parallel",
              }),
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          message: {
            content: JSON.stringify({
              type: "final",
              status: "progressed",
              action: "Completed hierarchical security & verifier pass",
              summary:
                "Security Workstream Lead coordinated Proxy Auth Auditor (depth 2) and Independent PR Verifier returned pass.",
              nextCheckSeconds: 60,
            }),
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const cp = createHorizonControlPlane({
      dataDir: dir,
      requireAuth: false,
      skipCliProbes: true,
      fetchImpl: mockFetch,
    });
    const baseUrl = await cp.listen(0);
    cleanups.push(async () => {
      await cp.close();
      rmSync(dir, { recursive: true, force: true });
    });

    await fetch(`${baseUrl}/api/models/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "ollama", mode: "local", model: "qwen2.5:7b" }),
    });

    const crew = cp.getState().crews[0];
    if (!crew) {
      throw new Error("expected crew");
    }
    await cp.daemon.tickCrew(crew.id);

    expect(managerTurn).toBe(2);
    expect(auditorTurn).toBe(2);
    expect(verifierTurn).toBe(2);

    const sessions = cp.daemon.listSessions(crew.id);
    expect(sessions.length).toBeGreaterThanOrEqual(1);
    const latest = sessions.at(-1);
    if (!latest) {
      throw new Error("expected session");
    }
    // Nested worker turns, tool calls, and parent->child worker_status lifecycle events are recorded
    expect(
      latest.events.some(
        (e) => e.kind === "llm_turn" && e.model.includes("Proxy Auth Auditor [read_only d2]"),
      ),
    ).toBe(true);
    const managerSpawn = latest.events.find(
      (e) =>
        e.kind === "worker_status" &&
        e.role === "Security Workstream Lead" &&
        e.status === "running",
    );
    expect(managerSpawn).toBeDefined();
    expect(
      latest.events.some(
        (e) =>
          e.kind === "worker_status" &&
          e.role === "Proxy Auth Auditor" &&
          e.depth === 2 &&
          managerSpawn?.kind === "worker_status" &&
          e.parentId === managerSpawn.workerId &&
          e.status === "completed",
      ),
    ).toBe(true);
    expect(
      latest.events.some(
        (e) =>
          e.kind === "tool_call" &&
          e.tool === "wiki.list" &&
          e.args._worker === "Proxy Auth Auditor (read_only)",
      ),
    ).toBe(true);

    // Meta-Loop forensic digest aggregates ad-hoc worker performance & verifier verdicts
    const digest = buildForensicDigest(
      {
        getState: () => cp.getState(),
        crew,
        sessions,
        dataDir: dir,
        wiki: cp.wiki,
        secretVault: cp.secretVault,
        mcpServers: [],
      },
      [],
    );
    expect(digest).toContain("Delegated worker performance");
    expect(digest).toContain("Security Workstream Lead [manager, ad-hoc]");
    expect(digest).toContain("Proxy Auth Auditor [read_only, ad-hoc]");
    expect(digest).toContain("Independent PR Verifier [verify, ad-hoc]");
    expect(digest).toContain("verdicts=1pass/0fail");
  });

  it("clears stale workingNow rows from disk on control-plane restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-stale-wn-"));
    const cp1 = createHorizonControlPlane({
      dataDir: dir,
      requireAuth: false,
      skipCliProbes: true,
    });
    const base1 = await cp1.listen(0);
    await fetch(`${base1}/api/org/setup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orgName: "Acme", adminName: "Hritik", loadSamples: false }),
    });
    await cp1.close();

    // Simulate a crashed daemon that left a frozen workingNow entry in workbench-state.json
    const stateFile = join(dir, "workbench-state.json");
    const saved = JSON.parse(readFileSync(stateFile, "utf8")) as {
      state: { workingNow: unknown[] };
    };
    saved.state.workingNow = [
      {
        id: "stale_wn_1",
        crewId: "crew/test",
        kind: "crew-task",
        label: "Step 5/50 · frozen from prior crash",
        startedSecondsAgo: 0,
        plane: "agent",
      },
    ];
    writeFileSync(stateFile, JSON.stringify(saved, null, 2), "utf8");

    const cp2 = createHorizonControlPlane({
      dataDir: dir,
      requireAuth: false,
      skipCliProbes: true,
    });
    cleanups.push(async () => {
      await cp2.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const base2 = await cp2.listen(0);
    const res = await fetch(`${base2}/api/state`);
    const body = (await res.json()) as { workingNow: unknown[] };
    expect(body.workingNow).toEqual([]);
  });

  it("self-corrects XML <invoke> format slips without aborting the cycle or polluting progressSummary", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-xml-retry-"));
    let turn = 0;
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (!url.includes("11434/api/chat")) {
        return new Response(JSON.stringify({}), { status: 404 });
      }
      turn += 1;
      if (turn === 1) {
        return new Response(
          JSON.stringify({
            message: { content: '<invoke name="sandbox.fs">\n</invoke>\n' },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (turn === 2) {
        return new Response(
          JSON.stringify({
            message: {
              content: JSON.stringify({
                type: "tool_call",
                tool: "workspace.listFiles",
                args: {},
                reason: "Recovered after format retry",
              }),
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          message: {
            content: JSON.stringify({
              type: "final",
              status: "progressed",
              action: "Recovered cleanly",
              summary: "Recovered from XML tag slip and inspected workspace.",
              overallProgress: "Workspace inspected cleanly after self-correction.",
              nextCheckSeconds: 60,
            }),
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const cp = createHorizonControlPlane({
      dataDir: dir,
      requireAuth: false,
      skipCliProbes: true,
      fetchImpl: mockFetch,
    });
    const baseUrl = await cp.listen(0);
    cleanups.push(async () => {
      await cp.close();
      rmSync(dir, { recursive: true, force: true });
    });

    await fetch(`${baseUrl}/api/models/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "ollama", mode: "local", model: "qwen2.5:7b" }),
    });

    const crew = cp.getState().crews[0];
    if (!crew) {
      throw new Error("expected crew");
    }
    await cp.daemon.tickCrew(crew.id);
    expect(turn).toBe(3);
    const updated = cp.getState().crews.find((c) => c.id === crew.id);
    expect(updated?.goal?.progressSummary).not.toContain("<invoke");
    expect(updated?.goal?.progressSummary).toContain("Workspace inspected cleanly");
  });

  it("hydrates PR files from a committed sandbox branch and extracts verification evidence for guardrail checks", () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-pr-hydrate-"));
    cleanups.push(async () => {
      rmSync(dir, { recursive: true, force: true });
    });

    const repoDir = join(dir, "crews", "crew-oss", "repos", "demo");
    mkdirSync(repoDir, { recursive: true });
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: repoDir,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Horizon",
          GIT_AUTHOR_EMAIL: "horizon@example.com",
          GIT_COMMITTER_NAME: "Horizon",
          GIT_COMMITTER_EMAIL: "horizon@example.com",
        },
        stdio: "ignore",
      });
    git("init", "-b", "main");
    writeFileSync(join(repoDir, "README.md"), "# Demo\n", "utf8");
    git("add", "README.md");
    git("commit", "-m", "initial");
    git("checkout", "-b", "fix/short-socket");
    writeFileSync(join(repoDir, "README.md"), "# Demo\nUpdated.\n", "utf8");
    git("add", "README.md");
    git("commit", "-m", "update readme");

    const hydrated = hydratePrFilesFromSandbox(dir, "crew/oss", {
      repo: "acme/demo",
      branch: "fix/short-socket",
      base: "main",
      title: "Update README",
    });
    expect(Array.isArray(hydrated.files)).toBe(true);
    expect(hydrated.files).toEqual([{ path: "README.md", content: "# Demo\nUpdated.\n" }]);

    const evidence = collectRecentVerificationEvidence([
      {
        seq: 1,
        atMs: 1000,
        kind: "tool_call",
        tool: "sandbox.exec",
        effect: "read",
        scope: "service",
        args: { command: "make check" },
        result: { exitCode: 0, stdout: "Tests 117 passed (117)\n" },
        provenance: [],
      },
      {
        seq: 2,
        atMs: 2000,
        kind: "tool_call",
        tool: "fleet.delegate",
        effect: "read",
        scope: "service",
        args: {},
        result: {
          results: [
            { role: "verifier", mode: "verify", verdict: "pass", output: "make check exit=0" },
          ],
        },
        provenance: [],
      },
    ]);
    expect(evidence).toHaveLength(2);
    expect(evidence.some((line) => line.includes("make check") && line.includes("exit=0"))).toBe(
      true,
    );
    expect(evidence.some((line) => line.includes("verdict=pass"))).toBe(true);

    const xmlFleet = parseRunnerStep(
      '<invoke name="fleet.delegate">\n<arg name="specialists">[{"role":"verifier","mode":"verify","task":"check diff"}]</arg>\n</invoke>',
    );
    expect(xmlFleet.type).toBe("final");
    if (xmlFleet.type === "final") {
      expect(xmlFleet.parseFailed).toBe(true);
    }

    // Per-entity continuity round-trips cleanly under entities/<slug>.md
    const crewWorkspace = join(dir, "crews", "crew-oss");
    const savedRel = appendEntityMemory(
      crewWorkspace,
      "pr/hsapra/horizon/42",
      "### 2026-12-15 · Verifier (verify · pass)\nAll 118 tests passed.",
    );
    expect(savedRel).toBe("entities/pr__hsapra__horizon__42.md");
    expect(readEntityMemory(crewWorkspace, "pr/hsapra/horizon/42")).toContain(
      "All 118 tests passed",
    );
  });

  it("wakes matching crews immediately on POST /api/webhooks/event with entityKey continuity", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-webhook-entity-"));
    const seenPrompts: string[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      if (String(input).includes("/api/chat")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          messages?: { role: string; content: string }[];
        };
        seenPrompts.push(body.messages?.find((m) => m.role === "user")?.content ?? "");
        return new Response(
          JSON.stringify({
            message: {
              content: JSON.stringify({
                type: "final",
                status: "progressed",
                action: "triaged_alert",
                summary: "Triaged Sentry alert with entity context.",
                nextCheckSeconds: 120,
              }),
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const cp = createHorizonControlPlane({
      dataDir: dir,
      requireAuth: false,
      skipCliProbes: true,
      fetchImpl: mockFetch,
    });
    const baseUrl = await cp.listen(0);
    cleanups.push(async () => {
      await cp.close();
      rmSync(dir, { recursive: true, force: true });
    });

    await fetch(`${baseUrl}/api/models/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "ollama", mode: "local", model: "qwen2.5:7b" }),
    });
    const crew = cp.getState().crews[0];
    if (!crew) {
      throw new Error("expected crew");
    }
    const slug = crew.id.replace(/[^a-zA-Z0-9_-]+/g, "-");
    appendEntityMemory(
      join(dir, "crews", slug),
      "sentry/issue-99",
      "### Prior triage\nRoot cause traced to connection pool timeout.",
    );

    const res = await fetch(`${baseUrl}/api/webhooks/event`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        source: "sentry",
        event: "issue.regression",
        entityKey: "sentry/issue-99",
        crewId: crew.id,
        actor: "sentry-bot",
        summary: "Regression spike on /api/checkout",
      }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; entityKey?: string; wokenCrews: string[] };
    expect(json.ok).toBe(true);
    expect(json.entityKey).toBe("sentry/issue-99");
    expect(json.wokenCrews).toContain(crew.id);
    expect(seenPrompts[0]).toContain("sentry/issue-99");
    expect(seenPrompts[0]).toContain("connection pool timeout");
  });

  it("creates, lists, and removes isolated git worktrees with optional linkDirs for parallel workstreams", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-wt-"));
    cleanups.push(async () => {
      rmSync(dir, { recursive: true, force: true });
    });
    const cp = createHorizonControlPlane({ dataDir: dir, skipCliProbes: true });
    const crew = cp.getState().crews[0];
    if (!crew) {
      throw new Error("expected crew");
    }
    const sm = createSandboxManager({
      dataDir: dir,
      secretVault: createEncryptedHostVault(dir),
      sandboxRegistry: createSandboxProviderRegistry(),
      getPools: () => [],
      getControlPlaneUrl: () => "http://127.0.0.1:4310",
      skipContainerProbes: true,
    });
    cleanups.push(async () => {
      await sm.disposeAll();
    });

    const repoDir = join(sm.workspaceDirFor(crew.id), "repos", "demo");
    mkdirSync(join(repoDir, ".cache-deps"), { recursive: true });
    writeFileSync(join(repoDir, ".cache-deps", "marker.txt"), "cached", "utf8");
    writeFileSync(join(repoDir, ".gitignore"), ".cache-deps/\n", "utf8");
    writeFileSync(join(repoDir, "README.md"), "# Demo\n", "utf8");
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: repoDir,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Horizon",
          GIT_AUTHOR_EMAIL: "horizon@example.com",
          GIT_COMMITTER_NAME: "Horizon",
          GIT_COMMITTER_EMAIL: "horizon@example.com",
        },
        stdio: "ignore",
      });
    git("init", "-b", "main");
    git("add", ".");
    git("commit", "-m", "init");

    const wtA = await sm.worktree(crew, {
      op: "create",
      repoDir: "repos/demo",
      name: "pillar-security",
      branch: "fix/security",
      linkDirs: [".cache-deps"],
    });
    const wtB = await sm.worktree(crew, {
      op: "create",
      repoDir: "repos/demo",
      name: "pillar-quality",
      branch: "refactor/quality",
    });
    expect(wtA.ok).toBe(true);
    expect(wtA.path).toBe("worktrees/pillar-security");
    expect(wtA.linkedDirs).toEqual([".cache-deps"]);
    expect(wtB.path).toBe("worktrees/pillar-quality");
    expect(
      existsSync(
        join(sm.workspaceDirFor(crew.id), "worktrees/pillar-security/.cache-deps/marker.txt"),
      ),
    ).toBe(true);

    const listed = await sm.worktree(crew, { op: "list", repoDir: "repos/demo" });
    expect((listed.worktrees as unknown[]).length).toBe(3);

    const removed = await sm.worktree(crew, {
      op: "remove",
      repoDir: "repos/demo",
      name: "pillar-quality",
    });
    expect(removed.ok).toBe(true);
  });

  it("returns early from BackgroundWorkerPool awaitWorkers(any) while slower workers stay active", async () => {
    const pool = createBackgroundWorkerPool();
    let resolveSlow!: (val: {
      role: string;
      mode: "read_only";
      depth: number;
      tier: "specialist";
      model: string;
      stepsUsed: number;
      completionStatus: "completed";
      toolCalls: number;
      costUsd: number;
      output: string;
    }) => void;
    const slowPromise = new Promise<Parameters<typeof resolveSlow>[0]>((res) => {
      resolveSlow = res;
    });
    pool.register(
      { workerId: "w_fast", role: "fast-auditor", mode: "read_only", depth: 1 },
      Promise.resolve({
        role: "fast-auditor",
        mode: "read_only",
        depth: 1,
        tier: "fast",
        model: "haiku",
        stepsUsed: 2,
        completionStatus: "completed",
        toolCalls: 2,
        costUsd: 0.01,
        output: "Fast audit finished",
      }),
    );
    pool.register(
      { workerId: "w_slow", role: "slow-auditor", mode: "read_only", depth: 1 },
      slowPromise,
    );

    const first = await pool.awaitWorkers({ mode: "any" });
    expect(first.completed.map((w) => w.workerId)).toEqual(["w_fast"]);
    expect(first.active.map((w) => w.workerId)).toEqual(["w_slow"]);

    resolveSlow({
      role: "slow-auditor",
      mode: "read_only",
      depth: 1,
      tier: "specialist",
      model: "sonnet",
      stepsUsed: 4,
      completionStatus: "completed",
      toolCalls: 3,
      costUsd: 0.04,
      output: "Slow audit finished",
    });
    const rest = await pool.awaitWorkers({ mode: "all" });
    expect(rest.completed.map((w) => w.workerId)).toEqual(["w_slow"]);
    expect(rest.active).toHaveLength(0);
  });

  it("runs guided Google Workspace OAuth 2.0 PKCE flow (Gmail, Calendar, Drive) and streams inbound Gmail threads via historyId poller & Pub/Sub push", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-oauth-gmail-"));
    let exchangedCodeVerifier = "";
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === "https://oauth2.googleapis.com/token") {
        const params = new URLSearchParams(String(init?.body ?? ""));
        exchangedCodeVerifier = params.get("code_verifier") ?? "";
        return new Response(
          JSON.stringify({
            access_token: "ya29_live_oauth",
            refresh_token: "1//refresh_live",
            expires_in: 3600,
          }),
          { status: 200 },
        );
      }
      if (url === "https://www.googleapis.com/oauth2/v2/userinfo") {
        return new Response(JSON.stringify({ email: "alex@northstar.dev" }), { status: 200 });
      }
      if (url.endsWith("/gmail/v1/users/me/profile")) {
        return new Response(
          JSON.stringify({ emailAddress: "alex@northstar.dev", historyId: "500" }),
          { status: 200 },
        );
      }
      if (url.includes("/gmail/v1/users/me/history?startHistoryId=500")) {
        return new Response(
          JSON.stringify({
            historyId: "505",
            history: [
              {
                messagesAdded: [
                  { message: { id: "msg_sent", threadId: "th_1", labelIds: ["SENT"] } },
                  { message: { id: "msg_in_1", threadId: "th_77", labelIds: ["INBOX", "UNREAD"] } },
                ],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/gmail/v1/users/me/messages/msg_in_1?")) {
        return new Response(
          JSON.stringify({
            id: "msg_in_1",
            threadId: "th_77",
            labelIds: ["INBOX", "UNREAD"],
            snippet: "Can we upgrade our annual seat count?",
            payload: {
              headers: [
                { name: "From", value: "buyer@enterprise.co" },
                { name: "Subject", value: "Enterprise seat expansion" },
              ],
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes("/gmail/v1/users/me/history?startHistoryId=505")) {
        return new Response(JSON.stringify({ historyId: "505" }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    const cp = createHorizonControlPlane({
      dataDir: dir,
      requireAuth: false,
      fetchImpl: fakeFetch,
      skipCliProbes: true,
    });
    const baseUrl = await cp.listen(0);
    cleanups.push(async () => {
      await cp.close();
      rmSync(dir, { recursive: true, force: true });
    });

    // 1. Discover guided OAuth provider & allowlist URLs
    const listBefore = (await (await fetch(`${baseUrl}/api/oauth/providers`)).json()) as {
      providers: {
        id: string;
        redirectUri: string;
        javascriptOrigin: string;
        services: { connectorId: string }[];
      }[];
    };
    const google = listBefore.providers.find((p) => p.id === "google");
    expect(google?.redirectUri).toBe(`${baseUrl}/api/oauth/google/callback`);
    expect(google?.javascriptOrigin).toBe(new URL(baseUrl).origin);
    expect(google?.services.map((s) => s.connectorId)).toEqual(["gmail", "gcal", "gdrive"]);

    // 2. Save BYOK client credentials & start PKCE OAuth flow
    const cfgRes = await fetch(`${baseUrl}/api/oauth/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        providerId: "google",
        clientId: "123456.apps.googleusercontent.com",
        clientSecret: "GOCSPX-test-secret",
      }),
    });
    expect(cfgRes.status).toBe(200);

    const startRes = await fetch(`${baseUrl}/api/oauth/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ providerId: "google", services: ["gmail", "gcal", "gdrive"] }),
    });
    expect(startRes.status).toBe(200);
    const { authorizeUrl, state } = (await startRes.json()) as {
      authorizeUrl: string;
      state: string;
    };
    expect(authorizeUrl).toContain("code_challenge_method=S256");
    expect(authorizeUrl).toContain("calendar");
    expect(authorizeUrl).toContain("drive");

    // 3. Complete OAuth callback -> verifies PKCE, stores encrypted bundles for gmail/gcal/gdrive
    const cbRes = await fetch(
      `${baseUrl}/api/oauth/google/callback?code=auth_code_123&state=${encodeURIComponent(state)}`,
    );
    expect(cbRes.status).toBe(200);
    expect(await cbRes.text()).toContain("alex@northstar.dev");
    expect(exchangedCodeVerifier.length).toBeGreaterThan(20);
    expect(cp.secretVault.getNamed("gmail")).toBeDefined();
    expect(cp.secretVault.getNamed("gcal")).toBeDefined();
    expect(cp.secretVault.getNamed("gdrive")).toBeDefined();

    // Reusing the same OAuth state must fail closed
    const replayCb = await fetch(
      `${baseUrl}/api/oauth/google/callback?code=auth_code_123&state=${encodeURIComponent(state)}`,
    );
    expect(replayCb.status).toBe(400);

    // 4. Gmail historyId poller: baseline -> inbound message (skipping SENT) -> Pub/Sub push
    const p1 = await cp.gmailPoller.pollOnce();
    expect(p1.connected).toBe(true);
    expect(p1.historyId).toBe("500");
    expect(p1.newMessages).toBe(0);

    const p2 = await cp.gmailPoller.pollOnce();
    expect(p2.newMessages).toBe(1);
    expect(p2.historyId).toBe("505");
    const gmailEvents = cp.bus.replay(1).filter((e) => e.topic === "webhook.gmail");
    expect(gmailEvents).toHaveLength(1);
    expect(gmailEvents[0]?.targetScope).toBe("email/alex@northstar.dev/thread/th_77");

    // Pub/Sub push webhook marks push active
    const pubsubData = Buffer.from(
      JSON.stringify({ emailAddress: "alex@northstar.dev", historyId: "505" }),
      "utf8",
    ).toString("base64");
    const pushRes = await fetch(`${baseUrl}/api/webhooks/gmail`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: { data: pubsubData } }),
    });
    expect(pushRes.status).toBe(200);
    expect(cp.gmailPoller.status().pushActive).toBe(true);

    // 5. Disconnect removes all 3 stored Google Workspace tokens
    const discRes = await fetch(`${baseUrl}/api/oauth/google/disconnect`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(discRes.status).toBe(200);
    expect(cp.secretVault.getNamed("gmail")).toBeUndefined();
    expect(cp.secretVault.getNamed("gcal")).toBeUndefined();
    expect(cp.secretVault.getNamed("gdrive")).toBeUndefined();
  }, 15_000);

  it("supports multiple accounts per person AND multiple org shared accounts with strict user isolation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-multi-oauth-"));
    const codeToEmail: Record<string, string> = {
      code_support: "support@acme.dev",
      code_sales: "sales@acme.dev",
      code_h_work: "hritik@acme.dev",
      code_h_pers: "hritik@gmail.com",
      code_s_work: "sarah@acme.dev",
    };
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === "https://oauth2.googleapis.com/token") {
        const params = new URLSearchParams(String(init?.body ?? ""));
        const code = params.get("code") ?? "";
        return new Response(
          JSON.stringify({
            access_token: `tok_${code}`,
            refresh_token: `ref_${code}`,
            expires_in: 3600,
          }),
          { status: 200 },
        );
      }
      if (url === "https://www.googleapis.com/oauth2/v2/userinfo") {
        const auth = new Headers(init?.headers).get("authorization") ?? "";
        const code = auth.replace(/^Bearer tok_/, "");
        return new Response(JSON.stringify({ email: codeToEmail[code] ?? "unknown@acme.dev" }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    const cp = createHorizonControlPlane({
      dataDir: dir,
      requireAuth: false,
      fetchImpl: fakeFetch,
      skipCliProbes: true,
    });
    const baseUrl = await cp.listen(0);
    cleanups.push(async () => {
      await cp.close();
      rmSync(dir, { recursive: true, force: true });
    });

    await fetch(`${baseUrl}/api/oauth/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        providerId: "google",
        clientId: "cid.apps.googleusercontent.com",
        clientSecret: "GOCSPX-multi",
      }),
    });

    const connectOne = async (
      code: string,
      opts: { scope: "service" | "personal"; userId?: string; label?: string },
    ) => {
      const start = await fetch(`${baseUrl}/api/oauth/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ providerId: "google", ...opts }),
      });
      const { state } = (await start.json()) as { state: string };
      const cb = await fetch(
        `${baseUrl}/api/oauth/google/callback?code=${code}&state=${encodeURIComponent(state)}`,
      );
      expect(cb.status).toBe(200);
    };

    // 2 org shared accounts + 2 personal accounts for Hritik + 1 personal account for Sarah
    await connectOne("code_support", { scope: "service", label: "support" });
    await connectOne("code_sales", { scope: "service", label: "sales" });
    await connectOne("code_h_work", { scope: "personal", userId: "usr_hritik", label: "work" });
    await connectOne("code_h_pers", { scope: "personal", userId: "usr_hritik", label: "personal" });
    await connectOne("code_s_work", { scope: "personal", userId: "usr_sarah", label: "work" });

    const orgList = (await (
      await fetch(`${baseUrl}/api/oauth/providers?scope=service`)
    ).json()) as {
      providers: { accounts: { email: string; label?: string; isDefault: boolean }[] }[];
    };
    const hritikList = (await (
      await fetch(`${baseUrl}/api/oauth/providers?scope=personal&userId=usr_hritik`)
    ).json()) as {
      providers: { accounts: { email: string; label?: string; isDefault: boolean }[] }[];
    };
    const sarahList = (await (
      await fetch(`${baseUrl}/api/oauth/providers?scope=personal&userId=usr_sarah`)
    ).json()) as {
      providers: { accounts: { email: string; label?: string; isDefault: boolean }[] }[];
    };

    expect(orgList.providers[0]?.accounts.map((a) => a.email)).toEqual([
      "support@acme.dev",
      "sales@acme.dev",
    ]);
    expect(hritikList.providers[0]?.accounts.map((a) => a.email)).toEqual([
      "hritik@acme.dev",
      "hritik@gmail.com",
    ]);
    expect(sarahList.providers[0]?.accounts.map((a) => a.email)).toEqual(["sarah@acme.dev"]);

    // Switch Hritik's default personal account & rename label
    const defRes = await fetch(`${baseUrl}/api/oauth/google/default`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        accountId: "hritik@gmail.com",
        scope: "personal",
        userId: "usr_hritik",
      }),
    });
    expect(defRes.status).toBe(200);

    // Remove just one of Hritik's accounts -> his other account stays intact & Sarah is untouched
    const rmRes = await fetch(`${baseUrl}/api/oauth/google/disconnect`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        accountId: "hritik@acme.dev",
        scope: "personal",
        userId: "usr_hritik",
      }),
    });
    expect(rmRes.status).toBe(200);

    const hritikAfter = (await (
      await fetch(`${baseUrl}/api/oauth/providers?scope=personal&userId=usr_hritik`)
    ).json()) as {
      providers: { accounts: { email: string; isDefault: boolean }[] }[];
    };
    expect(hritikAfter.providers[0]?.accounts.map((a) => a.email)).toEqual(["hritik@gmail.com"]);
    expect(cp.oauthManager.listAllConnectedAccounts("gmail")).toHaveLength(4);
  }, 15_000);

  it("resumes an empty GitHub baseline after restart and retries a broken event page without committing its ETag", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "horizon-github-watermark-"));
    const git = join(dataDir, "crews", "example", "repos", "app", ".git");
    mkdirSync(git, { recursive: true });
    writeFileSync(join(git, "config"), "url = https://github.com/acme/app.git\n");
    const polls: (string | null)[] = [];
    const events = Array.from({ length: 12 }, (_, i) => ({
      id: String(12 - i),
      type: "PushEvent",
      payload: { ref: "refs/heads/main" },
    }));
    const open = () =>
      createHorizonControlPlane({
        dataDir,
        skipCliProbes: true,
        fetchImpl: async (url, init) => {
          if (!String(url).includes("/repos/acme/app/events"))
            return new Response(null, { status: 404 });
          polls.push(new Headers(init?.headers).get("if-none-match"));
          if (polls.length === 1) return Response.json([], { headers: { etag: '"empty"' } });
          if (polls.length === 2) return Response.json([{}], { headers: { etag: '"bad"' } });
          return Response.json(events, { headers: { etag: '"full"' } });
        },
      });
    let cp = open();
    cleanups.push(async () => {
      await cp.close();
      rmSync(dataDir, { recursive: true, force: true });
    });
    cp.secretVault.setNamed("github", "test-account-one");
    expect((await cp.eventPoller.pollOnce()).newEvents).toBe(0);
    await cp.close();
    cp = open();
    expect((await cp.eventPoller.pollOnce()).newEvents).toBe(0);
    expect((await cp.eventPoller.pollOnce()).newEvents).toBe(12);
    await cp.close();
    cp = open();
    expect((await cp.eventPoller.pollOnce()).newEvents).toBe(0);
    cp.secretVault.setNamed("github", "test-account-two");
    expect((await cp.eventPoller.pollOnce()).newEvents).toBe(0);
    expect(polls).toEqual([null, '"empty"', '"empty"', '"full"', null]);
  });

  it("resumes Gmail from processed history across restarts and push notifications, without losing partial pages", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "horizon-mail-watermark-"));
    let mailbox = "one@example.test";
    let fail = true;
    const starts: string[] = [];
    const open = () => {
      const cp = createHorizonControlPlane({
        dataDir,
        skipCliProbes: true,
        fetchImpl: async (input) => {
          const url = new URL(String(input));
          if (url.pathname.endsWith("/profile"))
            return Response.json({ historyId: mailbox.startsWith("one") ? "100" : "200" });
          if (url.pathname.endsWith("/history")) {
            const start = url.searchParams.get("startHistoryId") ?? "";
            starts.push(start);
            if (start !== "100") return Response.json({ historyId: start });
            const last = url.searchParams.has("pageToken");
            if (fail && last) return Response.json({ historyId: "110", history: "invalid" });
            const message = { id: last ? "second" : "first" };
            return Response.json({
              historyId: "110",
              history: [{ messagesAdded: [{ message }] }],
              ...(!last ? { nextPageToken: "page2" } : {}),
            });
          }
          return Response.json({ id: url.pathname.split("/").at(-1), threadId: "thread" });
        },
      });
      cp.oauthManager.listAllConnectedAccounts = () => [
        { scope: "personal", ownerUserId: "test", id: "same-id", email: mailbox },
      ];
      cp.oauthManager.getValidAccessToken = async () => "test";
      return cp;
    };
    let cp = open();
    cleanups.push(async () => {
      await cp.close();
      rmSync(dataDir, { recursive: true, force: true });
    });
    expect((await cp.gmailPoller.pollOnce()).historyId).toBe("100");
    await cp.close();
    cp = open();
    expect(await cp.gmailPoller.pollOnce("110", mailbox)).toMatchObject({
      historyId: "100",
      newMessages: 0,
    });
    fail = false;
    expect(await cp.gmailPoller.pollOnce("110", mailbox)).toMatchObject({
      historyId: "110",
      newMessages: 2,
    });
    mailbox = "two@example.test";
    expect((await cp.gmailPoller.pollOnce()).historyId).toBe("200");
    mailbox = "one@example.test";
    await cp.close();
    cp = open();
    expect(await cp.gmailPoller.pollOnce()).toMatchObject({ historyId: "110", newMessages: 0 });
    expect(starts).toEqual(["100", "100", "100", "100", "110"]);
  });

  it("enforces read/write auth, persists adminToken & pool configs, enforces signed webhooks, and polls GitHub with ETags", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-aws-poller-"));
    let pollCall = 0;
    const seenIfNoneMatch: (string | null)[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("/repos/acme/app/events")) {
        pollCall += 1;
        const headers = new Headers(init?.headers);
        seenIfNoneMatch.push(headers.get("if-none-match"));
        if (pollCall === 1) {
          return new Response(
            JSON.stringify([
              {
                id: "evt_100",
                type: "PushEvent",
                actor: { login: "alice" },
                payload: { ref: "refs/heads/main", head: "aaaaaaa" },
              },
            ]),
            { status: 200, headers: { etag: 'W/"etag-v1"' } },
          );
        }
        if (pollCall === 2) {
          return new Response(null, { status: 304 });
        }
        return new Response(
          JSON.stringify([
            {
              id: "evt_102",
              type: "PullRequestEvent",
              actor: { login: "bob" },
              payload: {
                action: "closed",
                pull_request: { number: 42, merged: true, title: "Fix auth" },
              },
            },
            {
              id: "evt_101",
              type: "PullRequestReviewEvent",
              actor: { login: "carol" },
              payload: {
                review: { state: "approved", body: "Looks great" },
                pull_request: { number: 42 },
              },
            },
            {
              id: "evt_100",
              type: "PushEvent",
              actor: { login: "alice" },
              payload: { ref: "refs/heads/main", head: "aaaaaaa" },
            },
          ]),
          { status: 200, headers: { etag: 'W/"etag-v2"' } },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const cp1 = createHorizonControlPlane({
      dataDir: dir,
      requireAuth: true,
      requireSignedWebhooks: true,
      publicUrl: "https://horizon.acme.test",
      fetchImpl: mockFetch,
      skipCliProbes: true,
    });
    const url1 = await cp1.listen(0);
    cleanups.push(async () => {
      await cp1.close();
      rmSync(dir, { recursive: true, force: true });
    });

    // 1. Sensitive reads require Bearer auth when requireAuth=true
    expect((await fetch(`${url1}/api/state`)).status).toBe(401);
    expect((await fetch(`${url1}/api/webhooks/config`)).status).toBe(401);
    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${cp1.adminToken}`,
    };
    expect((await fetch(`${url1}/api/state`, { headers: authHeaders })).status).toBe(200);

    // 2. Fail-closed signed webhook enforcement until secret is configured
    const unsignedRes = await fetch(`${url1}/api/webhooks/github`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-github-event": "push" },
      body: JSON.stringify({ repository: { full_name: "acme/app" }, ref: "refs/heads/main" }),
    });
    expect(unsignedRes.status).toBe(401);

    const saveWh = await fetch(`${url1}/api/webhooks/config`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ githubSecret: "whsec_live_123" }),
    });
    expect(saveWh.status).toBe(200);
    const whCfg = (await (
      await fetch(`${url1}/api/webhooks/config`, { headers: authHeaders })
    ).json()) as {
      urls: { github: string };
      secrets: { github: boolean };
      requireSignedWebhooks: boolean;
    };
    expect(whCfg.urls.github).toBe("https://horizon.acme.test/api/webhooks/github");
    expect(whCfg.secrets.github).toBe(true);
    expect(whCfg.requireSignedWebhooks).toBe(true);

    // 3. Configurable native Modal pool: save non-secret config + secret in vault, then PATCH without re-sending secret
    const addModal = await fetch(`${url1}/api/sandboxes/pools`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        providerId: "modal",
        name: "Modal AWS Burst",
        config: {
          tokenId: "ak-aws-1",
          tokenSecret: "as-aws-secret",
          appName: "acme-prod",
          gpu: "T4",
          region: "us-east-1",
        },
      }),
    });
    expect(addModal.status).toBe(201);
    const { pool: modalPool } = (await addModal.json()) as {
      pool: { id: string; providerId?: string };
    };
    expect(modalPool.providerId).toBe("modal");

    const cfgBefore = (await (
      await fetch(`${url1}/api/sandboxes/pools/${modalPool.id}/config`, { headers: authHeaders })
    ).json()) as {
      config: Record<string, string>;
      savedSecrets: Record<string, boolean>;
    };
    expect(cfgBefore.config.tokenId).toBe("ak-aws-1");
    expect(cfgBefore.config.gpu).toBe("T4");
    expect(cfgBefore.config.tokenSecret).toBeUndefined();
    expect(cfgBefore.savedSecrets.tokenSecret).toBe(true);

    const patchPool = await fetch(`${url1}/api/sandboxes/pools/${modalPool.id}`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ name: "Modal A10G Burst", config: { gpu: "A10G" } }),
    });
    expect(patchPool.status).toBe(200);

    // 4. Local GitHub ETag poller: baseline -> 304 -> new events -> suppressed after live webhook
    cp1.secretVault.setNamed("github", "ghp_poller_test");
    const baseCrew = cp1.getState().crews[0];
    if (baseCrew) {
      await fetch(`${url1}/api/crews`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          crew: {
            ...baseCrew,
            id: "crew/acme-repo",
            name: "Acme Repo Crew",
            summary: "Maintains acme/app repository",
            access: { ...baseCrew.access, serviceConnectors: ["github"] },
          },
        }),
      });
    }

    const p1 = await cp1.eventPoller.pollOnce();
    expect(p1.polledRepos).toContain("acme/app");
    expect(p1.newEvents).toBe(0);

    const p2 = await cp1.eventPoller.pollOnce();
    expect(p2.notModified).toBe(1);
    expect(seenIfNoneMatch[1]).toBe('W/"etag-v1"');

    const p3 = await cp1.eventPoller.pollOnce();
    expect(p3.newEvents).toBe(2);
    const busEvents = cp1.bus.replay(1).filter((e) => e.topic === "webhook.github");
    expect(busEvents.some((e) => e.targetScope === "pr/acme/app/42")).toBe(true);

    // Live signed webhook suppresses redundant polling for acme/app
    const livePayload = JSON.stringify({
      repository: { full_name: "acme/app" },
      pull_request: { number: 43 },
      action: "opened",
    });
    const sig = `sha256=${createHmac("sha256", "whsec_live_123").update(livePayload).digest("hex")}`;
    const liveRes = await fetch(`${url1}/api/webhooks/github`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-hub-signature-256": sig,
      },
      body: livePayload,
    });
    expect(liveRes.status).toBe(200);
    const p4 = await cp1.eventPoller.pollOnce();
    expect(p4.polledRepos).not.toContain("acme/app");

    // 5. Restart control plane -> adminToken & Modal pool config persist cleanly
    const savedAdminToken = cp1.adminToken;
    await cp1.close();
    const cp2 = createHorizonControlPlane({
      dataDir: dir,
      requireAuth: true,
      fetchImpl: mockFetch,
      skipCliProbes: true,
    });
    const url2 = await cp2.listen(0);
    cleanups.push(async () => {
      await cp2.close();
    });
    expect(cp2.adminToken).toBe(savedAdminToken);
    const cfgAfterRestart = (await (
      await fetch(`${url2}/api/sandboxes/pools/${modalPool.id}/config`, {
        headers: { authorization: `Bearer ${savedAdminToken}` },
      })
    ).json()) as { config: Record<string, string>; savedSecrets: Record<string, boolean> };
    expect(cfgAfterRestart.config.gpu).toBe("A10G");
    expect(cfgAfterRestart.savedSecrets.tokenSecret).toBe(true);
  }, 15_000);
});
