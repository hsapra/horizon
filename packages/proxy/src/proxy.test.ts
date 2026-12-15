import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { join } from "node:path";
import type { TraceEvent } from "@horizon/core";
import { afterEach, describe, expect, it } from "vitest";
import { HorizonProxyClient, ProxyClientError } from "./client.js";
import { type HorizonProxyServer, createHorizonProxyServer } from "./server.js";
import { TokenVerificationError } from "./tokens.js";
import type { CredentialVault, LlmTelemetryEvent, RpcToolDefinition } from "./types.js";

const serversToClose: HorizonProxyServer[] = [];

afterEach(async () => {
  while (serversToClose.length > 0) {
    const srv = serversToClose.pop();
    if (srv) {
      await srv.close();
    }
  }
});

function createTestHarness(opts?: {
  readonly accessTtlSeconds?: number;
  readonly llmDelayMs?: number;
  readonly llmActualCostUsd?: number;
}) {
  let clockSeconds = 1_750_000_000;
  const telemetry: LlmTelemetryEvent[] = [];
  const observedSecrets: string[] = [];

  const credentials: CredentialVault = {
    getServiceSecret(connector) {
      if (connector === "hubspot") {
        return "sk_org_hubspot_secret_999";
      }
      return undefined;
    },
    getPersonalSecret(userId, connector) {
      if (userId === "usr-elena" && connector === "gmail") {
        return "oauth_elena_gmail_secret_777";
      }
      return undefined;
    },
  };

  const tools: RpcToolDefinition[] = [
    {
      name: "hubspot.lookup",
      connector: "hubspot",
      scope: "service",
      effect: "read",
      async handler({ injectedSecret, args }) {
        observedSecrets.push(injectedSecret);
        return {
          company: args.domain ?? "acme.com",
          hasHostSecret: injectedSecret.startsWith("sk_org_"),
        };
      },
    },
    {
      name: "gmail.listInbox",
      connector: "gmail",
      scope: "personal",
      effect: "read",
      async handler({ injectedSecret, claims }) {
        observedSecrets.push(injectedSecret);
        return { owner: claims.userId, unread: 3 };
      },
    },
    {
      name: "unconfigured.tool",
      connector: "missing-vault-connector",
      scope: "service",
      effect: "write",
      async handler() {
        return { unreachable: true };
      },
    },
  ];

  const server = createHorizonProxyServer({
    accessTtlSeconds: opts?.accessTtlSeconds ?? 900,
    nowSeconds: () => clockSeconds,
    credentials,
    tools,
    blobPolicy: {
      maxBytes: 128,
      allowedMimeTypes: ["application/pdf", "text/csv"],
    },
    async llmHandler(req) {
      if (opts?.llmDelayMs) {
        await new Promise((r) => setTimeout(r, opts.llmDelayMs));
      }
      return {
        content: `reply:${req.model}`,
        actualCostUsd: opts?.llmActualCostUsd ?? 0.04,
        inputTokens: 120,
        outputTokens: 45,
      };
    },
    onTelemetry(evt) {
      telemetry.push(evt);
    },
  });

  serversToClose.push(server);

  return {
    server,
    telemetry,
    observedSecrets,
    advanceClock(seconds: number) {
      clockSeconds += seconds;
    },
  };
}

