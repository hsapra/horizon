import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInitialWorkbenchState } from "@horizon/core";
import { createPostHogConnectorTools } from "@horizon/proxy";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPersistedData, savePersistedData } from "./persistence.js";
import { invokeLiveTool, resolveScopedConnectorSecret } from "./runner-connectors.js";
import {
  type ControlPlaneOptions,
  type HorizonControlPlane,
  createHorizonControlPlane,
} from "./server.js";
import { filterStateForCaller } from "./sessions.js";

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

async function inviteAndJoin(
  baseUrl: string,
  adminToken: string,
  input: {
    readonly name: string;
    readonly role: "admin" | "builder" | "member";
    readonly team: string;
  },
): Promise<{
  readonly token: string;
  readonly userId: string;
  readonly name: string;
  readonly role: string;
  readonly team: string;
}> {
  const invRes = await fetch(`${baseUrl}/api/auth/invite`, {
    method: "POST",
    headers: authHeaders(adminToken),
    body: JSON.stringify({ role: input.role, team: input.team }),
  });
  expect(invRes.status).toBe(201);
  const { token: inviteToken } = (await invRes.json()) as { token: string };

  const joinRes = await fetch(`${baseUrl}/api/auth/join`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: inviteToken, name: input.name }),
  });
  expect(joinRes.status).toBe(200);
  const joined = (await joinRes.json()) as {
    ok: boolean;
    sessionToken: string;
    session: { userId: string; name: string; role: string; team: string };
  };
  expect(joined.ok).toBe(true);
  expect(joined.sessionToken).toMatch(/^hrz_ses_/);
  return {
    token: joined.sessionToken,
    ...joined.session,
  };
}

