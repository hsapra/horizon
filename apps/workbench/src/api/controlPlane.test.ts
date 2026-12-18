import { createInitialWorkbenchState } from "@horizon/core";
import { describe, expect, it } from "vitest";
import { createControlPlane, resolveApiBase } from "./controlPlane";

interface Call {
  readonly url: string;
  readonly init: RequestInit | undefined;
}

function fakeFetch(respond: (url: string) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return respond(String(input));
  };
  return { calls, fetchImpl: fetchImpl as typeof fetch };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("control plane client", () => {
  it("sends the signed-in owner's reviewed revision and budget without sending evidence", async () => {
    const { calls, fetchImpl } = fakeFetch(() => json(200, []));
    const api = createControlPlane("http://cp", fetchImpl);
    api.setToken("owner-token");
    await api.listGoals();
    await api.createGoal("Reduce response time");
    const goal = { id: "goal/one", revision: 3, readings: [{ value: 0 }] };
    await api.updateGoal(goal, "revise", "Check daily");
    await api.updateGoal(goal, "approve", undefined, 8_500_001);
    expect(calls.map((c) => c.url)).toEqual([
      "http://cp/api/goals",
      "http://cp/api/goals",
      "http://cp/api/goals/goal%2Fone/revise",
      "http://cp/api/goals/goal%2Fone/approve",
    ]);
    for (const { init } of calls)
      expect(init?.headers).toMatchObject({ authorization: "Bearer owner-token" });
    expect(calls.slice(1).map(({ init }) => JSON.parse(String(init?.body)))).toEqual([
      { objective: "Reduce response time" },
      { revision: 3, feedback: "Check daily" },
      { revision: 3, budgetMicroUsd: 8_500_001 },
    ]);
  });

  it("hydrates state from GET /api/state", async () => {
    const state = createInitialWorkbenchState();
    const { calls, fetchImpl } = fakeFetch(() => json(200, state));
    const api = createControlPlane("http://cp", fetchImpl);
    const result = await api.getState();
    expect(result.ok && result.data.orgName).toBe("Northstar Labs");
    expect(calls[0]?.url).toBe("http://cp/api/state");
  });

  it("creates an invite and joins with it, mapping 401 and 410 errors", async () => {
    const replies = [
      json(201, { token: "abc.def", joinPath: "/join/abc.def", expiresAtMs: 99 }),
      json(200, {
        ok: true,
        session: { userId: "usr_1", name: "Ada", role: "member", team: "general" },
      }),
      json(401, { error: "invalid_invite" }),
      json(410, { error: "invite_expired" }),
      json(410, { error: "invite_used" }),
    ];
    const { calls, fetchImpl } = fakeFetch(() => replies.shift() ?? json(500, {}));
    const api = createControlPlane("http://cp", fetchImpl);

    const invite = await api.invite("builder", "Revenue");
    expect(invite.ok && invite.data.token).toBe("abc.def");
    expect(JSON.parse(String(calls[0]?.init?.body))).toMatchObject({
      role: "builder",
      team: "Revenue",
    });

    const joined = await api.join("abc.def", "Ada");
    expect(joined.ok && joined.data.name).toBe("Ada");
    expect((await api.join("bad", "Ada")).ok === false && "invalid_invite").toBe("invalid_invite");
    const expired = await api.join("old", "Ada");
    const used = await api.join("used", "Ada");
    expect(expired.ok ? null : expired.error).toBe("invite_expired");
    expect(used.ok ? null : used.error).toBe("invite_used");
  });

  it("reports offline instead of throwing, and probes with a timeout", async () => {
    const down = createControlPlane(
      "http://cp",
      fakeFetch(() => Promise.reject(new TypeError("refused"))).fetchImpl,
    );
    const result = await down.getState();
    expect(result.ok ? null : result.error).toBe("offline");
    expect(await down.probe()).toBeNull();

    const hanging = createControlPlane(
      "http://cp",
      ((_: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        })) as typeof fetch,
    );
    expect(await hanging.probe(20)).toBeNull();

    const up = createControlPlane(
      "http://cp",
      fakeFetch(() => json(200, { status: "ok", busSeq: 0 })).fetchImpl,
    );
    expect((await up.probe())?.status).toBe("ok");
  });

  it("attaches a bearer token once set, stores tokens from setup and join, and clears it", async () => {
    const replies = [
      json(200, { initialized: false, orgName: "", teams: [] }),
      json(200, { ok: true, orgName: "Acme Corp", sessionToken: "sess_admin" }),
      json(200, { initialized: true, orgName: "Acme Corp", teams: ["Sales"], adminName: "Ada" }),
      json(200, {
        ok: true,
        session: { userId: "u", name: "Bo", role: "member", team: "Sales" },
        sessionToken: "sess_bo",
      }),
      json(200, { initialized: true, orgName: "Acme Corp", teams: [] }),
      json(200, { initialized: true, orgName: "Acme Corp", teams: [] }),
    ];
    const { calls, fetchImpl } = fakeFetch(() => replies.shift() ?? json(500, {}));
    const api = createControlPlane("http://cp", fetchImpl);
    const auth = (i: number) => new Headers(calls[i]?.init?.headers).get("authorization");

    expect((await api.getOrg()).ok).toBe(true);
    expect(auth(0)).toBeNull();
    const setup = await api.setupOrg({
      orgName: "Acme Corp",
      adminName: "Ada",
      teams: ["Sales"],
    });
    expect(setup.ok && setup.data.orgName).toBe("Acme Corp");
    expect(JSON.parse(String(calls[1]?.init?.body))).toMatchObject({
      teams: ["Sales"],
    });
    const org = await api.getOrg();
    expect(org.ok && org.data.adminName).toBe("Ada");
    expect(auth(2)).toBe("Bearer sess_admin");
    await api.join("tok", "Bo");
    await api.getOrg();
    expect(auth(4)).toBe("Bearer sess_bo");
    api.setToken(null);
    await api.getOrg();
    expect(auth(5)).toBeNull();
  });

  it("maps 401, 404, and 409 to typed errors", async () => {
    const replies = [
      json(401, { error: "unauthorized" }),
      json(404, { error: "not_found" }),
      json(409, { error: "already_initialized" }),
    ];
    const api = createControlPlane(
      "http://cp",
      fakeFetch(() => replies.shift() ?? json(500, {})).fetchImpl,
    );
    const a = await api.getOrg();
    const b = await api.listSandboxProviders();
    expect(a.ok ? null : a.error).toBe("unauthorized");
    expect(b.ok ? null : b.error).toBe("not_found");
    const c = await api.setupOrg({
      orgName: "A",
      adminName: "B",
      teams: ["C"],
    });
    expect(c.ok ? null : c.error).toBe("conflict");
  });

  it("fills in doctor fields an older control plane leaves out", async () => {
    const api = createControlPlane(
      "http://cp",
      fakeFetch(() =>
        json(200, {
          nodeVersion: "22.4.0",
          nodeOk: true,
          sandbox: null,
          ollamaReachable: false,
          proxyActive: true,
        }),
      ).fetchImpl,
    );
    const doctor = await api.getDoctor();
    expect(doctor.ok && doctor.data.ollamaModels).toEqual([]);
    expect(doctor.ok && doctor.data.clis.map((c) => c.binary)).toEqual(["claude", "codex", "agy"]);
    expect(
      doctor.ok && doctor.data.clis.every((c) => !c.installed && c.loginCommand.length > 0),
    ).toBe(true);
  });

  it("posts provider, model, connector, and pairing requests with typed bodies", async () => {
    const replies = [
      json(200, {
        providers: [
          {
            id: "e2b",
            displayName: "E2B",
            description: "",
            logoId: "e2b",
            isolation: "microvm",
            outboundOnly: false,
            supportsPauseResume: true,
            configFields: [],
          },
        ],
      }),
      json(200, { healthy: true, detail: "ok", latencyMs: 42 }),
      json(200, {
        pairingToken: "pair_1",
        command: "npx @horizon/horizond connect --token pair_1",
      }),
      json(200, { healthy: true, detail: "Signed in", models: ["sonnet"] }),
      json(200, { healthy: false, detail: "invalid_auth" }),
    ];
    const { calls, fetchImpl } = fakeFetch(() => replies.shift() ?? json(500, {}));
    const api = createControlPlane("http://cp", fetchImpl);
    const body = (i: number) => JSON.parse(String(calls[i]?.init?.body));

    const providers = await api.listSandboxProviders();
    expect(providers.ok && providers.data.providers[0]?.id).toBe("e2b");
    const test = await api.testSandboxProvider("e2b", { apiKey: "k" });
    expect(test.ok && test.data.latencyMs).toBe(42);
    expect(body(1)).toEqual({ providerId: "e2b", config: { apiKey: "k" } });
    const pairing = await api.createRunnerPairing("https://acme.ts.net");
    expect(pairing.ok && pairing.data.pairingToken).toBe("pair_1");
    expect(body(2)).toEqual({ controlPlaneUrl: "https://acme.ts.net" });
    const model = await api.testModelProvider({ provider: "anthropic", mode: "cli" });
    expect(model.ok && model.data.models).toEqual(["sonnet"]);
    expect(calls[3]?.url).toBe("http://cp/api/models/test");
    const connector = await api.testConnector("slack", "xoxb-1");
    expect(connector.ok && connector.data.healthy).toBe(false);
    expect(body(4)).toEqual({ connector: "slack", token: "xoxb-1" });
  });

  it("talks to its own origin unless served by the Vite dev server", () => {
    expect(resolveApiBase(undefined, "4311")).toBe("");
    expect(resolveApiBase(undefined, "")).toBe("");
    expect(resolveApiBase(undefined, "5173")).toBe("http://127.0.0.1:4310");
    expect(resolveApiBase("http://cp:9000", "5173")).toBe("http://cp:9000");
  });

  it("persists the org default sandbox", async () => {
    const { calls, fetchImpl } = fakeFetch(() => json(200, { ok: true }));
    const api = createControlPlane("", fetchImpl);
    expect((await api.setDefaultSandbox("sb-e2b")).ok).toBe(true);
    expect(calls[0]?.url).toBe("/api/settings/default-sandbox");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ poolId: "sb-e2b" });
  });

  it("adds sandbox pools and manages MCP servers with typed bodies", async () => {
    const pool = createInitialWorkbenchState().sandboxPools[0];
    const server = {
      id: "executor",
      name: "Executor",
      kind: "executor",
      scope: "personal",
      logoId: "mcp",
      url: "http://127.0.0.1:4488/org/acme/mcp",
      status: "connected",
      tools: [{ name: "tools.tickets.list", description: "", effect: "read", enabled: false }],
    };
    const replies = [
      json(201, { ok: true, pool }),
      json(200, { presets: [], servers: [server] }),
      json(201, { ok: true, server }),
      json(200, { ok: true, server }),
      json(200, { ok: true, removed: true, id: "executor", scope: "personal" }),
    ];
    const { calls, fetchImpl } = fakeFetch(() => replies.shift() ?? json(500, {}));
    const api = createControlPlane("", fetchImpl);
    const body = (i: number) => JSON.parse(String(calls[i]?.init?.body));

    const added = await api.addSandboxPool({
      providerId: "e2b",
      name: "E2B",
      config: { apiKey: "k" },
    });
    expect(added.ok && added.data.pool.id).toBe(pool?.id);
    expect(calls[0]?.url).toBe("/api/sandboxes/pools");
    expect(body(0)).toEqual({ providerId: "e2b", name: "E2B", config: { apiKey: "k" } });

    const listed = await api.listMcpServers("personal");
    expect(listed.ok && listed.data.servers[0]?.tools.length).toBe(1);
    expect(calls[1]?.url).toBe("/api/mcp/servers?scope=personal");

    const connected = await api.connectMcpServer({
      kind: "executor",
      scope: "personal",
      url: "http://127.0.0.1:4488/org/acme/mcp",
      token: "pat_x",
    });
    expect(connected.ok && connected.data.server.name).toBe("Executor");
    expect(body(2)).toEqual({
      kind: "executor",
      scope: "personal",
      url: "http://127.0.0.1:4488/org/acme/mcp",
      token: "pat_x",
    });

    expect(
      (await api.setMcpToolEnabled("executor", "tools.tickets.list", true, "personal")).ok,
    ).toBe(true);
    expect(calls[3]?.url).toBe("/api/mcp/servers/executor/tools");
    expect(calls[3]?.init?.method).toBe("PATCH");
    expect(body(3)).toEqual({
      toolName: "tools.tickets.list",
      enabled: true,
      scope: "personal",
    });

    expect((await api.removeMcpServer("executor", "personal")).ok).toBe(true);
    expect(calls[4]?.url).toBe("/api/mcp/servers/executor?scope=personal");
    expect(calls[4]?.init?.method).toBe("DELETE");
  });

  it("tests Teams connectors and OpenRouter keys", async () => {
    const { calls, fetchImpl } = fakeFetch(() => json(200, { healthy: true, detail: "ok" }));
    const api = createControlPlane("", fetchImpl);
    await api.testConnector("teams", "t");
    await api.testModelProvider({ provider: "openrouter", mode: "api_key", apiKey: "sk-or" });
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ connector: "teams", token: "t" });
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({
      provider: "openrouter",
      mode: "api_key",
      apiKey: "sk-or",
    });
  });

  it("queries connector status and connects GitHub CLI", async () => {
    const replies = [
      json(200, {
        connected: {
          github: { connected: true, account: "@hsapra" },
          slack: { connected: false },
          teams: { connected: false },
        },
      }),
      json(200, { healthy: true, detail: "Connected via gh CLI", account: "@hsapra" }),
      json(200, { ok: true }),
      json(200, { ok: true, session: { id: "sess_1" } }),
      json(200, { ok: true }),
    ];
    const { calls, fetchImpl } = fakeFetch(() => replies.shift() ?? json(500, {}));
    const api = createControlPlane("http://cp", fetchImpl);
    const body = (i: number) => JSON.parse(String(calls[i]?.init?.body));

    const status = await api.getConnectorStatus();
    expect(status.ok && status.data.connected.github.account).toBe("@hsapra");
    expect(calls[0]?.url).toBe("http://cp/api/connectors/status");

    const gh = await api.connectGitHubCli();
    expect(gh.ok && gh.data.healthy).toBe(true);
    expect(calls[1]?.url).toBe("http://cp/api/connectors/test");
    expect(body(1)).toEqual({ connector: "github", mode: "cli" });
  });
  it("supports getMe, team & member CRUD, and personal connector disconnect", async () => {
    const replies = [
      json(200, {
        session: {
          userId: "usr_alice",
          name: "Alice",
          role: "member",
          teams: ["Sales"],
          createdAtMs: 1,
        },
      }),
      json(201, { ok: true, teams: ["Engineering", "Sales", "Support"] }),
      json(201, {
        ok: true,
        member: {
          id: "usr_carol",
          name: "Carol",
          role: "Team Member",
          team: "Support",
          teams: ["Support"],
          personalConnectors: [],
          subSessionPolicy: "Private sub-session",
        },
        teams: ["Engineering", "Sales", "Support"],
        invite: { token: "tok_carol", joinPath: "/join/tok_carol", expiresAtMs: 99 },
      }),
      json(200, {
        ok: true,
        member: {
          id: "usr_carol",
          name: "Carol",
          role: "Crew Builder",
          team: "Sales",
          teams: ["Sales"],
          personalConnectors: [],
          subSessionPolicy: "Private sub-session",
        },
        teams: ["Engineering", "Sales", "Support"],
      }),
      json(200, { ok: true, removedId: "usr_carol" }),
      json(200, {
        userId: "usr_alice",
        connected: { github: { connected: true, account: "@alice" } },
      }),
      json(200, {
        ok: true,
        disconnected: true,
        connector: "github",
        scope: "personal",
      }),
    ];
    const { calls, fetchImpl } = fakeFetch(() => replies.shift() ?? json(500, {}));
    const api = createControlPlane("http://cp", fetchImpl);

    const me = await api.getMe();
    expect(me.ok && me.data.session.userId).toBe("usr_alice");
    expect(calls[0]?.url).toBe("http://cp/api/auth/me");

    const team = await api.createTeam("Support");
    expect(team.ok && team.data.teams).toContain("Support");
    expect(calls[1]?.url).toBe("http://cp/api/org/teams");

    const added = await api.addMember({ name: "Carol", role: "member", team: "Support" });
    expect(added.ok && added.data.member.id).toBe("usr_carol");
    expect(calls[2]?.url).toBe("http://cp/api/org/members");

    const updated = await api.updateMember("usr_carol", { team: "Sales", role: "builder" });
    expect(updated.ok && updated.data.member.team).toBe("Sales");
    expect(calls[3]?.url).toBe("http://cp/api/org/members/usr_carol");
    expect(calls[3]?.init?.method).toBe("PATCH");

    const removed = await api.removeMember("usr_carol");
    expect(removed.ok && removed.data.removedId).toBe("usr_carol");
    expect(calls[4]?.init?.method).toBe("DELETE");

    const status = await api.getConnectorStatus();
    expect(status.ok && status.data.connected.github.account).toBe("@alice");
    expect(calls[5]?.url).toBe("http://cp/api/connectors/status");

    const disc = await api.disconnectConnector("github");
    expect(disc.ok && disc.data.disconnected).toBe(true);
    expect(calls[6]?.url).toBe("http://cp/api/connectors/disconnect");
  });
});
