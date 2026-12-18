import { createInitialWorkbenchState, updateCrewSettings } from "@horizon/core";
import { describe, expect, it } from "vitest";
import { createControlPlane, mergeServerState, resolveApiBase, toBusEvent } from "./controlPlane";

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
  it("uses the signed-in owner and sends only intent and the reviewed revision for goals", async () => {
    const { calls, fetchImpl } = fakeFetch(() => json(200, []));
    const api = createControlPlane("http://cp", fetchImpl);
    api.setToken("owner-token");
    await api.listGoals();
    await api.createGoal("Reduce response time");
    const goal = { id: "goal/one", revision: 3, readings: [{ value: 0 }] };
    await api.updateGoal(goal, "revise", "Check daily");
    await api.updateGoal(goal, "approve");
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
      { revision: 3 },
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

  it("posts crew status to an encoded crew path", async () => {
    const { calls, fetchImpl } = fakeFetch(() =>
      json(200, { ok: true, status: "paused", revokedRuns: 2 }),
    );
    const api = createControlPlane("http://cp", fetchImpl);
    const result = await api.setStatus("crew/revenue", "paused");
    expect(result.ok).toBe(true);
    expect(calls[0]?.url).toBe("http://cp/api/crews/crew%2Frevenue/status");
    expect(calls[0]?.init?.method).toBe("POST");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ status: "paused" });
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
      fakeFetch(() => json(200, { status: "ok", crews: 5, openInbox: 4, busSeq: 0 })).fetchImpl,
    );
    expect((await up.probe())?.crews).toBe(5);
  });

  it("merges server-owned daemon and status fields without dropping local-only edits", () => {
    const local = createInitialWorkbenchState();
    const baseServer = updateCrewSettings(createInitialWorkbenchState(), "crew/risk", {
      status: "paused",
    });
    const server = {
      ...baseServer,
      crews: baseServer.crews.map((c) =>
        c.id === "crew/risk" ? { ...c, harnessVersion: "v99.0" } : c,
      ),
    };
    const localEdited = updateCrewSettings(local, "crew/risk", { dailyBudgetUsd: 99 });
    const merged = mergeServerState(localEdited, server);
    const risk = merged.crews.find((c) => c.id === "crew/risk");
    expect(risk?.status).toBe("paused");
    expect(risk?.harnessVersion).toBe("v99.0");
    expect(risk?.dailyBudgetUsd).toBe(99);
    expect(merged.inbox).toBe(server.inbox);
  });

  it("maps a bus frame to an activity event", () => {
    const evt = toBusEvent({
      seq: 7,
      timestampMs: 0,
      topic: "crew.status.changed",
      sourcePrincipal: "user/builder",
      targetScope: "crew/risk",
      payload: { status: "paused" },
    });
    expect(evt.id).toBe("bus_7");
    expect(evt.summary).toContain("crew/risk");
    expect(evt.boundaryStatus).toBe("allowed");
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
      loadSamples: false,
    });
    expect(setup.ok && setup.data.orgName).toBe("Acme Corp");
    expect(JSON.parse(String(calls[1]?.init?.body))).toMatchObject({
      loadSamples: false,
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
      loadSamples: false,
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

  it("persists a launched crew and the org default sandbox", async () => {
    const crew = createInitialWorkbenchState().crews[0];
    const { calls, fetchImpl } = fakeFetch(() => json(200, { ok: true }));
    const api = createControlPlane("", fetchImpl);
    if (!crew) {
      throw new Error("fixture crew missing");
    }
    expect((await api.createCrew(crew)).ok).toBe(true);
    expect(calls[0]?.url).toBe("/api/crews");
    expect(calls[0]?.init?.method).toBe("POST");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ crew });
    expect((await api.setDefaultSandbox("sb-e2b")).ok).toBe(true);
    expect(calls[1]?.url).toBe("/api/settings/default-sandbox");
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({ poolId: "sb-e2b" });
  });

  it("adds sandbox pools and manages MCP servers with typed bodies", async () => {
    const pool = createInitialWorkbenchState().sandboxPools[0];
    const server = {
      id: "linear",
      name: "Linear",
      logoId: "linear",
      url: "https://mcp.linear.app/mcp",
      status: "connected",
      tools: [{ name: "create_issue", description: "", effect: "write", permission: "ask_inbox" }],
    };
    const replies = [
      json(201, { ok: true, pool }),
      json(200, { presets: [], servers: [server] }),
      json(201, { ok: true, server }),
      json(200, { ok: true }),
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

    const listed = await api.listMcpServers();
    expect(listed.ok && listed.data.servers[0]?.tools.length).toBe(1);
    expect(calls[1]?.url).toBe("/api/mcp/servers");

    const connected = await api.connectMcpServer({ presetId: "linear", token: "lin_api_x" });
    expect(connected.ok && connected.data.server.name).toBe("Linear");
    expect(body(2)).toEqual({ presetId: "linear", token: "lin_api_x" });

    expect((await api.setMcpToolPermission("linear", "create_issue", "allow")).ok).toBe(true);
    expect(calls[3]?.url).toBe("/api/mcp/servers/linear/permissions");
    expect(body(3)).toEqual({ toolName: "create_issue", permission: "allow" });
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

  it("queries connector status, connects GitHub CLI, patches crews, and runs crew/meta triggers", async () => {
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

    const patched = await api.patchCrew("crew/revenue", {
      dailyBudgetUsd: 50,
      guardrails: ["No discounts > 10%"],
    });
    expect(patched.ok).toBe(true);
    expect(calls[2]?.url).toBe("http://cp/api/crews/crew%2Frevenue");
    expect(calls[2]?.init?.method).toBe("PATCH");
    expect(body(2)).toEqual({ dailyBudgetUsd: 50, guardrails: ["No discounts > 10%"] });

    const ticked = await api.runCrewNow("crew/revenue");
    expect(ticked.ok).toBe(true);
    expect(calls[3]?.url).toBe("http://cp/api/crews/crew%2Frevenue/tick");
    expect(calls[3]?.init?.method).toBe("POST");

    const meta = await api.runMetaLoopNow("crew/revenue");
    expect(meta.ok).toBe(true);
    expect(calls[4]?.url).toBe("http://cp/api/crews/crew%2Frevenue/meta-loop");
    expect(calls[4]?.init?.method).toBe("POST");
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

  it("clears nudges and calls persistent crew thread and chat endpoints", async () => {
    const thread = {
      id: "th_live_1",
      crewId: "crew/revenue",
      title: "Live check-in",
      scope: "personal" as const,
      ownerId: "usr-1",
      updatedAt: "12:00",
      messages: [],
    };
    const reply = {
      id: "msg_2",
      author: "crew" as const,
      authorName: "Revenue & Outbound",
      text: "Running Step 2/15 now.",
      at: "12:01",
    };
    const replies = [
      json(200, { ok: true, text: "Old nudge" }),
      json(201, { ok: true, thread }),
      json(200, {
        ok: true,
        thread: { ...thread, messages: [reply] },
        reply,
        liveRunActive: true,
        source: "llm",
      }),
      json(200, {
        ok: true,
        thread: { ...thread, messages: [reply] },
        reply,
        liveRunActive: true,
        source: "fallback",
      }),
    ];
    const { calls, fetchImpl } = fakeFetch(() => replies.shift() ?? json(500, {}));
    const api = createControlPlane("http://cp", fetchImpl);

    const cleared = await api.clearNudge("crew/revenue", "Old nudge");
    expect(cleared.ok).toBe(true);
    expect(calls[0]?.url).toBe("http://cp/api/crews/crew%2Frevenue/nudge/clear");

    const created = await api.createCrewThread("crew/revenue", {
      title: "Live check-in",
      scope: "personal",
      ownerId: "usr-1",
    });
    expect(created.ok && created.data.thread.id).toBe("th_live_1");
    expect(calls[1]?.url).toBe("http://cp/api/crews/crew%2Frevenue/threads");

    const sent = await api.sendCrewThreadMessage("crew/revenue", "th_live_1", {
      text: "Where are you?",
      authorId: "usr-1",
      steer: true,
    });
    expect(sent.ok && sent.data.liveRunActive).toBe(true);
    expect(calls[2]?.url).toBe("http://cp/api/crews/crew%2Frevenue/threads/th_live_1/messages");

    const quick = await api.chatWithCrew("crew/revenue", { text: "Status?", ownerId: "usr-1" });
    expect(quick.ok && quick.data.reply.text).toContain("Step 2/15");
    expect(calls[3]?.url).toBe("http://cp/api/crews/crew%2Frevenue/chat");
  });

  it("posts workspace command chat requests and maps llm_unavailable cleanly", async () => {
    const replies = [
      json(200, {
        ok: true,
        reply: "Revenue & Outbound daily budget raised to $50.",
        mode: "configure",
        crewId: "crew/revenue",
        model: "gpt-4.1",
        executedActions: [
          {
            type: "update_crew_budget",
            label: "Updated Revenue & Outbound daily budget",
            summary: "$25.00 → $50.00/day",
            ok: true,
            crewId: "crew/revenue",
            route: "#crew/crew%2Frevenue/controls",
          },
        ],
        references: [{ label: "Revenue & Outbound", route: "#crew/crew%2Frevenue/controls" }],
        snapshotSummary: {
          scope: "crew",
          crewId: "crew/revenue",
          crewsTotal: 5,
          runningCrews: 1,
          spentTodayUsd: 4.5,
          spentThisMonthUsd: 12.2,
          monthlyCapUsd: 500,
          openInboxCount: 2,
          pendingProposalsCount: 1,
          capturedAtMs: 1_760_000_000_000,
        },
      }),
      json(503, {
        ok: false,
        error: "llm_unavailable",
        message: "No live model is configured.",
      }),
    ];
    const { calls, fetchImpl } = fakeFetch(() => replies.shift() ?? json(500, {}));
    const api = createControlPlane("http://cp", fetchImpl);

    const res = await api.postWorkspaceChat({
      message: "Raise budget to $50",
      crewId: "crew/revenue",
      mode: "configure",
      attachments: [{ name: "brief.md", content: "Q4 budget notes" }],
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data.executedActions).toHaveLength(1);
      expect(res.data.executedActions[0]?.ok).toBe(true);
    }
    expect(calls[0]?.url).toBe("http://cp/api/chat");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      message: "Raise budget to $50",
      crewId: "crew/revenue",
      mode: "configure",
      attachments: [{ name: "brief.md", content: "Q4 budget notes" }],
    });

    const unavail = await api.postWorkspaceChat({ message: "Status?" });
    expect(unavail.ok).toBe(false);
    if (!unavail.ok) {
      expect(unavail.error).toBe("llm_unavailable");
      expect(unavail.message).toBe("No live model is configured.");
    }
  });
});