async function bootAuthServer(
  opts?: Partial<Pick<ControlPlaneOptions, "dataDir" | "fetchImpl" | "readGitHubCliToken">>,
) {
  const dataDir = opts?.dataDir ?? mkdtempSync(join(tmpdir(), "horizon-iso-"));
  const ownsDir = !opts?.dataDir;
  const cp: HorizonControlPlane = createHorizonControlPlane({
    ...opts,
    dataDir,
    skipCliProbes: true,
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

describe("multi-user session isolation & RBAC enforcement", () => {
  it.each([{ role: "member" }, { team: "Sales" }, null])(
    "rejects a bound invitation after its member changes (%j)",
    async (patch) => {
      const { cp, baseUrl } = await bootAuthServer();
      const headers = authHeaders(cp.adminToken);
      const members = `${baseUrl}/api/org/members`;
      const created = await fetch(members, {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "Pat", role: "admin", team: "Engineering" }),
      });
      expect(created.status).toBe(201);
      const { member, invite } = (await created.json()) as {
        member: { id: string };
        invite: { token: string };
      };
      const changed = await fetch(`${members}/${member.id}`, {
        method: patch ? "PATCH" : "DELETE",
        headers,
        body: patch ? JSON.stringify(patch) : undefined,
      });
      expect(changed.status).toBe(200);
      const roster = cp.getState().orgMembers;
      const joined = await fetch(`${baseUrl}/api/auth/join`, {
        method: "POST",
        body: JSON.stringify({ token: invite.token }),
      });
      expect(joined.status).toBe(410);
      expect(cp.sessionStore.count()).toBe(0);
      expect(cp.getState().orgMembers).toEqual(roster);
    },
  );

  it("keeps the original sample workspace owner and vault scope on upgrade", async () => {
    const legacy = await bootAuthServer();
    const state = createInitialWorkbenchState();
    const host = legacy.cp.adminToken;
    legacy.cp.secretVault.setNamed("personal:usr-1:github", "previous");
    await legacy.cp.close();
    savePersistedData(legacy.dataDir, {
      org: { initialized: true, orgName: "Acme", adminName: "Dana", teams: ["Sales"] },
      state: { ...state, orgMembers: [...state.orgMembers].reverse() },
    });

    const readGitHubCliToken = vi.fn(async () => "gho_host");
    const { cp, baseUrl } = await bootAuthServer({
      dataDir: legacy.dataDir,
      readGitHubCliToken,
      fetchImpl: async () => Response.json({ login: "host-owner" }),
    });
    const headers = authHeaders(host);
    const status = await fetch(`${baseUrl}/api/connectors/status`, { headers });
    expect(await status.json()).toMatchObject({
      userId: "usr-1",
      connected: { github: { connected: true } },
    });
    const other = await inviteAndJoin(baseUrl, host, {
      name: "Dana",
      role: "admin",
      team: "Sales",
    });
    const connect = (token: string) =>
      fetch(`${baseUrl}/api/connectors/test`, {
        method: "POST",
        headers: authHeaders(token),
        body: JSON.stringify({ connector: "github", mode: "cli" }),
      });
    expect((await connect(other.token)).status).toBe(403);
    expect((await connect(host)).status).toBe(200);
    expect(readGitHubCliToken).toHaveBeenCalledTimes(1);
    expect(cp.secretVault.getNamed("personal:usr-1:github")).toBe("gho_host");
    expect(cp.secretVault.getNamed("personal:usr_admin:github")).toBeUndefined();

    const demoted = await fetch(`${baseUrl}/api/org/members/usr-1`, {
      method: "PATCH",
      headers: authHeaders(other.token),
      body: JSON.stringify({ role: "member" }),
    });
    expect(demoted.status).toBe(200);
    await cp.close();
    const restarted = await bootAuthServer({ dataDir: legacy.dataDir });
    expect(restarted.cp.sessionStore.resolveToken(host)).toMatchObject({
      userId: "usr-1",
      role: "member",
    });
  });

  it("keeps the host token bound to the setup account through demotion and removal", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "horizon-iso-bootstrap-"));
    cleanups.push(async () => rmSync(dataDir, { recursive: true, force: true }));
    savePersistedData(dataDir, {
      org: { initialized: false, orgName: "", teams: [] },
      state: { ...createInitialWorkbenchState(), orgMembers: [] },
    });
    const readGitHubCliToken = vi.fn(async () => "gho_host");
    const fetchImpl = vi.fn<typeof fetch>();
    const { cp, baseUrl } = await bootAuthServer({ dataDir, readGitHubCliToken, fetchImpl });
    const list = (url: string, token: string) =>
      fetch(`${url}/api/goals`, { headers: authHeaders(token) });
    const me = await fetch(`${baseUrl}/api/auth/me`, { headers: authHeaders(cp.adminToken) });
    expect(await me.json()).toMatchObject({ session: { userId: "usr_admin", role: "admin" } });
    const setup = await fetch(`${baseUrl}/api/org/setup`, {
      method: "POST",
      headers: authHeaders(cp.adminToken),
      body: JSON.stringify({ orgName: "Acme", adminName: "Dana" }),
    });
    expect(setup.status).toBe(200);
    const { sessionToken } = (await setup.json()) as { sessionToken: string };
    const connectHost = (token: string) =>
      fetch(`${baseUrl}/api/connectors/test`, {
        method: "POST",
        headers: authHeaders(token),
        body: JSON.stringify({ connector: "github", mode: "cli" }),
      });
    fetchImpl.mockImplementationOnce(async () => {
      cp.sessionStore.revoke(sessionToken);
      return Response.json({ login: "host-owner" });
    });
    expect((await connectHost(sessionToken)).status).toBe(403);
    expect(cp.secretVault.getNamed("personal:usr_admin:github")).toBeUndefined();
    const builder = await inviteAndJoin(baseUrl, cp.adminToken, {
      name: "Builder",
      role: "builder",
      team: "Engineering",
    });
    const second = await inviteAndJoin(baseUrl, cp.adminToken, {
      name: "Second admin",
      role: "admin",
      team: "Engineering",
    });
    expect((await connectHost(second.token)).status).toBe(403);
    const demoted = await fetch(`${baseUrl}/api/org/members/usr_admin`, {
      method: "PATCH",
      headers: authHeaders(second.token),
      body: JSON.stringify({ role: "member", teams: ["Engineering"] }),
    });
    expect(demoted.status).toBe(200);
    expect((await connectHost(cp.adminToken)).status).toBe(403);
    expect(readGitHubCliToken).toHaveBeenCalledTimes(1);
    expect((await list(baseUrl, cp.adminToken)).status).toBe(200);
    expect(
      (
        await fetch(`${baseUrl}/api/goals`, {
          method: "POST",
          headers: authHeaders(cp.adminToken),
          body: JSON.stringify({ objective: "Blocked after demotion" }),
        })
      ).status,
    ).toBe(403);
    const removed = await fetch(`${baseUrl}/api/org/members/usr_admin`, {
      method: "DELETE",
      headers: authHeaders(second.token),
    });
    expect(removed.status).toBe(200);
    expect(cp.getState().orgMembers[0]?.id).toBe(builder.userId);
    expect((await list(baseUrl, cp.adminToken)).status).toBe(401);
    await cp.close();
    const restarted = await bootAuthServer({ dataDir });
    expect((await list(restarted.baseUrl, restarted.cp.adminToken)).status).toBe(401);
    expect((await list(restarted.baseUrl, builder.token)).status).toBe(200);
    expect((await list(restarted.baseUrl, second.token)).status).toBe(200);
  });

  it("persists sessions across restarts, registers teammates in orgMembers, and revokes on logout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-iso-persist-"));
    cleanups.push(async () => {
      rmSync(dir, { recursive: true, force: true });
    });

    const cp1 = createHorizonControlPlane({
      dataDir: dir,
      skipCliProbes: true,
    });
    const url1 = await cp1.listen(0);

    // Bootstrap org via POST /api/org/setup and confirm setup issues a persisted admin session
    const setupRes = await fetch(`${url1}/api/org/setup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        orgName: "Acme Corp",
        adminName: "Dana Admin",
        teams: ["Engineering", "Sales"],
      }),
    });
    expect(setupRes.status).toBe(200);
    const { sessionToken: setupAdminToken } = (await setupRes.json()) as {
      sessionToken: string;
    };
    expect(setupAdminToken).toMatch(/^hrz_ses_/);

    // Admin invites Alice (member, Sales) and Bob (builder, Engineering)
    const alice = await inviteAndJoin(url1, cp1.adminToken, {
      name: "Alice",
      role: "member",
      team: "Sales",
    });
    const bob = await inviteAndJoin(url1, cp1.adminToken, {
      name: "Bob",
      role: "builder",
      team: "Engineering",
    });

    expect(alice.token).not.toBe(bob.token);
    expect(alice.userId).not.toBe(bob.userId);

    // Verify /api/auth/me returns exact identities before restart
    const aliceMe1 = (await (
      await fetch(`${url1}/api/auth/me`, { headers: authHeaders(alice.token) })
    ).json()) as { session: { userId: string; name: string; role: string; teams: string[] } };
    expect(aliceMe1.session).toMatchObject({
      userId: alice.userId,
      name: "Alice",
      role: "member",
      teams: ["Sales"],
    });

    const bobMe1 = (await (
      await fetch(`${url1}/api/auth/me`, { headers: authHeaders(bob.token) })
    ).json()) as { session: { userId: string; name: string; role: string; teams: string[] } };
    expect(bobMe1.session).toMatchObject({
      userId: bob.userId,
      name: "Bob",
      role: "builder",
      teams: ["Engineering"],
    });

    // Verify both appear in orgMembers via GET /api/state
    const stateRes = await fetch(`${url1}/api/state`, { headers: authHeaders(alice.token) });
    expect(stateRes.status).toBe(200);
    const stateBody = (await stateRes.json()) as {
      orgMembers: { id: string; name: string; team: string; role: string }[];
    };
    expect(stateBody.orgMembers.some((m) => m.id === alice.userId && m.name === "Alice")).toBe(
      true,
    );
    expect(stateBody.orgMembers.some((m) => m.id === bob.userId && m.name === "Bob")).toBe(true);

    // Restart control plane on the same dataDir
    await cp1.close();
    const cp2 = createHorizonControlPlane({
      dataDir: dir,
      skipCliProbes: true,
    });
    const url2 = await cp2.listen(0);
    cleanups.push(async () => {
      await cp2.close();
    });

    // All persisted session tokens survive restart
    const setupMe2 = await fetch(`${url2}/api/auth/me`, { headers: authHeaders(setupAdminToken) });
    expect(setupMe2.status).toBe(200);
    const aliceMe2 = await fetch(`${url2}/api/auth/me`, { headers: authHeaders(alice.token) });
    expect(aliceMe2.status).toBe(200);
    expect(
      ((await aliceMe2.json()) as { session: { userId: string; role: string } }).session,
    ).toMatchObject({ userId: alice.userId, role: "member" });

    const bobMe2 = await fetch(`${url2}/api/auth/me`, { headers: authHeaders(bob.token) });
    expect(bobMe2.status).toBe(200);
    expect(
      ((await bobMe2.json()) as { session: { userId: string; role: string } }).session,
    ).toMatchObject({ userId: bob.userId, role: "builder" });

    // Alice logs out -> token is revoked and returns 401 on subsequent calls
    const logoutRes = await fetch(`${url2}/api/auth/logout`, {
      method: "POST",
      headers: authHeaders(alice.token),
    });
    expect(logoutRes.status).toBe(200);
    expect(await logoutRes.json()).toEqual({ ok: true, revoked: true });

    const aliceAfterLogout = await fetch(`${url2}/api/auth/me`, {
      headers: authHeaders(alice.token),
    });
    expect(aliceAfterLogout.status).toBe(401);

    // Bob's token still works cleanly
    const bobStillOk = await fetch(`${url2}/api/auth/me`, { headers: authHeaders(bob.token) });
    expect(bobStillOk.status).toBe(200);
  });

  it("enforces the server-side RBAC matrix across admin, builder, and member roles", async () => {
    const { cp, baseUrl } = await bootAuthServer();
    const alice = await inviteAndJoin(baseUrl, cp.adminToken, {
      name: "Alice",
      role: "member",
      team: "Sales",
    });
    const bob = await inviteAndJoin(baseUrl, cp.adminToken, {
      name: "Bob",
      role: "builder",
      team: "Engineering",
    });

    // Unauthenticated callers get 401 on protected routes (including personal OAuth providers)
    expect((await fetch(`${baseUrl}/api/state`)).status).toBe(401);
    expect((await fetch(`${baseUrl}/api/oauth/providers?scope=personal`)).status).toBe(401);

    // Alice (member) gets 403 on admin & builder routes
    expect(
      (
        await fetch(`${baseUrl}/api/auth/invite`, {
          method: "POST",
          headers: authHeaders(alice.token),
          body: JSON.stringify({ role: "member", team: "Sales" }),
        })
      ).status,
    ).toBe(403);

    expect(
      (
        await fetch(`${baseUrl}/api/oauth/config`, {
          method: "POST",
          headers: authHeaders(alice.token),
          body: JSON.stringify({ providerId: "google", clientId: "cid", clientSecret: "sec" }),
        })
      ).status,
    ).toBe(403);

    expect(
      (
        await fetch(`${baseUrl}/api/sandboxes/pools`, {
          method: "POST",
          headers: authHeaders(alice.token),
          body: JSON.stringify({ providerId: "e2b", config: { apiKey: "k" } }),
        })
      ).status,
    ).toBe(403);

    expect(
      (
        await fetch(`${baseUrl}/api/goals`, {
          method: "POST",
          headers: authHeaders(alice.token),
          body: JSON.stringify({ objective: "Reduce waiting time" }),
        })
      ).status,
    ).toBe(403);

    expect(
      (
        await fetch(`${baseUrl}/api/wiki/page`, {
          method: "PUT",
          headers: authHeaders(alice.token),
          body: JSON.stringify({
            path: "company/overview",
            title: "Overview",
            visibility: "org-shared",
            body: "Unauthorized org edit",
          }),
        })
      ).status,
    ).toBe(403);

    // Bob (builder) gets 403 on admin-only routes
    expect(
      (
        await fetch(`${baseUrl}/api/auth/invite`, {
          method: "POST",
          headers: authHeaders(bob.token),
          body: JSON.stringify({ role: "member", team: "Engineering" }),
        })
      ).status,
    ).toBe(403);

    expect(
      (
        await fetch(`${baseUrl}/api/oauth/config`, {
          method: "POST",
          headers: authHeaders(bob.token),
          body: JSON.stringify({ providerId: "google", clientId: "cid", clientSecret: "sec" }),
        })
      ).status,
    ).toBe(403);

    expect(
      (
        await fetch(`${baseUrl}/api/sandboxes/pools`, {
          method: "POST",
          headers: authHeaders(bob.token),
          body: JSON.stringify({ providerId: "e2b", config: { apiKey: "k" } }),
        })
      ).status,
    ).toBe(403);

    expect(
      (
        await fetch(`${baseUrl}/api/connectors/test`, {
          method: "POST",
          headers: authHeaders(bob.token),
          body: JSON.stringify({ connector: "slack", token: "xoxb-bob" }),
        })
      ).status,
    ).toBe(403);

    // Bob (builder) succeeds on builder routes: goal creation and shared wiki writes
    const createGoalRes = await fetch(`${baseUrl}/api/goals`, {
      method: "POST",
      headers: authHeaders(bob.token),
      body: JSON.stringify({ objective: "Reduce waiting time" }),
    });
    expect(createGoalRes.status).toBe(201);

    const orgWikiRes = await fetch(`${baseUrl}/api/wiki/page`, {
      method: "PUT",
      headers: authHeaders(bob.token),
      body: JSON.stringify({
        path: "company/engineering-guide",
        title: "Engineering Guide",
        visibility: "org-shared",
        body: "Run make check before opening any PR.",
      }),
    });
    expect(orgWikiRes.status).toBe(200);
  });

  it("blocks personal OAuth cross-user spoofing across providers, default, label, and disconnect", async () => {
    const codeToEmail: Record<string, string> = {
      code_alice: "alice@gmail.com",
      code_bob: "bob@gmail.com",
    };
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("oauth2.googleapis.com/token")) {
        const params = new URLSearchParams(String(init?.body ?? ""));
        const code = params.get("code") ?? "unknown";
        return new Response(
          JSON.stringify({
            access_token: `tok_${code}`,
            refresh_token: `ref_${code}`,
            expires_in: 3600,
            token_type: "Bearer",
          }),
          { status: 200 },
        );
      }
      if (url.includes("openidconnect.googleapis.com/v1/userinfo") || url.includes("/userinfo")) {
        const auth = new Headers(init?.headers).get("authorization") ?? "";
        const code = auth.replace(/^Bearer tok_/, "");
        return new Response(JSON.stringify({ email: codeToEmail[code] ?? "unknown@gmail.com" }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    const { cp, baseUrl } = await bootAuthServer({ fetchImpl: fakeFetch });
    const alice = await inviteAndJoin(baseUrl, cp.adminToken, {
      name: "Alice",
      role: "member",
      team: "Sales",
    });
    const bob = await inviteAndJoin(baseUrl, cp.adminToken, {
      name: "Bob",
      role: "builder",
      team: "Engineering",
    });

    // Admin configures Google OAuth credentials
    const cfgRes = await fetch(`${baseUrl}/api/oauth/config`, {
      method: "POST",
      headers: authHeaders(cp.adminToken),
      body: JSON.stringify({
        providerId: "google",
        clientId: "cid.apps.googleusercontent.com",
        clientSecret: "GOCSPX-iso-secret",
      }),
    });
    expect(cfgRes.status).toBe(200);

    // Helper to run full PKCE flow for an authenticated user (even if caller tries passing wrong userId)
    const connectPersonal = async (
      token: string,
      code: string,
      label: string,
      spoofedUserId?: string,
    ) => {
      const startRes = await fetch(`${baseUrl}/api/oauth/start`, {
        method: "POST",
        headers: authHeaders(token),
        body: JSON.stringify({
          providerId: "google",
          scope: "personal",
          label,
          ...(spoofedUserId ? { userId: spoofedUserId } : {}),
        }),
      });
      expect(startRes.status).toBe(200);
      const { state } = (await startRes.json()) as { state: string };
      const cbRes = await fetch(
        `${baseUrl}/api/oauth/google/callback?code=${code}&state=${encodeURIComponent(state)}`,
      );
      expect(cbRes.status).toBe(200);
    };

    // Alice connects alice@gmail.com (even attempting to spoof Bob's userId on start)
    await connectPersonal(alice.token, "code_alice", "alice-personal", bob.userId);
    // Bob connects bob@gmail.com
    await connectPersonal(bob.token, "code_bob", "bob-work");

    // Adversarial 1: Alice queries GET /api/oauth/providers?scope=personal&userId=<bob.userId>
    const aliceSpoofRead = await fetch(
      `${baseUrl}/api/oauth/providers?scope=personal&userId=${encodeURIComponent(bob.userId)}`,
      { headers: authHeaders(alice.token) },
    );
    expect(aliceSpoofRead.status).toBe(200);
    const aliceProviders = (await aliceSpoofRead.json()) as {
      providers: { id: string; accounts: { email: string; label?: string }[] }[];
    };
    const aliceGoogle = aliceProviders.providers.find((p) => p.id === "google");
    expect(aliceGoogle?.accounts.map((a) => a.email)).toEqual(["alice@gmail.com"]);

    // Adversarial 2: Alice attempts to change Bob's default personal account
    const spoofDefault = await fetch(`${baseUrl}/api/oauth/google/default`, {
      method: "POST",
      headers: authHeaders(alice.token),
      body: JSON.stringify({
        scope: "personal",
        userId: bob.userId,
        accountId: "bob@gmail.com",
      }),
    });
    expect(spoofDefault.status).toBe(404);

    // Adversarial 3: Alice attempts to rename Bob's personal account label
    const spoofLabel = await fetch(`${baseUrl}/api/oauth/google/account`, {
      method: "PATCH",
      headers: authHeaders(alice.token),
      body: JSON.stringify({
        scope: "personal",
        userId: bob.userId,
        accountId: "bob@gmail.com",
        label: "pwned",
      }),
    });
    expect(spoofLabel.status).toBe(404);

    // Adversarial 4: Alice attempts to disconnect Bob's personal account
    const spoofDisconnect = await fetch(`${baseUrl}/api/oauth/google/disconnect`, {
      method: "POST",
      headers: authHeaders(alice.token),
      body: JSON.stringify({
        scope: "personal",
        userId: bob.userId,
        accountId: "bob@gmail.com",
      }),
    });
    expect(spoofDisconnect.status).toBe(200);
    const discBody = (await spoofDisconnect.json()) as { disconnected: boolean };
    expect(discBody.disconnected).toBe(false);

    // Verify Bob's personal account is 100% intact and untouched
    const bobRead = await fetch(`${baseUrl}/api/oauth/providers?scope=personal`, {
      headers: authHeaders(bob.token),
    });
    expect(bobRead.status).toBe(200);
    const bobProviders = (await bobRead.json()) as {
      providers: { id: string; accounts: { email: string; label?: string }[] }[];
    };
    const bobGoogle = bobProviders.providers.find((p) => p.id === "google");
    expect(bobGoogle?.accounts).toHaveLength(1);
    expect(bobGoogle?.accounts[0]).toMatchObject({
      email: "bob@gmail.com",
      label: "bob-work",
    });
  });

  it("blocks Wiki RBAC header spoofing and enforces personal visibility ownership", async () => {
    const { cp, baseUrl } = await bootAuthServer();
    const alice = await inviteAndJoin(baseUrl, cp.adminToken, {
      name: "Alice",
      role: "member",
      team: "Sales",
    });
    const bob = await inviteAndJoin(baseUrl, cp.adminToken, {
      name: "Bob",
      role: "builder",
      team: "Engineering",
    });

    // Alice writes a personal Wiki page
    const writePersonal = await fetch(`${baseUrl}/api/wiki/page`, {
      method: "PUT",
      headers: authHeaders(alice.token),
      body: JSON.stringify({
        path: "notes/alice-private-deal",
        title: "Alice Private Deal Notes",
        visibility: "personal",
        body: "Top-secret cobalt-viper discount terms for enterprise renewal.",
      }),
    });
    expect(writePersonal.status).toBe(200);
    const written = (await writePersonal.json()) as {
      page: { path: string; visibility: string };
    };
    expect(written.page.visibility).toBe(`personal:${alice.userId}`);

    // Admin writes a Sales-only team page
    const writeTeam = await fetch(`${baseUrl}/api/wiki/page`, {
      method: "PUT",
      headers: authHeaders(cp.adminToken),
      body: JSON.stringify({
        path: "sales/q4-quota",
        title: "Sales Q4 Quota",
        visibility: "team-shared",
        teamIds: ["Sales"],
        body: "Confidential cobalt-viper sales quota table.",
      }),
    });
    expect(writeTeam.status).toBe(200);

    // Bob spoofs x-horizon-user=alice.userId and x-horizon-teams=Sales on page, pages, and search
    const spoofHeaders = authHeaders(bob.token, {
      "x-horizon-user": alice.userId,
      "x-horizon-teams": "Sales",
    });

    const bobPageRes = await fetch(
      `${baseUrl}/api/wiki/page?path=${encodeURIComponent(written.page.path)}`,
      { headers: spoofHeaders },
    );
    expect(bobPageRes.status).toBe(404);

    const bobTeamPageRes = await fetch(`${baseUrl}/api/wiki/page?path=sales/q4-quota.md`, {
      headers: spoofHeaders,
    });
    expect(bobTeamPageRes.status).toBe(404);

    const bobPagesRes = await fetch(`${baseUrl}/api/wiki/pages`, { headers: spoofHeaders });
    expect(bobPagesRes.status).toBe(200);
    const bobPages = (await bobPagesRes.json()) as { pages: { path: string }[] };
    expect(bobPages.pages.some((p) => p.path === written.page.path)).toBe(false);
    expect(JSON.stringify(bobPages)).not.toContain("sales/q4-quota");
    expect(JSON.stringify(bobPages)).not.toContain("alice-private-deal");
    const edit = (token: string, path: string, visibility: string) =>
      fetch(`${baseUrl}/api/wiki/page`, {
        method: "PUT",
        headers: authHeaders(token),
        body: JSON.stringify({ path, visibility, title: "Edit", body: "New content" }),
      });
    expect((await edit(bob.token, "notes/./alice-private-deal", "personal")).status).toBe(400);
    expect((await edit(bob.token, written.page.path, "org-shared")).status).toBe(400);
    expect((await edit(bob.token, "sales/q4-quota", "team:Sales")).status).toBe(403);

    const bobSearchRes = await fetch(`${baseUrl}/api/wiki/search?q=cobalt-viper`, {
      headers: spoofHeaders,
    });
    expect(bobSearchRes.status).toBe(200);
    const bobSearch = (await bobSearchRes.json()) as { hits: unknown[] };
    expect(bobSearch.hits).toHaveLength(0);

    // Alice can read and find her own personal page (and her Sales team page)
    const alicePageRes = await fetch(
      `${baseUrl}/api/wiki/page?path=${encodeURIComponent(written.page.path)}`,
      { headers: authHeaders(alice.token) },
    );
    expect(alicePageRes.status).toBe(200);

    const aliceSearchRes = await fetch(`${baseUrl}/api/wiki/search?q=cobalt-viper`, {
      headers: authHeaders(alice.token),
    });
    expect(aliceSearchRes.status).toBe(200);
    const aliceSearch = (await aliceSearchRes.json()) as { hits: { path: string }[] };
    expect(aliceSearch.hits.some((h) => h.path === written.page.path)).toBe(true);
    expect((await edit(alice.token, written.page.path, written.page.visibility)).status).toBe(200);
    expect(aliceSearch.hits.some((h) => h.path === "sales/q4-quota.md")).toBe(true);
  });

  it("isolates GET /api/state personal threads and live SSE GET /api/events per user", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-iso-state-sse-"));
    cleanups.push(async () => {
      rmSync(dir, { recursive: true, force: true });
    });

    const cp1 = createHorizonControlPlane({
      dataDir: dir,
      skipCliProbes: true,
    });
    const url1 = await cp1.listen(0);

    const alice = await inviteAndJoin(url1, cp1.adminToken, {
      name: "Alice",
      role: "member",
      team: "Sales",
    });
    const bob = await inviteAndJoin(url1, cp1.adminToken, {
      name: "Bob",
      role: "builder",
      team: "Engineering",
    });

    // Seed personal threads owned by Alice & Bob + a shared thread into persisted state
    const seededThreads = [
      {
        id: "thr_alice_private",
        crewId: "crew/revenue",
        title: "Alice Private Prep",
        scope: "personal" as const,
        ownerId: alice.userId,
        updatedAt: "now",
        messages: [],
      },
      {
        id: "thr_bob_private",
        crewId: "crew/revenue",
        title: "Bob Private Debug",
        scope: "personal" as const,
        ownerId: bob.userId,
        updatedAt: "now",
        messages: [],
      },
      {
        id: "thr_shared_org",
        crewId: "crew/revenue",
        title: "Shared Weekly Sync",
        scope: "shared" as const,
        ownerId: "usr_admin",
        updatedAt: "now",
        messages: [],
      },
    ];

    // Unit verification on filterStateForCaller
    const baseState = { ...createInitialWorkbenchState(), threads: seededThreads };
    const filteredForAlice = filterStateForCaller(baseState, {
      userId: alice.userId,
      name: "Alice",
      role: "member",
      teams: ["Sales"],
      createdAtMs: 0,
    });
    expect(filteredForAlice.threads.map((t) => t.id)).toEqual([
      "thr_alice_private",
      "thr_shared_org",
    ]);

    // Persist seeded threads and restart to verify live HTTP GET /api/state filtering
    const persisted = loadPersistedData(dir);
    expect(persisted).not.toBeNull();
    if (persisted) {
      savePersistedData(dir, {
        ...persisted,
        state: { ...persisted.state, threads: seededThreads },
      });
    }
    await cp1.close();

    const cp2 = createHorizonControlPlane({
      dataDir: dir,
      skipCliProbes: true,
    });
    const url2 = await cp2.listen(0);
    cleanups.push(async () => {
      await cp2.close();
    });

    const aliceState = (await (
      await fetch(`${url2}/api/state`, { headers: authHeaders(alice.token) })
    ).json()) as { threads: { id: string }[] };
    expect(aliceState.threads.map((t) => t.id)).toEqual(["thr_alice_private", "thr_shared_org"]);

    const bobState = (await (
      await fetch(`${url2}/api/state`, { headers: authHeaders(bob.token) })
    ).json()) as { threads: { id: string }[] };
    expect(bobState.threads.map((t) => t.id)).toEqual(["thr_bob_private", "thr_shared_org"]);

    // Live SSE isolation: open two concurrent SSE streams authenticated by ?token=
    const acAlice = new AbortController();
    const acBob = new AbortController();
    const aliceSse = await fetch(`${url2}/api/events?token=${encodeURIComponent(alice.token)}`, {
      signal: acAlice.signal,
    });
    const bobSse = await fetch(`${url2}/api/events?token=${encodeURIComponent(bob.token)}`, {
      signal: acBob.signal,
    });
    expect(aliceSse.status).toBe(200);
    expect(bobSse.status).toBe(200);

    const aliceReader = aliceSse.body?.getReader();
    const bobReader = bobSse.body?.getReader();
    expect(aliceReader).toBeDefined();
    expect(bobReader).toBeDefined();

    // Drain initial ": connected" comment frame on both streams
    await aliceReader?.read();
    await bobReader?.read();

    const decoder = new TextDecoder();
    const collectUntilTopic = async (
      reader: ReadableStreamDefaultReader<Uint8Array>,
      sentinelTopic: string,
    ): Promise<string> => {
      let buf = "";
      while (!buf.includes(sentinelTopic)) {
        const next = await reader.read();
        if (next.done) {
          break;
        }
        buf += decoder.decode(next.value, { stream: true });
      }
      return buf;
    };

    const alicePromise = collectUntilTopic(
      aliceReader as ReadableStreamDefaultReader<Uint8Array>,
      "org.broadcast.sentinel",
    );
    const bobPromise = collectUntilTopic(
      bobReader as ReadableStreamDefaultReader<Uint8Array>,
      "org.broadcast.sentinel",
    );

    // 1. Publish Alice's personal event (must ONLY reach Alice)
    await cp2.bus.publish({
      topic: "personal.secret.note",
      sourcePrincipal: `user/${alice.userId}`,
      targetScope: `personal/${alice.userId}`,
      payload: { secret: "alice-only-payload-999" },
    });

    // 2. Also exercise live personal Wiki write bus publish (must ONLY reach Alice)
    const personalWikiRes = await fetch(`${url2}/api/wiki/page`, {
      method: "PUT",
      headers: authHeaders(alice.token),
      body: JSON.stringify({
        path: "notes/alice-sse-check",
        title: "Alice SSE Check",
        visibility: "personal",
        body: "Private SSE wiki body",
      }),
    });
    expect(personalWikiRes.status).toBe(200);

    // 3. Publish org-wide event (must reach both Alice and Bob)
    await cp2.bus.publish({
      topic: "org.broadcast.sentinel",
      sourcePrincipal: "user/admin",
      targetScope: "org",
      payload: { notice: "public-org-event" },
    });

    const [aliceStream, bobStream] = await Promise.all([alicePromise, bobPromise]);
    acAlice.abort();
    acBob.abort();

    // Alice receives personal event, personal wiki update, AND org event
    expect(aliceStream).toContain("personal.secret.note");
    expect(aliceStream).toContain("alice-only-payload-999");
    expect(aliceStream).toContain("wiki.page.updated");
    expect(aliceStream).toContain("org.broadcast.sentinel");

    // Bob receives ONLY the org event and NEVER Alice's personal event or personal wiki update
    expect(bobStream).toContain("org.broadcast.sentinel");
    expect(bobStream).not.toContain("personal.secret.note");
    expect(bobStream).not.toContain("alice-only-payload-999");
    expect(bobStream).not.toContain("wiki.page.updated");
  });

  it("supports direct member creation, team management, live session ACL sync, and persistence across restarts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-iso-teams-"));
    cleanups.push(async () => {
      rmSync(dir, { recursive: true, force: true });
    });

    const cp1 = createHorizonControlPlane({
      dataDir: dir,
      skipCliProbes: true,
    });
    const url1 = await cp1.listen(0);

    // Admin creates a new team "Support"
    const teamRes = await fetch(`${url1}/api/org/teams`, {
      method: "POST",
      headers: authHeaders(cp1.adminToken),
      body: JSON.stringify({ name: "Support" }),
    });
    expect(teamRes.status).toBe(201);
    const teamBody = (await teamRes.json()) as { ok: boolean; teams: string[] };
    expect(teamBody.ok).toBe(true);
    expect(teamBody.teams).toContain("Support");

    // Admin adds Carol directly to Support with member role
    const addRes = await fetch(`${url1}/api/org/members`, {
      method: "POST",
      headers: authHeaders(cp1.adminToken),
      body: JSON.stringify({ name: "Carol", role: "member", team: "Support" }),
    });
    expect(addRes.status).toBe(201);
    const added = (await addRes.json()) as {
      ok: boolean;
      member: { id: string; name: string; team: string; role: string };
      invite: { token: string; joinPath: string; expiresAtMs: number };
    };
    expect(added.ok).toBe(true);
    expect(added.member).toMatchObject({ name: "Carol", team: "Support", role: "Team Member" });

    // Carol joins with the pre-created invite -> reuses her existing member ID without duplicating
    const joinRes = await fetch(`${url1}/api/auth/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: added.invite.token, name: "Carol" }),
    });
    expect(joinRes.status).toBe(200);
    const carolJoin = (await joinRes.json()) as {
      sessionToken: string;
      session: { userId: string; role: string; team: string; teams: string[] };
    };
    expect(carolJoin.session.userId).toBe(added.member.id);

    const stateAfterJoin = (await (
      await fetch(`${url1}/api/state`, { headers: authHeaders(cp1.adminToken) })
    ).json()) as { orgMembers: { id: string; name: string }[] };
    expect(stateAfterJoin.orgMembers.filter((m) => m.id === added.member.id)).toHaveLength(1);

    // Carol (member) cannot create teams (403)
    const carolDeniedTeam = await fetch(`${url1}/api/org/teams`, {
      method: "POST",
      headers: authHeaders(carolJoin.sessionToken),
      body: JSON.stringify({ name: "Rogue" }),
    });
    expect(carolDeniedTeam.status).toBe(403);

    // Carol (member) cannot create goals yet (403)
    const carolGoalBefore = await fetch(`${url1}/api/goals`, {
      method: "POST",
      headers: authHeaders(carolJoin.sessionToken),
      body: JSON.stringify({ objective: "Reduce waiting time" }),
    });
    expect(carolGoalBefore.status).toBe(403);

    // Admin reassigns Carol to Sales + builder role -> takes effect IMMEDIATELY on live session!
    const patchRes = await fetch(`${url1}/api/org/members/${encodeURIComponent(added.member.id)}`, {
      method: "PATCH",
      headers: authHeaders(cp1.adminToken),
      body: JSON.stringify({ team: "Sales", role: "builder" }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as {
      member: { team: string; role: string };
    };
    expect(patched.member).toMatchObject({ team: "Sales", role: "Crew Builder" });

    // Carol's live session immediately reflects Sales + builder without logging out
    const carolMe = (await (
      await fetch(`${url1}/api/auth/me`, { headers: authHeaders(carolJoin.sessionToken) })
    ).json()) as { session: { role: string; teams: string[] } };
    expect(carolMe.session.role).toBe("builder");
    expect(carolMe.session.teams).toContain("Sales");

    const carolGoalAfter = await fetch(`${url1}/api/goals`, {
      method: "POST",
      headers: authHeaders(carolJoin.sessionToken),
      body: JSON.stringify({ objective: "Reduce waiting time" }),
    });
    expect(carolGoalAfter.status).toBe(201);

    // Restart control plane -> teams, Carol's assignment, and updated session survive
    await cp1.close();
    const cp2 = createHorizonControlPlane({
      dataDir: dir,
      skipCliProbes: true,
    });
    const url2 = await cp2.listen(0);
    cleanups.push(async () => {
      await cp2.close();
    });

    const teamsAfterRestart = (await (
      await fetch(`${url2}/api/org/teams`, { headers: authHeaders(cp2.adminToken) })
    ).json()) as { teams: string[] };
    expect(teamsAfterRestart.teams).toContain("Support");

    const carolMeRestart = (await (
      await fetch(`${url2}/api/auth/me`, { headers: authHeaders(carolJoin.sessionToken) })
    ).json()) as { session: { role: string; teams: string[] } };
    expect(carolMeRestart.session.role).toBe("builder");
    expect(carolMeRestart.session.teams).toContain("Sales");

    // Admin deletes Carol -> removed from orgMembers AND live session immediately revoked
    const delRes = await fetch(`${url2}/api/org/members/${encodeURIComponent(added.member.id)}`, {
      method: "DELETE",
      headers: authHeaders(cp2.adminToken),
    });
    expect(delRes.status).toBe(200);

    const carolAfterDelete = await fetch(`${url2}/api/auth/me`, {
      headers: authHeaders(carolJoin.sessionToken),
    });
    expect(carolAfterDelete.status).toBe(401);
  });

  it("enforces per-user isolation on token & OAuth connectors and strict team ACL on SSE streams", async () => {
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("api.github.com/user")) {
        const auth = new Headers(init?.headers).get("authorization") ?? "";
        if (auth.includes("ghp_alice_personal_token")) {
          return new Response(JSON.stringify({ login: "alice-gh" }), { status: 200 });
        }
        return new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 });
      }
      if (url.includes("oauth2.googleapis.com/token")) {
        return new Response(
          JSON.stringify({
            access_token: "tok_alice_google",
            refresh_token: "ref_alice_google",
            expires_in: 3600,
            token_type: "Bearer",
          }),
          { status: 200 },
        );
      }
      if (url.includes("/userinfo")) {
        return new Response(JSON.stringify({ email: "alice@acme.com" }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    const { cp, baseUrl } = await bootAuthServer({ fetchImpl: fakeFetch });
    const alice1 = await inviteAndJoin(baseUrl, cp.adminToken, {
      name: "Alice Sales",
      role: "member",
      team: "Sales",
    });
    const alice2 = await inviteAndJoin(baseUrl, cp.adminToken, {
      name: "Sam Sales",
      role: "member",
      team: "Sales",
    });
    const bob = await inviteAndJoin(baseUrl, cp.adminToken, {
      name: "Bob Eng",
      role: "builder",
      team: "Engineering",
    });

    // Unauthenticated call to OAuth providers must return 401
    expect((await fetch(`${baseUrl}/api/oauth/providers`)).status).toBe(401);

    // Admin configures Google OAuth client once
    await fetch(`${baseUrl}/api/oauth/config`, {
      method: "POST",
      headers: authHeaders(cp.adminToken),
      body: JSON.stringify({
        providerId: "google",
        clientId: "cid.apps.googleusercontent.com",
        clientSecret: "GOCSPX-secret",
      }),
    });

    // Alice connects GitHub (even if a legacy team scope is sent, it saves strictly to Alice's personal key)
    const connectAliceGh = await fetch(`${baseUrl}/api/connectors/test`, {
      method: "POST",
      headers: authHeaders(alice1.token),
      body: JSON.stringify({
        connector: "github",
        token: "ghp_alice_personal_token",
      }),
    });
    expect(connectAliceGh.status).toBe(200);
    expect(((await connectAliceGh.json()) as { healthy: boolean }).healthy).toBe(true);
    expect(cp.secretVault.getNamed(`personal:${alice1.userId}:github`)).toBe(
      "ghp_alice_personal_token",
    );
    expect(cp.secretVault.getNamed("github")).toBeUndefined();

    // Alice connects Google OAuth
    const startOAuth = await fetch(`${baseUrl}/api/oauth/start`, {
      method: "POST",
      headers: authHeaders(alice1.token),
      body: JSON.stringify({ providerId: "google" }),
    });
    expect(startOAuth.status).toBe(200);
    const { state: oauthState } = (await startOAuth.json()) as { state: string };
    const cbRes = await fetch(
      `${baseUrl}/api/oauth/google/callback?code=alice_code&state=${encodeURIComponent(oauthState)}`,
    );
    expect(cbRes.status).toBe(200);

    // Alice sees her own GitHub and Google accounts
    const aliceStatus = (await (
      await fetch(`${baseUrl}/api/connectors/status`, { headers: authHeaders(alice1.token) })
    ).json()) as { connected: { github: { connected: boolean; account?: string } } };
    expect(aliceStatus.connected.github).toMatchObject({ connected: true, account: "alice-gh" });

    // Sam (same team) and Bob (other team) do NOT see Alice's GitHub or Google connections
    for (const other of [alice2, bob]) {
      const otherStatus = (await (
        await fetch(`${baseUrl}/api/connectors/status`, { headers: authHeaders(other.token) })
      ).json()) as { connected: { github: { connected: boolean } } };
      expect(otherStatus.connected.github.connected).toBe(false);

      const otherOAuth = (await (
        await fetch(`${baseUrl}/api/oauth/providers`, { headers: authHeaders(other.token) })
      ).json()) as { providers: { id: string; accounts: { email: string }[] }[] };
      expect(otherOAuth.providers.find((p) => p.id === "google")?.accounts).toEqual([]);
    }

    // Bob disconnecting GitHub does NOT disconnect Alice's personal GitHub
    const bobDisc = await fetch(`${baseUrl}/api/connectors/disconnect`, {
      method: "POST",
      headers: authHeaders(bob.token),
      body: JSON.stringify({ connector: "github" }),
    });
    expect(bobDisc.status).toBe(200);
    expect(((await bobDisc.json()) as { disconnected: boolean }).disconnected).toBe(false);
    expect(cp.secretVault.getNamed(`personal:${alice1.userId}:github`)).toBe(
      "ghp_alice_personal_token",
    );

    // Team SSE isolation: team/sales events reach Alice (Sales) & Admin, NEVER Bob (Engineering)
    const acAlice = new AbortController();
    const acBob = new AbortController();
    const acAdmin = new AbortController();
    const aliceSse = await fetch(
      `${baseUrl}/api/events?token=${encodeURIComponent(alice1.token)}`,
      { signal: acAlice.signal },
    );
    const bobSse = await fetch(`${baseUrl}/api/events?token=${encodeURIComponent(bob.token)}`, {
      signal: acBob.signal,
    });
    const adminSse = await fetch(
      `${baseUrl}/api/events?token=${encodeURIComponent(cp.adminToken)}`,
      { signal: acAdmin.signal },
    );
    const rAlice = aliceSse.body?.getReader();
    const rBob = bobSse.body?.getReader();
    const rAdmin = adminSse.body?.getReader();
    await rAlice?.read();
    await rBob?.read();
    await rAdmin?.read();

    const decoder = new TextDecoder();
    const readUntil = async (
      reader: ReadableStreamDefaultReader<Uint8Array>,
      sentinel: string,
    ): Promise<string> => {
      let buf = "";
      while (!buf.includes(sentinel)) {
        const next = await reader.read();
        if (next.done) {
          break;
        }
        buf += decoder.decode(next.value, { stream: true });
      }
      return buf;
    };

    const pAlice = readUntil(rAlice as ReadableStreamDefaultReader<Uint8Array>, "team.sse.done");
    const pBob = readUntil(rBob as ReadableStreamDefaultReader<Uint8Array>, "team.sse.done");
    const pAdmin = readUntil(rAdmin as ReadableStreamDefaultReader<Uint8Array>, "team.sse.done");

    await cp.bus.publish({
      topic: "connector.connected",
      sourcePrincipal: "team/sales",
      targetScope: "team/sales",
      payload: { scope: "team", teamId: "Sales", secretTag: "sales-only-evt-777" },
    });
    await cp.bus.publish({
      topic: "team.sse.done",
      sourcePrincipal: "user/admin",
      targetScope: "org",
      payload: {},
    });

    const [sAlice, sBob, sAdmin] = await Promise.all([pAlice, pBob, pAdmin]);
    acAlice.abort();
    acBob.abort();
    acAdmin.abort();

    expect(sAlice).toContain("sales-only-evt-777");
    expect(sAdmin).toContain("sales-only-evt-777");
    expect(sBob).not.toContain("sales-only-evt-777");
  });

  it("resolves scoped credentials for private and shared goal tools and rejects writes", async () => {
    const { cp } = await bootAuthServer();
    const vault = cp.secretVault;
    vault.setNamed("personal:alice:github", "alice-only");
    vault.setNamed("personal:bob:github", "bob-only");
    vault.setNamed("github", "org");
    vault.setNamed("team:operations:github", "team");
    vault.setNamed("slack", "org-bot");
    vault.setNamed("personal:alice:slack", "personal");
    expect(resolveScopedConnectorSecret(vault, "github", "alice", true)).toBe("alice-only");
    expect(resolveScopedConnectorSecret(vault, "github", "bob", true)).toBe("bob-only");
    expect(resolveScopedConnectorSecret(vault, "github", "charlie", true)).toBe("org");
    expect(resolveScopedConnectorSecret(vault, "github", "alice", false)).toBe("org");
    for (const user of ["", "  "]) {
      expect(resolveScopedConnectorSecret(vault, "github", user, true)).toBeUndefined();
    }
    expect(resolveScopedConnectorSecret(vault, "slack", "alice", true)).toBe("personal");
    expect(resolveScopedConnectorSecret(vault, "slack", "bob", true)).toBe("org-bot");
    expect(resolveScopedConnectorSecret(vault, "slack", "alice", false)).toBe("org-bot");
    vault.deleteNamed("github");
    expect(resolveScopedConnectorSecret(vault, "github", "alice", false)).toBeUndefined();
    expect(resolveScopedConnectorSecret(vault, "github", "charlie", true)).toBeUndefined();
    const handler = vi.fn(async () => ({ ok: true }));
    const def = {
      name: "github.issues",
      connector: "github",
      scope: "service",
      effect: "read",
      handler,
    } as const;
    const params = {
      def,
      runId: "read",
      crewId: "measured-goal",
      args: {},
      secretVault: vault,
      nowSec: 1,
      userId: "alice",
      isPrivate: true,
    };
    expect(await invokeLiveTool({ ...params, userId: "charlie" })).toEqual({ ok: false });
    expect(await invokeLiveTool({ ...params, isPrivate: false })).toEqual({ ok: false });
    expect(await invokeLiveTool({ ...params, def: { ...def, effect: "write" } })).toEqual({
      ok: false,
    });
    expect(handler).not.toHaveBeenCalled();
    expect(await invokeLiveTool(params)).toMatchObject({ ok: true });
    expect(handler).toHaveBeenCalledWith(
      expect.objectContaining({
        injectedSecret: "alice-only",
        claims: expect.objectContaining({
          authMode: "user-scoped",
          userId: "alice",
          allowedTools: [def.name],
        }),
      }),
    );
  });
  it("falls back to public channels on missing groups:read, and surfaces scope warnings", async () => {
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

    const { cp, baseUrl } = await bootAuthServer({ fetchImpl: mockFetch });
    const headers = authHeaders(cp.adminToken);
    const setup = await fetch(`${baseUrl}/api/org/setup`, {
      method: "POST",
      headers,
      body: JSON.stringify({ orgName: "Acme", adminName: "Maya Chen" }),
    });
    expect(setup.status).toBe(200);
    const owner = cp.getState().orgMembers[0];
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
    expect(cp.getState().orgMembers).toEqual([owner]);
    const importMember = (role: string) =>
      fetch(`${baseUrl}/api/org/members/import-slack`, {
        method: "POST",
        headers,
        body: JSON.stringify({ members: [{ ...dirJson.members[0], role }] }),
      });
    expect((await importMember("member")).status).toBe(200);
    expect((await importMember("admin")).status).toBe(200);
    expect(cp.getState().orgMembers).toEqual([
      owner,
      expect.objectContaining({ slackUserId: "U_ADMIN_1", role: "Team Member" }),
    ]);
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
});
