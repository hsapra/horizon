import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInitialWorkbenchState } from "@horizon/core";
import { afterEach, describe, expect, it } from "vitest";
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

function authHeaders(token: string): Record<string, string> {
  return {
    "content-type": "application/json",
    authorization: `Bearer ${token}`,
  };
}

async function bootServer() {
  const dir = mkdtempSync(join(tmpdir(), "horizon-srv-"));
  const cp: HorizonControlPlane = createHorizonControlPlane({ dataDir: dir, skipCliProbes: true });
  const baseUrl = await cp.listen(0);
  cleanups.push(async () => {
    await cp.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { cp, baseUrl };
}

describe("@horizon/server live control plane integration", () => {
  it("streams workspace changes over the authenticated event bus", async () => {
    const { cp, baseUrl } = await bootServer();
    const ac = new AbortController();
    try {
      const res = await fetch(`${baseUrl}/api/events`, {
        signal: ac.signal,
        headers: authHeaders(cp.adminToken),
      });
      expect(res.status).toBe(200);
      const reader = res.body?.getReader();
      await reader?.read();
      const setup = await fetch(`${baseUrl}/api/org/setup`, {
        method: "POST",
        headers: authHeaders(cp.adminToken),
        body: JSON.stringify({ orgName: "Seaglass", adminName: "Owner" }),
      });
      expect(setup.status).toBe(200);
      const event = new TextDecoder().decode((await reader?.read())?.value);
      expect(event).toContain("event: bus");
      expect(event).toContain("org.initialized");
      expect(event).toContain("Seaglass");
    } finally {
      ac.abort();
    }
  });

  it("enforces single-use signed invite links and rejects replay or tampering", async () => {
    const { cp, baseUrl } = await bootServer();

    const invRes = await fetch(`${baseUrl}/api/auth/invite`, {
      method: "POST",
      headers: authHeaders(cp.adminToken),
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

    const salesCreated = (await (
      await fetch(`${baseUrl}/api/org/members`, {
        method: "POST",
        headers: authHeaders(cp.adminToken),
        body: JSON.stringify({ name: "Sales Member", team: "sales", role: "member" }),
      })
    ).json()) as { member: { id: string } };
    const financeCreated = (await (
      await fetch(`${baseUrl}/api/org/members`, {
        method: "POST",
        headers: authHeaders(cp.adminToken),
        body: JSON.stringify({ name: "Finance Member", team: "finance", role: "member" }),
      })
    ).json()) as { member: { id: string } };

    const salesToken = cp.sessionStore.issue({
      userId: salesCreated.member.id,
      name: "Sales Member",
      role: "member",
      teams: ["sales"],
    });
    const financeToken = cp.sessionStore.issue({
      userId: financeCreated.member.id,
      name: "Finance Member",
      role: "member",
      teams: ["finance"],
    });

    const salesRes = await fetch(`${baseUrl}/api/wiki/search?q=margin`, {
      headers: authHeaders(salesToken),
    });
    expect(((await salesRes.json()) as { hits: unknown[] }).hits).toHaveLength(0);

    const financeRes = await fetch(`${baseUrl}/api/wiki/search?q=margin`, {
      headers: authHeaders(financeToken),
    });
    expect(((await financeRes.json()) as { hits: unknown[] }).hits).toHaveLength(1);
  });

  it("refuses damaged workspace state instead of reopening first-run setup", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "horizon-state-"));
    const file = join(dataDir, "workbench-state.json");
    try {
      for (const data of ["{", '{"state":{},"org":{}}']) {
        writeFileSync(file, data);
        expect(() => createHorizonControlPlane({ dataDir })).toThrow(/workbench-state.json/);
        expect(readFileSync(file, "utf8")).toBe(data);
      }
      expect(existsSync(join(dataDir, "vault.key"))).toBe(false);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("does not keep a second copy of each rotated credential", () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-vault-"));
    try {
      const vault = createEncryptedHostVault(dir);
      const size = () => readFileSync(join(dir, "vault.enc")).length;
      vault.setNamed("connector", "first");
      const initial = size();
      for (let i = 0; i < 10; i++) vault.setNamed("connector", `next${i}`);
      expect(size()).toBe(initial);
      expect(createEncryptedHostVault(dir).getNamed("connector")).toBe("next9");
      vault.deleteNamed("connector");
      expect(createEncryptedHostVault(dir).getNamed("connector")).toBeUndefined();
      expect(size()).toBeLessThan(initial);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never replaces a missing, invalid or mismatched key for an existing vault", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "horizon-vault-"));
    const keyPath = join(dataDir, "vault.key");
    const encPath = join(dataDir, "vault.enc");
    try {
      createEncryptedHostVault(dataDir).setNamed("test", "retained");
      const key = readFileSync(keyPath);
      const original = readFileSync(encPath);
      rmSync(keyPath);
      expect(() => createHorizonControlPlane({ dataDir })).toThrow(/vault.key/);
      expect(existsSync(keyPath)).toBe(false);
      for (const badKey of ["truncated", "00".repeat(32)]) {
        writeFileSync(keyPath, badKey);
        expect(() => createHorizonControlPlane({ dataDir })).toThrow(/vault/);
        expect(readFileSync(keyPath, "utf8")).toBe(badKey);
        expect(readFileSync(encPath)).toEqual(original);
      }
      writeFileSync(keyPath, key);
      writeFileSync(encPath, "{");
      expect(() => createHorizonControlPlane({ dataDir })).toThrow(/vault.enc/);
      expect(readFileSync(encPath, "utf8")).toBe("{");
      writeFileSync(encPath, original);
      expect(createEncryptedHostVault(dataDir).getNamed("test")).toBe("retained");
    } finally {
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

  it("configures sandbox pools, a default sandbox and per-tool MCP permissions", async () => {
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

    // Add a custom Modal pool and set it as org default
    const poolRes = await fetch(`${baseUrl}/api/sandboxes/pools`, {
      method: "POST",
      headers: authHeaders(cp.adminToken),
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
      headers: authHeaders(cp.adminToken),
      body: JSON.stringify({ poolId: pool.id }),
    });
    expect(defRes.status).toBe(200);
    expect(cp.getState().defaultSandboxPoolId).toBe(pool.id);

    // Connect Linear MCP preset -> all tools start disabled -> read tool can be enabled, write tool is rejected
    const mcpRes = await fetch(`${baseUrl}/api/mcp/servers`, {
      method: "POST",
      headers: authHeaders(cp.adminToken),
      body: JSON.stringify({ presetId: "linear", token: "lin_api_test" }),
    });
    expect(mcpRes.status).toBe(201);
    const { server: linear } = (await mcpRes.json()) as {
      server: { id: string; tools: { name: string; effect: string; enabled: boolean }[] };
    };
    expect(linear.tools.every((t) => t.enabled === false)).toBe(true);

    const writeToggle = await fetch(`${baseUrl}/api/mcp/servers/linear/tools`, {
      method: "PATCH",
      headers: authHeaders(cp.adminToken),
      body: JSON.stringify({ toolName: "update_issue", enabled: true }),
    });
    expect(writeToggle.status).toBe(400);

    const readToggle = await fetch(`${baseUrl}/api/mcp/servers/linear/tools`, {
      method: "PATCH",
      headers: authHeaders(cp.adminToken),
      body: JSON.stringify({ toolName: "list_issues", enabled: true }),
    });
    expect(readToggle.status).toBe(200);

    const listMcp = (await (
      await fetch(`${baseUrl}/api/mcp/servers`, { headers: authHeaders(cp.adminToken) })
    ).json()) as {
      presets: unknown[];
      servers: { id: string; tools: { name: string; enabled: boolean }[] }[];
    };
    expect(listMcp.presets).toHaveLength(5);
    expect(listMcp.servers[0]?.tools.find((t) => t.name === "list_issues")?.enabled).toBe(true);
    expect(listMcp.servers[0]?.tools.find((t) => t.name === "update_issue")?.enabled).toBe(false);

    // Microsoft Teams webhook check succeeds
    const teamsRes = await fetch(`${baseUrl}/api/connectors/test`, {
      method: "POST",
      headers: authHeaders(cp.adminToken),
      body: JSON.stringify({
        connector: "teams",
        token: "https://acme.webhook.office.com/webhookb2/abc",
      }),
    });
    expect(((await teamsRes.json()) as { healthy: boolean }).healthy).toBe(true);
  });

  it("starts empty and rejects retired crew creation, scheduling and tick routes", async () => {
    const { cp, baseUrl } = await bootServer();
    const setup = await fetch(`${baseUrl}/api/org/setup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        orgName: "Meridian Cloud",
        adminName: "Hritik",
        teams: ["Engineering", "Security"],
        loadSamples: true,
      }),
    });
    expect(setup.status).toBe(200);
    const clean = cp.getState();
    expect(clean.crews).toHaveLength(0);
    expect(clean.sandboxPools).toHaveLength(1);
    expect(clean.sandboxPools[0]?.id).toBe("pool-local-host");
    expect(clean.modelRoutes).toHaveLength(0);
    expect(clean.hostAppliance.tailscaleUrl).toBe(baseUrl);

    const headers = authHeaders(cp.adminToken);
    const crew = createInitialWorkbenchState().crews[0];
    if (!crew) throw new Error("Missing legacy fixture");
    const before = cp.bus.replay(1);
    expect((await fetch(`${baseUrl}/api/daemon/status`, { headers })).status).toBe(404);
    expect((await fetch(`${baseUrl}/api/webhooks/github`, { method: "POST" })).status).toBe(401);
    for (const path of [
      "/api/crews",
      "/api/crews/plan",
      `/api/crews/${encodeURIComponent(crew.id)}/tick`,
      `/api/crews/${encodeURIComponent(crew.id)}/meta-loop`,
      "/api/chat",
      "/api/inbox/a/resolve",
      "/api/oauth/gmail/poll",
      "/api/wiki/bootstrap",
      "/api/wiki/ingest",
      "/api/webhooks/event",
    ]) {
      const response = await fetch(baseUrl + path, {
        method: "POST",
        headers,
        body: JSON.stringify({ crew, goal: crew.name }),
      });
      expect(response.status, path).toBe(404);
      expect(await response.json(), path).toEqual({ error: "not_found" });
    }
    expect(cp.bus.replay(1)).toEqual(before);
    expect(cp.getState().crews).toEqual([]);
    expect(cp.getState().workingNow).toEqual([]);
    const goals = await fetch(`${baseUrl}/api/goals`, { headers });
    expect(goals.status).toBe(200);
    expect(await goals.json()).toEqual([]);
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

    const beforeStatus = (await (
      await fetch(`${baseUrl}/api/connectors/status`, { headers: authHeaders(cp.adminToken) })
    ).json()) as {
      connected: Record<string, { connected: boolean; account?: string }>;
    };
    expect(beforeStatus.connected.github).toEqual({ connected: false });

    const testRes = await fetch(`${baseUrl}/api/connectors/test`, {
      method: "POST",
      headers: authHeaders(cp.adminToken),
      body: JSON.stringify({ connector: "github", mode: "cli" }),
    });
    const rawBody = await testRes.text();
    expect(rawBody).not.toContain("gho_secret_cli_token");
    expect(JSON.parse(rawBody)).toMatchObject({ healthy: true, account: "octocat-ops" });
    const ownerId = cp.getState().orgMembers[0]?.id ?? "usr_admin";
    expect(cp.secretVault.getNamed(`personal:${ownerId}:github`)).toBe("gho_secret_cli_token");
    expect(cp.secretVault.getNamed("github")).toBeUndefined();

    const afterStatus = (await (
      await fetch(`${baseUrl}/api/connectors/status`, { headers: authHeaders(cp.adminToken) })
    ).json()) as {
      connected: Record<string, { connected: boolean; account?: string }>;
    };
    expect(afterStatus.connected.github).toEqual({ connected: true, account: "octocat-ops" });
  });

  it("uses PKCE and single-use state for Google Workspace OAuth", async () => {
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
      return new Response(JSON.stringify({}), { status: 200 });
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

    // Discover guided OAuth provider & allowlist URLs
    const listBefore = (await (
      await fetch(`${baseUrl}/api/oauth/providers`, { headers: authHeaders(cp.adminToken) })
    ).json()) as {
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

    // Save BYOK client credentials & start PKCE OAuth flow
    const cfgRes = await fetch(`${baseUrl}/api/oauth/config`, {
      method: "POST",
      headers: authHeaders(cp.adminToken),
      body: JSON.stringify({
        providerId: "google",
        clientId: "123456.apps.googleusercontent.com",
        clientSecret: "GOCSPX-test-secret",
      }),
    });
    expect(cfgRes.status).toBe(200);

    const startRes = await fetch(`${baseUrl}/api/oauth/start`, {
      method: "POST",
      headers: authHeaders(cp.adminToken),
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

    // Complete OAuth callback -> verifies PKCE, stores encrypted bundles under caller's personal key
    const cbRes = await fetch(
      `${baseUrl}/api/oauth/google/callback?code=auth_code_123&state=${encodeURIComponent(state)}`,
    );
    expect(cbRes.status).toBe(200);
    expect(await cbRes.text()).toContain("alex@northstar.dev");
    expect(exchangedCodeVerifier.length).toBeGreaterThan(20);
    const ownerId = cp.getState().orgMembers[0]?.id ?? "usr_admin";
    expect(cp.secretVault.getNamed(`personal:${ownerId}:gmail`)).toBeDefined();
    expect(cp.secretVault.getNamed(`personal:${ownerId}:gcal`)).toBeDefined();
    expect(cp.secretVault.getNamed(`personal:${ownerId}:gdrive`)).toBeDefined();
    expect(cp.secretVault.getNamed("gmail")).toBeUndefined();

    // Reusing the same OAuth state must fail closed
    const replayCb = await fetch(
      `${baseUrl}/api/oauth/google/callback?code=auth_code_123&state=${encodeURIComponent(state)}`,
    );
    expect(replayCb.status).toBe(400);

    // Disconnect removes all 3 stored Google Workspace tokens
    const discRes = await fetch(`${baseUrl}/api/oauth/google/disconnect`, {
      method: "POST",
      headers: authHeaders(cp.adminToken),
      body: JSON.stringify({}),
    });
    expect(discRes.status).toBe(200);
    expect(cp.secretVault.getNamed(`personal:${ownerId}:gmail`)).toBeUndefined();
    expect(cp.secretVault.getNamed(`personal:${ownerId}:gcal`)).toBeUndefined();
    expect(cp.secretVault.getNamed(`personal:${ownerId}:gdrive`)).toBeUndefined();
  }, 15_000);

  it("supports multiple personal accounts per person with strict user isolation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-multi-oauth-"));
    const codeToEmail: Record<string, string> = {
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
      headers: authHeaders(cp.adminToken),
      body: JSON.stringify({
        providerId: "google",
        clientId: "cid.apps.googleusercontent.com",
        clientSecret: "GOCSPX-multi",
      }),
    });

    const hritikToken = cp.sessionStore.issue({
      userId: "usr_hritik",
      name: "Hritik",
      role: "member",
      teams: ["Engineering"],
    });
    const sarahToken = cp.sessionStore.issue({
      userId: "usr_sarah",
      name: "Sarah",
      role: "member",
      teams: ["Sales"],
    });

    const connectOne = async (code: string, token: string, opts: { label?: string }) => {
      const start = await fetch(`${baseUrl}/api/oauth/start`, {
        method: "POST",
        headers: authHeaders(token),
        body: JSON.stringify({ providerId: "google", ...opts }),
      });
      const { state } = (await start.json()) as { state: string };
      const cb = await fetch(
        `${baseUrl}/api/oauth/google/callback?code=${code}&state=${encodeURIComponent(state)}`,
      );
      expect(cb.status).toBe(200);
    };

    // 2 personal accounts for Hritik + 1 personal account for Sarah
    await connectOne("code_h_work", hritikToken, { label: "work" });
    await connectOne("code_h_pers", hritikToken, { label: "personal" });
    await connectOne("code_s_work", sarahToken, { label: "work" });

    const hritikList = (await (
      await fetch(`${baseUrl}/api/oauth/providers`, {
        headers: authHeaders(hritikToken),
      })
    ).json()) as {
      providers: { accounts: { email: string; label?: string; isDefault: boolean }[] }[];
    };
    const sarahList = (await (
      await fetch(`${baseUrl}/api/oauth/providers`, {
        headers: authHeaders(sarahToken),
      })
    ).json()) as {
      providers: { accounts: { email: string; label?: string; isDefault: boolean }[] }[];
    };

    expect(hritikList.providers[0]?.accounts.map((a) => a.email)).toEqual([
      "hritik@acme.dev",
      "hritik@gmail.com",
    ]);
    expect(sarahList.providers[0]?.accounts.map((a) => a.email)).toEqual(["sarah@acme.dev"]);

    // Switch Hritik's default personal account
    const defRes = await fetch(`${baseUrl}/api/oauth/google/default`, {
      method: "POST",
      headers: authHeaders(hritikToken),
      body: JSON.stringify({
        accountId: "hritik@gmail.com",
      }),
    });
    expect(defRes.status).toBe(200);

    // Remove just one of Hritik's accounts -> his other account stays intact & Sarah is untouched
    const rmRes = await fetch(`${baseUrl}/api/oauth/google/disconnect`, {
      method: "POST",
      headers: authHeaders(hritikToken),
      body: JSON.stringify({
        accountId: "hritik@acme.dev",
      }),
    });
    expect(rmRes.status).toBe(200);

    const hritikAfter = (await (
      await fetch(`${baseUrl}/api/oauth/providers`, {
        headers: authHeaders(hritikToken),
      })
    ).json()) as {
      providers: { accounts: { email: string; isDefault: boolean }[] }[];
    };
    expect(hritikAfter.providers[0]?.accounts.map((a) => a.email)).toEqual(["hritik@gmail.com"]);
    expect(cp.oauthManager.listAllConnectedAccounts("gmail")).toHaveLength(2);
  }, 15_000);

  it("requires read access and restores the admin token and sandbox pool secrets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-server-"));
    const cp1 = createHorizonControlPlane({
      dataDir: dir,
      skipCliProbes: true,
    });
    const url1 = await cp1.listen(0);
    cleanups.push(async () => {
      await cp1.close();
      rmSync(dir, { recursive: true, force: true });
    });

    // Sensitive reads require Bearer auth
    expect((await fetch(`${url1}/api/state`)).status).toBe(401);
    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${cp1.adminToken}`,
    };
    expect((await fetch(`${url1}/api/state`, { headers: authHeaders })).status).toBe(200);

    // Configurable native Modal pool: save non-secret config + secret in vault, then PATCH without re-sending secret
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

    // Restart control plane -> adminToken & Modal pool config persist cleanly
    const savedAdminToken = cp1.adminToken;
    await cp1.close();
    const cp2 = createHorizonControlPlane({
      dataDir: dir,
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