describe("@horizon/proxy adversarial security & concurrency guarantees", () => {
  it("rejects tampered Ed25519 JWT payloads attempting to raise budgetCapUsd", async () => {
    const { server } = createTestHarness();
    const baseUrl = await server.listen({ port: 0 });
    const tokens = server.issueRunTokens({
      runId: "run_tamper_1",
      crewId: "crew/revenue",
      responsibilityId: "resp-inbound",
      goalId: "goal-sql-rate",
      authMode: "service-only",
      allowedTools: ["hubspot.lookup"],
      budgetCapUsd: 0.1,
    });

    // Attacker inside sandbox mutates payload budgetCapUsd from 0.10 -> 999.00 keeping original signature.
    const [header, payload, signature] = tokens.accessToken.split(".");
    const decoded = JSON.parse(Buffer.from(payload ?? "", "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
    decoded.budgetCapUsd = 999;
    const tamperedPayload = Buffer.from(JSON.stringify(decoded)).toString("base64url");
    const tamperedJwt = `${header}.${tamperedPayload}.${signature}`;

    const client = new HorizonProxyClient({
      transport: { baseUrl },
      accessToken: tamperedJwt,
      refreshToken: "invalid_refresh",
    });

    await expect(
      client.chat({
        model: "claude-sonnet",
        messages: [{ role: "user", content: "hi" }],
        estimatedMaxCostUsd: 0.05,
      }),
    ).rejects.toMatchObject({ status: 401 });
  });

  it("coalesces a 10-way concurrent 401 storm into exactly ONE single-flight token refresh", async () => {
    const harness = createTestHarness({ accessTtlSeconds: 60 });
    const baseUrl = await harness.server.listen({ port: 0 });
    const tokens = harness.server.issueRunTokens({
      runId: "run_storm_1",
      crewId: "crew/revenue",
      responsibilityId: "resp-inbound",
      goalId: "goal-speed-to-lead",
      authMode: "service-only",
      allowedTools: ["hubspot.lookup"],
      budgetCapUsd: 1.0,
    });

    let refreshCount = 0;
    const client = new HorizonProxyClient({
      transport: { baseUrl },
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      onRefreshCalled: () => {
        refreshCount += 1;
      },
    });

    // Expire the initial access token mid-run.
    harness.advanceClock(65);

    const results = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        client.callTool<{ company: string }>("hubspot.lookup", { domain: `acct-${idx}.com` }),
      ),
    );

    expect(results).toHaveLength(10);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(refreshCount).toBe(1);
    expect(client.currentAccessToken).not.toBe(tokens.accessToken);
  });

  it("immediately terminates both active access tokens and refresh tokens on revokeRun()", async () => {
    const { server } = createTestHarness();
    const baseUrl = await server.listen({ port: 0 });
    const tokens = server.issueRunTokens({
      runId: "run_kill_1",
      crewId: "crew/revenue",
      responsibilityId: "resp-inbound",
      goalId: "goal-sql",
      authMode: "service-only",
      allowedTools: ["hubspot.lookup"],
      budgetCapUsd: 1.0,
    });

    const client = new HorizonProxyClient({
      transport: { baseUrl },
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
    });

    // Works before revocation
    const okRes = await client.callTool("hubspot.lookup", { domain: "before.com" });
    expect(okRes.ok).toBe(true);

    // Host kills the run mid-flight
    server.revokeRun("run_kill_1");

    await expect(client.callTool("hubspot.lookup", { domain: "after.com" })).rejects.toMatchObject({
      status: 403,
      code: "revoked",
    });

    expect(server.tokens.isRevoked("run_kill_1")).toBe(true);
    expect(() => server.tokens.refreshAccessToken(tokens.refreshToken)).toThrow(
      TokenVerificationError,
    );
  });

  it("prevents parallel LLM requests from racing past budgetCapUsd via pre-flight reserve & settle", async () => {
    const harness = createTestHarness({ llmDelayMs: 25, llmActualCostUsd: 0.04 });
    const baseUrl = await harness.server.listen({ port: 0 });
    const tokens = harness.server.issueRunTokens({
      runId: "run_budget_race",
      crewId: "crew/revenue",
      responsibilityId: "resp-sourcing",
      goalId: "goal-weekly-accounts",
      authMode: "service-only",
      allowedTools: [],
      budgetCapUsd: 0.25,
    });

    const client = new HorizonProxyClient({
      transport: { baseUrl },
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
    });

    // Fire 5 concurrent LLM calls each reserving $0.10 against a $0.25 cap.
    // Only 2 ($0.20 reserved) can enter concurrently; 3 must be hard-stopped immediately with 402.
    const settled = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        client.chat({
          model: "gemini-pro",
          messages: [{ role: "user", content: "score account" }],
          estimatedMaxCostUsd: 0.1,
        }),
      ),
    );

    const succeeded = settled.filter((r) => r.status === "fulfilled");
    const rejected = settled.filter((r) => r.status === "rejected");

    expect(succeeded).toHaveLength(2);
    expect(rejected).toHaveLength(3);
    for (const r of rejected) {
      expect(r.status === "rejected" && r.reason instanceof ProxyClientError).toBe(true);
      if (r.status === "rejected" && r.reason instanceof ProxyClientError) {
        expect(r.reason.status).toBe(402);
        expect(r.reason.code).toBe("budget_exceeded");
      }
    }

    // Actual billed cost was only 2 * $0.04 = $0.08, so unused $0.12 reservation was refunded!
    const snap = harness.server.budget.snapshot("run_budget_race");
    expect(snap.reservedUsd).toBe(0);
    expect(snap.spentUsd).toBeCloseTo(0.08, 6);

    // Another call reserving $0.15 now fits ($0.08 + $0.15 = $0.23 <= $0.25)
    const followUp = await client.chat({
      model: "gemini-pro",
      messages: [{ role: "user", content: "follow-up" }],
      estimatedMaxCostUsd: 0.15,
    });
    expect(followUp.content).toBe("reply:gemini-pro");

    // Telemetry records goalId + responsibilityId strictly from verified JWT claims
    expect(
      harness.telemetry.some(
        (t) => t.status === "budget_exceeded" && t.goalId === "goal-weekly-accounts",
      ),
    ).toBe(true);
  });

  it("enforces service-only vs user-scoped connector isolation and fails closed on missing credentials", async () => {
    const { server } = createTestHarness();
    const baseUrl = await server.listen({ port: 0 });

    // Even if someone mistakenly includes gmail.listInbox in allowedTools of a service-only token,
    // authMode === "service-only" must physically block personal connectors.
    const serviceTokens = server.issueRunTokens({
      runId: "run_bg_1",
      crewId: "crew/revenue",
      responsibilityId: "resp-inbound",
      goalId: "goal-sql",
      authMode: "service-only",
      allowedTools: ["hubspot.lookup", "gmail.listInbox", "unconfigured.tool"],
      budgetCapUsd: 0.5,
    });
    const bgClient = new HorizonProxyClient({
      transport: { baseUrl },
      accessToken: serviceTokens.accessToken,
      refreshToken: serviceTokens.refreshToken,
    });

    await expect(bgClient.callTool("gmail.listInbox")).rejects.toMatchObject({
      status: 403,
      code: "personal_connector_forbidden",
    });

    // Fail-closed when vault has no secret for a configured tool
    await expect(bgClient.callTool("unconfigured.tool")).rejects.toMatchObject({
      status: 403,
      code: "missing_credential",
    });

    // Fail-closed when tool isn't granted in JWT
    await expect(bgClient.callTool("stripe.refund")).rejects.toMatchObject({
      status: 403,
      code: "tool_not_allowed",
    });

    // User-scoped token CAN access that specific user's personal connector and flags taintedPersonal=true
    const userTokens = server.issueRunTokens({
      runId: "run_user_1",
      crewId: "crew/revenue",
      responsibilityId: "resp-inbound",
      goalId: "goal-sql",
      authMode: "user-scoped",
      userId: "usr-elena",
      allowedTools: ["gmail.listInbox"],
      budgetCapUsd: 0.5,
    });
    const userClient = new HorizonProxyClient({
      transport: { baseUrl },
      accessToken: userTokens.accessToken,
      refreshToken: userTokens.refreshToken,
    });
    const personalRes = await userClient.callTool<{ owner: string; unread: number }>(
      "gmail.listInbox",
    );
    expect(personalRes.taintedPersonal).toBe(true);
    expect(personalRes.result).toEqual({ owner: "usr-elena", unread: 3 });
  });

  it("streams blobs over a real Unix domain socket and enforces MIME and maxBytes caps", async () => {
    const { server } = createTestHarness();
    // Keep AF_UNIX path short (<104 bytes on macOS) even when TMPDIR is long.
    const socketPath = join("/tmp", `horizon-proxy-${randomUUID().slice(0, 8)}.sock`);
    await server.listen({ unixSocket: socketPath });
    // Socket must be owner-only (0600) so other local users cannot reach the proxy.
    expect(statSync(socketPath).mode & 0o777).toBe(0o600);

    const tokens = server.issueRunTokens({
      runId: "run_unix_1",
      crewId: "crew/procurement",
      responsibilityId: "resp-msa",
      goalId: "goal-savings",
      authMode: "service-only",
      allowedTools: ["hubspot.lookup"],
      budgetCapUsd: 0.5,
    });

    const client = new HorizonProxyClient({
      transport: { unixSocket: socketPath },
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
    });

    // Valid small PDF over Unix domain socket
    const pdfPayload = Buffer.from("%PDF-1.4 fake contract bytes");
    const uploaded = await client.uploadBlob("application/pdf", pdfPayload);
    expect(uploaded.sizeBytes).toBe(pdfPayload.length);
    expect(server.getBlob(uploaded.blobId)?.data.equals(pdfPayload)).toBe(true);

    // Reject disallowed MIME type
    await expect(
      client.uploadBlob("application/x-sh", Buffer.from("rm -rf /")),
    ).rejects.toMatchObject({
      status: 415,
      code: "unsupported_media_type",
    });

    // Reject oversized blob (> 128 bytes policy cap)
    await expect(
      client.uploadBlob("application/pdf", Buffer.alloc(256, 0x41)),
    ).rejects.toMatchObject({
      status: 413,
      code: "blob_too_large",
    });
  });

  it("records live TraceEvents and supports replayTransport with real-time JWT expiry across +14d virtual clock jumps", async () => {
    const liveTraces: TraceEvent[] = [];
    const realWallSeconds = 1_750_000_000;
    let simClockMs = realWallSeconds * 1000;
    let liveHandlerCalled = false;

    // 1. Live recording mode
    const liveServer = createHorizonProxyServer({
      nowSeconds: () => realWallSeconds,
      nowMs: () => simClockMs,
      onTraceEvent: (evt) => liveTraces.push(evt),
      credentials: {
        getServiceSecret: (c) => (c === "hubspot" ? "sk_org_live" : undefined),
        getPersonalSecret: () => undefined,
      },
      tools: [
        {
          name: "hubspot.lookup",
          connector: "hubspot",
          scope: "service",
          effect: "read",
          async handler({ args }) {
            liveHandlerCalled = true;
            return { domain: args.domain, tier: "A" };
          },
        },
      ],
      async llmHandler() {
        return { content: "", actualCostUsd: 0, inputTokens: 0, outputTokens: 0 };
      },
    });
    const liveUrl = await liveServer.listen({ port: 0 });
    serversToClose.push(liveServer);

    const liveTokens = liveServer.issueRunTokens({
      runId: "run_rec_1",
      crewId: "crew/revenue",
      responsibilityId: "resp-1",
      goalId: "goal-1",
      authMode: "service-only",
      allowedTools: ["hubspot.lookup"],
      budgetCapUsd: 1,
    });
    const liveClient = new HorizonProxyClient({
      transport: { baseUrl: liveUrl },
      accessToken: liveTokens.accessToken,
      refreshToken: liveTokens.refreshToken,
    });
    await liveClient.callTool("hubspot.lookup", { domain: "acme.com" });
    expect(liveHandlerCalled).toBe(true);
    expect(liveTraces).toHaveLength(1);
    expect(liveTraces[0]).toMatchObject({
      kind: "tool_call",
      tool: "hubspot.lookup",
      effect: "read",
      scope: "service",
      atMs: simClockMs,
    });

    // 2. Replay mode: zero secrets in vault, jump simulated clock +14 days, JWT stays valid!
    liveHandlerCalled = false;
    const replayTraces: TraceEvent[] = [];
    const replayServer = createHorizonProxyServer({
      accessTtlSeconds: 900, // 15m real wall clock
      nowSeconds: () => realWallSeconds + 60, // only 1 real minute elapsed
      nowMs: () => simClockMs,
      onTraceEvent: (evt) => replayTraces.push(evt),
      credentials: {
        getServiceSecret: () => undefined, // empty vault!
        getPersonalSecret: () => undefined,
      },
      replayTransport: {
        mode: "replay",
        async invoke(req) {
          return {
            value: { domain: req.args.domain, tier: "A", mocked: true },
            resolutionTier: "exact_recorded",
            provenance: [{ path: "/tier", kind: "recorded", sourceEventSeq: 1 }],
            writeBackToOverlay: false,
          };
        },
      },
      tools: [
        {
          name: "hubspot.lookup",
          connector: "hubspot",
          scope: "service",
          effect: "read",
          async handler() {
            liveHandlerCalled = true;
            return {};
          },
        },
      ],
      async llmHandler() {
        return { content: "", actualCostUsd: 0, inputTokens: 0, outputTokens: 0 };
      },
    });
    const replayUrl = await replayServer.listen({ port: 0 });
    serversToClose.push(replayServer);

    const replayTokens = replayServer.issueRunTokens({
      runId: "run_rep_1",
      crewId: "crew/revenue",
      responsibilityId: "resp-1",
      goalId: "goal-1",
      authMode: "service-only",
      allowedTools: ["hubspot.lookup"],
      budgetCapUsd: 1,
    });

    // Jump simulated clock forward by 14 virtual days — JWT must NOT expire!
    simClockMs += 14 * 24 * 60 * 60 * 1000;
    const replayClient = new HorizonProxyClient({
      transport: { baseUrl: replayUrl },
      accessToken: replayTokens.accessToken,
      refreshToken: replayTokens.refreshToken,
    });
    const res = await replayClient.callTool<{ domain: string; mocked: boolean }>("hubspot.lookup", {
      domain: "acme.com",
    });
    expect(liveHandlerCalled).toBe(false);
    expect(res.result.mocked).toBe(true);
    expect(replayTraces[0]).toMatchObject({
      kind: "tool_call",
      atMs: simClockMs,
      resolutionTier: "exact_recorded",
    });
  });
});
