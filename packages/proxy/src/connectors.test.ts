import type { TraceEvent } from "@horizon/core";
import { describe, expect, it } from "vitest";
import { HorizonProxyClient } from "./client.js";
import { DEFAULT_CONNECTOR_REGISTRY } from "./connector-registry.js";
import { createGitHubConnectorTools, createSlackConnectorTools } from "./connectors.js";
import { createHorizonProxyServer } from "./server.js";

describe("Real GitHub & Slack proxy connectors with host secret injection & TraceEvent recording", () => {
  it("injects vault secrets on host, executes GitHub read + Slack write, and records TraceEvents", async () => {
    const authHeaders: string[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const headers = init?.headers as Record<string, string> | undefined;
      if (headers?.authorization) {
        authHeaders.push(headers.authorization);
      }
      if (url.includes("/repos/acme/app/issues")) {
        return new Response(
          JSON.stringify([
            {
              number: 402,
              title: "Webhook timeout",
              state: "open",
              html_url: "https://github.com/acme/app/issues/402",
              labels: [{ name: "P1" }],
            },
          ]),
          { status: 200 },
        );
      }
      if (url.endsWith("/chat.postMessage")) {
        return new Response(JSON.stringify({ ok: true, ts: "1750.001", channel: "C123" }), {
          status: 200,
        });
      }
      return new Response("not found", { status: 404 });
    };

    const recorded: TraceEvent[] = [];
    const server = createHorizonProxyServer({
      credentials: {
        getServiceSecret: (c) =>
          c === "github" ? "ghp_host_secret" : c === "slack" ? "xoxb_host_secret" : undefined,
        getPersonalSecret: () => undefined,
      },
      tools: [
        ...createGitHubConnectorTools({ fetchImpl: fakeFetch }),
        ...createSlackConnectorTools({ fetchImpl: fakeFetch }),
      ],
      onTraceEvent: (evt) => recorded.push(evt),
      async llmHandler() {
        return { content: "", actualCostUsd: 0, inputTokens: 0, outputTokens: 0 };
      },
    });
    const baseUrl = await server.listen({ port: 0 });
    try {
      const tokens = server.issueRunTokens({
        runId: "run_conn_1",
        crewId: "crew/eng",
        responsibilityId: "resp-p1",
        goalId: "goal-sla",
        authMode: "service-only",
        allowedTools: ["github.listIssues", "slack.postMessage"],
        budgetCapUsd: 1,
      });
      const client = new HorizonProxyClient({
        transport: { baseUrl },
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
      });

      const issues = await client.callTool<{ issues: { number: number }[] }>("github.listIssues", {
        repo: "acme/app",
      });
      expect(issues.result.issues[0]?.number).toBe(402);

      const posted = await client.callTool<{ ts: string }>("slack.postMessage", {
        channel: "C123",
        text: "Triaged #402",
      });
      expect(posted.result.ts).toBe("1750.001");

      expect(authHeaders).toEqual(["Bearer ghp_host_secret", "Bearer xoxb_host_secret"]);
      expect(recorded).toHaveLength(2);
      expect(recorded[0]).toMatchObject({ tool: "github.listIssues", effect: "read" });
      expect(recorded[1]).toMatchObject({ tool: "slack.postMessage", effect: "write" });
    } finally {
      await server.close();
    }
  });

  it("executes GitHub & Slack read tools with host secrets, body truncation, and TraceEvents", async () => {
    const requestedUrls: string[] = [];
    const longBody = "x".repeat(2400);
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes("/user/repos")) {
        return new Response(
          JSON.stringify([
            {
              full_name: "acme/horizon",
              private: true,
              description: "Control plane",
              open_issues_count: 7,
              updated_at: "2026-04-01T12:00:00Z",
              html_url: "https://github.com/acme/horizon",
            },
          ]),
          { status: 200 },
        );
      }
      if (url.includes("/repos/acme/horizon/pulls?state=closed")) {
        const page = Number(new URL(url).searchParams.get("page") ?? 1);
        const number = page === 1 ? 20 : 19;
        return Response.json(
          [
            {
              number,
              title: "Fix",
              state: "closed",
              user: { login: "author[bot]" },
              merged_at: "2026-04-01T00:00:00Z",
              ...(page === 2 ? { merged_by: { login: "reviewer" } } : {}),
              html_url: `https://github.com/acme/horizon/pull/${number}`,
            },
          ],
          {
            headers: {
              link:
                page === 1
                  ? '<https://api.github.com/repos/acme/horizon/pulls?page=2>; rel="next"'
                  : '<https://api.github.com/repos/acme/horizon/pulls?page=1>; rel="prev"',
            },
          },
        );
      }
      if (url.includes("/repos/acme/horizon/pulls")) {
        return new Response(
          JSON.stringify([
            {
              number: 18,
              title: "Add read tools",
              state: "open",
              draft: false,
              user: { login: "alice" },
              html_url: "https://github.com/acme/horizon/pull/18",
            },
          ]),
          { status: 200 },
        );
      }
      if (url.endsWith("/repos/acme/horizon/issues/42")) {
        return new Response(
          JSON.stringify({
            number: 42,
            title: "Long stack trace",
            state: "open",
            body: longBody,
            labels: [{ name: "bug" }],
            html_url: "https://github.com/acme/horizon/issues/42",
          }),
          { status: 200 },
        );
      }
      if (url.includes("/conversations.history")) {
        return new Response(
          JSON.stringify({
            ok: true,
            messages: [{ ts: "1750.100", user: "U1", text: "Deploy complete" }],
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const recorded: TraceEvent[] = [];
    const server = createHorizonProxyServer({
      credentials: {
        getServiceSecret: (c) =>
          c === "github" ? "ghp_read_secret" : c === "slack" ? "xoxb_read_secret" : undefined,
        getPersonalSecret: () => undefined,
      },
      tools: [
        ...createGitHubConnectorTools({ fetchImpl: fakeFetch }),
        ...createSlackConnectorTools({ fetchImpl: fakeFetch }),
      ],
      onTraceEvent: (evt) => recorded.push(evt),
      async llmHandler() {
        return { content: "", actualCostUsd: 0, inputTokens: 0, outputTokens: 0 };
      },
    });
    const baseUrl = await server.listen({ port: 0 });
    try {
      const tokens = server.issueRunTokens({
        runId: "run_conn_read",
        crewId: "crew/eng",
        responsibilityId: "resp-read",
        goalId: "goal-read",
        authMode: "service-only",
        allowedTools: [
          "github.listRepos",
          "github.listPullRequests",
          "github.getIssue",
          "slack.readChannel",
        ],
        budgetCapUsd: 1,
      });
      const client = new HorizonProxyClient({
        transport: { baseUrl },
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
      });

      const repos = await client.callTool<{
        repos: {
          fullName: string;
          private: boolean;
          description: string;
          openIssues: number;
          updatedAt: string;
          url: string;
        }[];
      }>("github.listRepos", { limit: 5 });
      expect(repos.result.repos).toEqual([
        {
          fullName: "acme/horizon",
          private: true,
          description: "Control plane",
          openIssues: 7,
          updatedAt: "2026-04-01T12:00:00Z",
          url: "https://github.com/acme/horizon",
        },
      ]);

      const prs = await client.callTool<{
        repo: string;
        page: number;
        limit: number;
        nextPage: number | null;
        pullRequests: {
          number: number;
          title: string;
          state: string;
          draft: boolean;
          user: string;
          mergedAt: string | null;
          mergedBy: string | null;
          url: string;
        }[];
      }>("github.listPullRequests", { repo: "acme/horizon", state: "open", limit: 50 });
      expect(prs.result).toEqual({
        repo: "acme/horizon",
        page: 1,
        limit: 30,
        nextPage: null,
        pullRequests: [
          {
            number: 18,
            title: "Add read tools",
            state: "open",
            draft: false,
            user: "alice",
            mergedAt: null,
            mergedBy: null,
            url: "https://github.com/acme/horizon/pull/18",
          },
        ],
      });

      const closed = { repo: "acme/horizon", state: "closed", limit: 1 };
      const first = await client.callTool<typeof prs.result>("github.listPullRequests", closed);
      expect(first.result.nextPage).toBe(2);
      expect(first.result.pullRequests[0]).toMatchObject({
        number: 20,
        user: "author[bot]",
        mergedBy: null,
        mergedAt: "2026-04-01T00:00:00Z",
      });
      const second = await client.callTool<typeof prs.result>("github.listPullRequests", {
        ...closed,
        page: first.result.nextPage,
      });
      expect(second.result.nextPage).toBeNull();
      expect(second.result.pullRequests[0]).toMatchObject({
        number: 19,
        user: "author[bot]",
        mergedBy: "reviewer",
      });
      await expect(
        client.callTool("github.listPullRequests", { ...closed, page: 0 }),
      ).rejects.toThrow("positive integer page");

      const issue = await client.callTool<{
        repo: string;
        number: number;
        title: string;
        state: string;
        body: string;
        labels: string[];
        url: string;
      }>("github.getIssue", { repo: "acme/horizon", issueNumber: 42 });
      expect(issue.result.number).toBe(42);
      expect(issue.result.body).toHaveLength(2000);
      expect(issue.result.labels).toEqual(["bug"]);

      const history = await client.callTool<{
        channel: string;
        messages: { ts: string; user: string; text: string }[];
      }>("slack.readChannel", { channel: "C999", limit: 15 });
      expect(history.result).toEqual({
        channel: "C999",
        messages: [{ ts: "1750.100", user: "U1", text: "Deploy complete" }],
      });

      expect(requestedUrls).toEqual([
        "https://api.github.com/user/repos?sort=updated&per_page=5",
        "https://api.github.com/repos/acme/horizon/pulls?state=open&per_page=30",
        "https://api.github.com/repos/acme/horizon/pulls?state=closed&per_page=1",
        "https://api.github.com/repos/acme/horizon/pulls?state=closed&per_page=1&page=2",
        "https://api.github.com/repos/acme/horizon/issues/42",
        "https://slack.com/api/conversations.history?channel=C999&limit=15",
      ]);
      expect(recorded).toHaveLength(6);
      expect(recorded.every((e) => e.kind === "tool_call" && e.effect === "read")).toBe(true);
    } finally {
      await server.close();
    }
  });

  it("verifies and executes Sentry, Datadog, and PostHog via DEFAULT_CONNECTOR_REGISTRY", async () => {
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url === "https://sentry.io/api/0/organizations/") {
        return new Response(JSON.stringify([{ slug: "acme", name: "Acme Corp" }]), { status: 200 });
      }
      if (url.startsWith("https://sentry.io/api/0/organizations/acme/issues/")) {
        return new Response(
          JSON.stringify([{ id: "901", shortId: "ACME-9", title: "TypeError: x is undefined" }]),
          { status: 200 },
        );
      }
      if (url === "https://api.us5.datadoghq.com/api/v1/validate") {
        return new Response(JSON.stringify({ valid: true }), { status: 200 });
      }
      if (url === "https://api.us5.datadoghq.com/api/v2/logs/events/search") {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: "log1",
                attributes: { service: "checkout", status: "error", message: "Timeout 504" },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url === "https://eu.posthog.com/api/projects/") {
        return new Response(JSON.stringify({ results: [{ id: 42, name: "Web App" }] }), {
          status: 200,
        });
      }
      if (url === "https://eu.posthog.com/api/projects/42/query/") {
        return new Response(
          JSON.stringify({ columns: ["event", "count"], results: [["$pageview", 1280]] }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const sentryVerify = await DEFAULT_CONNECTOR_REGISTRY.get("sentry")?.verify(
      "sntrys_tok",
      fakeFetch,
    );
    expect(sentryVerify?.healthy).toBe(true);
    expect(sentryVerify?.account).toBe("Acme Corp");

    const ddVerify = await DEFAULT_CONNECTOR_REGISTRY.get("datadog")?.verify(
      "dd_api:dd_app@us5.datadoghq.com",
      fakeFetch,
    );
    expect(ddVerify?.healthy).toBe(true);
    expect(ddVerify?.account).toBe("us5.datadoghq.com");

    const phVerify = await DEFAULT_CONNECTOR_REGISTRY.get("posthog")?.verify(
      "phx_key@https://eu.posthog.com",
      fakeFetch,
    );
    expect(phVerify?.healthy).toBe(true);
    expect(phVerify?.account).toBe("Web App");

    const server = createHorizonProxyServer({
      credentials: {
        getServiceSecret: (c) =>
          c === "sentry"
            ? "sntrys_tok"
            : c === "datadog"
              ? "dd_api:dd_app@us5.datadoghq.com"
              : c === "posthog"
                ? "phx_key@https://eu.posthog.com"
                : undefined,
        getPersonalSecret: () => undefined,
      },
      tools: DEFAULT_CONNECTOR_REGISTRY.list().flatMap((p) =>
        p.createTools({ fetchImpl: fakeFetch }),
      ),
      async llmHandler() {
        return { content: "", actualCostUsd: 0, inputTokens: 0, outputTokens: 0 };
      },
    });
    const baseUrl = await server.listen({ port: 0 });
    try {
      const tokens = server.issueRunTokens({
        runId: "run_obs",
        crewId: "crew/sre",
        responsibilityId: "resp-1",
        goalId: "goal-1",
        authMode: "service-only",
        allowedTools: ["sentry.listIssues", "datadog.searchLogs", "posthog.queryHogQL"],
        budgetCapUsd: 1,
      });
      const client = new HorizonProxyClient({
        transport: { baseUrl },
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
      });

      const issues = await client.callTool<{ org: string; issues: { shortId: string }[] }>(
        "sentry.listIssues",
        {},
      );
      expect(issues.result.org).toBe("acme");
      expect(issues.result.issues[0]?.shortId).toBe("ACME-9");

      const logs = await client.callTool<{ logs: { service: string }[] }>("datadog.searchLogs", {
        query: "service:checkout",
      });
      expect(logs.result.logs[0]?.service).toBe("checkout");

      const hogql = await client.callTool<{ rows: [string, number][] }>("posthog.queryHogQL", {
        query: "SELECT event, count() FROM events GROUP BY event",
      });
      expect(hogql.result.rows[0]).toEqual(["$pageview", 1280]);
    } finally {
      await server.close();
    }
  });

  it("opens GitHub PRs from already-pushed branches or multi-file commits, and verifies/runs business connectors", async () => {
    const prPayloads: Record<string, unknown>[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === "https://api.github.com/repos/acme/app") {
        return new Response(JSON.stringify({ default_branch: "main" }), { status: 200 });
      }
      if (url === "https://api.github.com/repos/acme/app/pulls" && init?.method === "POST") {
        prPayloads.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            number: 99,
            html_url: "https://github.com/acme/app/pull/99",
            state: "open",
          }),
          { status: 201 },
        );
      }
      if (url === "https://api.notion.com/v1/users/me") {
        return new Response(JSON.stringify({ name: "Horizon Bot" }), { status: 200 });
      }
      if (url === "https://api.notion.com/v1/search") {
        return new Response(
          JSON.stringify({
            results: [{ id: "pg_1", object: "page", url: "https://notion.so/pg_1" }],
          }),
          { status: 200 },
        );
      }
      if (url === "https://api.stripe.com/v1/account") {
        return new Response(
          JSON.stringify({
            id: "acct_1",
            settings: { dashboard: { display_name: "Acme Billing" } },
          }),
          { status: 200 },
        );
      }
      if (url.startsWith("https://api.stripe.com/v1/invoices")) {
        return new Response(
          JSON.stringify({
            data: [{ id: "in_1", status: "open", amount_due: 4900, currency: "usd" }],
          }),
          { status: 200 },
        );
      }
      if (url === "https://api.resend.com/domains") {
        return new Response(JSON.stringify({ data: [{ name: "acme.dev" }] }), { status: 200 });
      }
      if (url === "https://api.resend.com/emails" && init?.method === "POST") {
        return new Response(JSON.stringify({ id: "em_42" }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    expect(
      (await DEFAULT_CONNECTOR_REGISTRY.get("notion")?.verify("ntn_1", fakeFetch))?.account,
    ).toBe("Horizon Bot");
    expect(
      (await DEFAULT_CONNECTOR_REGISTRY.get("stripe")?.verify("rk_1", fakeFetch))?.account,
    ).toBe("Acme Billing");
    expect(
      (await DEFAULT_CONNECTOR_REGISTRY.get("resend")?.verify("re_1", fakeFetch))?.account,
    ).toBe("acme.dev");

    const server = createHorizonProxyServer({
      credentials: {
        getServiceSecret: (c) => `tok_${c}`,
        getPersonalSecret: () => undefined,
      },
      tools: DEFAULT_CONNECTOR_REGISTRY.list().flatMap((p) =>
        p.createTools({ fetchImpl: fakeFetch }),
      ),
      async llmHandler() {
        return { content: "", actualCostUsd: 0, inputTokens: 0, outputTokens: 0 };
      },
    });
    const baseUrl = await server.listen({ port: 0 });
    try {
      const tokens = server.issueRunTokens({
        runId: "run_biz",
        crewId: "crew/ops",
        responsibilityId: "resp-1",
        goalId: "goal-1",
        authMode: "service-only",
        allowedTools: [
          "github.createPullRequest",
          "notion.search",
          "stripe.listInvoices",
          "resend.sendEmail",
        ],
        budgetCapUsd: 1,
      });
      const client = new HorizonProxyClient({
        transport: { baseUrl },
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
      });

      // Open PR directly from an already-pushed branch (zero file uploads needed)
      const pr = await client.callTool<{ pullNumber: number; committedFiles: number }>(
        "github.createPullRequest",
        {
          repo: "acme/app",
          branch: "fix/ordered-workspace-build",
          title: "fix: ordered workspace build",
          body: "Already pushed via git.",
        },
      );
      expect(pr.result.pullNumber).toBe(99);
      expect(pr.result.committedFiles).toBe(0);
      expect(prPayloads[0]?.head).toBe("fix/ordered-workspace-build");

      const pages = await client.callTool<{ results: { id: string }[] }>("notion.search", {
        query: "Roadmap",
      });
      expect(pages.result.results[0]?.id).toBe("pg_1");

      const invoices = await client.callTool<{ invoices: { id: string }[] }>(
        "stripe.listInvoices",
        {
          status: "open",
        },
      );
      expect(invoices.result.invoices[0]?.id).toBe("in_1");

      const email = await client.callTool<{ id: string }>("resend.sendEmail", {
        from: "ops@acme.dev",
        to: "founder@acme.dev",
        subject: "Weekly digest",
        text: "All systems green.",
      });
      expect(email.result.id).toBe("em_42");
    } finally {
      await server.close();
    }
  });

  it("reads PR checks/reviews via github.getPullRequestStatus and updates existing PRs idempotently", async () => {
    const putFiles: string[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.endsWith("/repos/acme/app")) {
        return new Response(JSON.stringify({ default_branch: "main" }), { status: 200 });
      }
      if (url.endsWith("/repos/acme/app/git/ref/heads/main")) {
        return new Response(JSON.stringify({ object: { sha: "base_sha" } }), { status: 200 });
      }
      if (url.endsWith("/repos/acme/app/git/refs") && method === "POST") {
        return new Response(JSON.stringify({ message: "Reference already exists" }), {
          status: 422,
        });
      }
      if (url.includes("/contents/unchanged.ts") && method === "GET") {
        return new Response(
          JSON.stringify({
            sha: "sha_unchanged",
            content: Buffer.from("export const a = 1;\n", "utf8").toString("base64"),
          }),
          { status: 200 },
        );
      }
      if (url.includes("/contents/changed.ts") && method === "GET") {
        return new Response(
          JSON.stringify({
            sha: "sha_old",
            content: Buffer.from("export const b = 1;\n", "utf8").toString("base64"),
          }),
          { status: 200 },
        );
      }
      if (url.includes("/contents/") && method === "PUT") {
        putFiles.push(url.split("/contents/")[1] ?? "");
        return new Response(JSON.stringify({ commit: { sha: "new_sha" } }), { status: 200 });
      }
      if (url.endsWith("/repos/acme/app/pulls") && method === "POST") {
        return new Response(JSON.stringify({ message: "A pull request already exists" }), {
          status: 422,
        });
      }
      if (url.includes("/repos/acme/app/pulls?state=open&head=")) {
        return new Response(
          JSON.stringify([
            { number: 42, html_url: "https://github.com/acme/app/pull/42", state: "open" },
          ]),
          { status: 200 },
        );
      }
      if (url.endsWith("/repos/acme/app/pulls/42")) {
        return new Response(
          JSON.stringify({
            number: 42,
            title: "Fix checks",
            state: "closed",
            draft: false,
            merged: true,
            user: { login: "author[bot]" },
            merged_by: { login: "maintainer" },
            merged_at: "2026-04-01T00:00:00Z",
            mergeable: true,
            mergeable_state: "clean",
            html_url: "https://github.com/acme/app/pull/42",
            head: { ref: "fix/ci", sha: "head_sha_42" },
            base: { ref: "main" },
          }),
          { status: 200 },
        );
      }
      if (url.includes("/commits/head_sha_42/check-runs")) {
        return new Response(
          JSON.stringify({
            check_runs: [{ name: "make check", status: "completed", conclusion: "success" }],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/repos/acme/app/pulls/42/reviews")) {
        return new Response(
          JSON.stringify([
            {
              user: { login: "reviewer" },
              state: "APPROVED",
              body: "LGTM",
              submitted_at: "2026-12-15T00:00:00Z",
            },
          ]),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const server = createHorizonProxyServer({
      credentials: {
        getServiceSecret: () => "ghp_test",
        getPersonalSecret: () => undefined,
      },
      tools: createGitHubConnectorTools({ fetchImpl: fakeFetch }),
      async llmHandler() {
        return { content: "", actualCostUsd: 0, inputTokens: 0, outputTokens: 0 };
      },
    });
    const baseUrl = await server.listen({ port: 0 });
    try {
      const tokens = server.issueRunTokens({
        runId: "run_pr_status",
        crewId: "crew/eng",
        responsibilityId: "resp-1",
        goalId: "goal-1",
        authMode: "service-only",
        allowedTools: ["github.createPullRequest", "github.getPullRequestStatus"],
        budgetCapUsd: 1,
      });
      const client = new HorizonProxyClient({
        transport: { baseUrl },
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
      });

      const updated = await client.callTool<{
        pullNumber: number;
        committedFiles: number;
        updated: boolean;
      }>("github.createPullRequest", {
        repo: "acme/app",
        branch: "fix/ci",
        title: "Fix checks",
        body: "Push follow-up commit",
        files: [
          { path: "unchanged.ts", content: "export const a = 1;\n" },
          { path: "changed.ts", content: "export const b = 2;\n" },
        ],
      });
      expect(updated.result.pullNumber).toBe(42);
      expect(updated.result.updated).toBe(true);
      expect(updated.result.committedFiles).toBe(1);
      expect(putFiles).toEqual(["changed.ts"]);

      const status = await client.callTool<{
        mergedBy: string | null;
        mergedAt: string | null;
        mergeableState: string;
        checks: { name: string; conclusion: string | null }[];
        reviews: { state: string }[];
      }>("github.getPullRequestStatus", { repo: "acme/app", pullNumber: 42 });
      expect(status.result).toMatchObject({
        state: "merged",
        mergedBy: "maintainer",
        mergedAt: "2026-04-01T00:00:00Z",
      });
      expect(status.result.mergeableState).toBe("clean");
      expect(status.result.checks[0]).toEqual({
        name: "make check",
        status: "completed",
        conclusion: "success",
      });
      expect(status.result.reviews[0]?.state).toBe("APPROVED");
    } finally {
      await server.close();
    }
  });

  it("refreshes expired OAuth tokens and executes Gmail, Google Calendar, and Google Drive tools", async () => {
    let refreshed = false;
    let lastSendRaw = "";
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const auth = new Headers(init?.headers).get("authorization");
      if (url === "https://oauth2.googleapis.com/token") {
        refreshed = true;
        return new Response(JSON.stringify({ access_token: "ya29_fresh", expires_in: 3600 }), {
          status: 200,
        });
      }
      if (auth !== "Bearer ya29_fresh") {
        return new Response("unauthorized", { status: 401 });
      }
      if (url.includes("/gmail/v1/users/me/profile")) {
        return new Response(JSON.stringify({ emailAddress: "ops@acme.dev" }), { status: 200 });
      }
      if (url.includes("/gmail/v1/users/me/messages?maxResults=")) {
        return new Response(JSON.stringify({ messages: [{ id: "m_1", threadId: "th_9" }] }), {
          status: 200,
        });
      }
      if (url.includes("/gmail/v1/users/me/messages/m_1?")) {
        return new Response(
          JSON.stringify({
            id: "m_1",
            threadId: "th_9",
            snippet: "Can we move tomorrow's demo?",
            labelIds: ["INBOX", "UNREAD"],
            payload: {
              headers: [
                { name: "From", value: "vip@customer.io" },
                { name: "Subject", value: "Demo reschedule" },
              ],
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes("/gmail/v1/users/me/messages/send")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { raw?: string };
        lastSendRaw = Buffer.from(body.raw ?? "", "base64url").toString("utf8");
        return new Response(JSON.stringify({ id: "m_sent_1", threadId: "th_9" }), { status: 200 });
      }
      if (url.includes("/calendar/v3/calendars/primary/events") && init?.method === "POST") {
        return new Response(
          JSON.stringify({ id: "ev_1", htmlLink: "https://calendar.google.com/ev_1" }),
          { status: 200 },
        );
      }
      if (url.includes("/drive/v3/files/doc_1?fields=")) {
        return new Response(
          JSON.stringify({
            id: "doc_1",
            name: "Q4 Playbook",
            mimeType: "application/vnd.google-apps.document",
            webViewLink: "https://docs.google.com/doc_1",
          }),
          { status: 200 },
        );
      }
      if (url.includes("/drive/v3/files/doc_1/export?mimeType=text/plain")) {
        return new Response("Q4 Launch Checklist\n- Ship Horizon", { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const expiredBundle = JSON.stringify({
      accessToken: "ya29_expired",
      refreshToken: "1//refresh_tok",
      expiresAtMs: Date.now() - 10_000,
      clientId: "cid_1",
      clientSecret: "csec_1",
      tokenUrl: "https://oauth2.googleapis.com/token",
      account: "ops@acme.dev",
    });

    const verified = await DEFAULT_CONNECTOR_REGISTRY.get("gmail")?.verify(
      expiredBundle,
      fakeFetch,
    );
    expect(verified?.healthy).toBe(true);
    expect(verified?.account).toBe("ops@acme.dev");
    expect(refreshed).toBe(true);

    const server = createHorizonProxyServer({
      credentials: {
        getServiceSecret: (c) =>
          c === "gmail" || c === "gcal" || c === "gdrive" ? expiredBundle : undefined,
        getPersonalSecret: () => undefined,
      },
      tools: DEFAULT_CONNECTOR_REGISTRY.list().flatMap((p) =>
        p.createTools({ fetchImpl: fakeFetch }),
      ),
      llmHandler: async () => ({ content: "", actualCostUsd: 0, inputTokens: 0, outputTokens: 0 }),
    });
    const baseUrl = await server.listen({ port: 0 });
    try {
      const tokens = server.issueRunTokens({
        runId: "run_gws",
        crewId: "crew/ops",
        responsibilityId: "resp-gws",
        goalId: "goal-gws",
        authMode: "service-only",
        allowedTools: ["gmail.search", "gmail.sendMessage", "gcal.createEvent", "gdrive.readFile"],
        budgetCapUsd: 1,
      });
      const client = new HorizonProxyClient({
        transport: { baseUrl },
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
      });

      const found = await client.callTool<{ messages: { id: string; subject: string }[] }>(
        "gmail.search",
        { query: "is:unread" },
      );
      expect(found.result.messages[0]?.subject).toBe("Demo reschedule");

      const sent = await client.callTool<{ ok: boolean; threadId: string }>("gmail.sendMessage", {
        to: "vip@customer.io",
        subject: "Re: Demo reschedule\r\nBcc: evil@attacker.test",
        body: "Moved to 2pm tomorrow.",
        threadId: "th_9",
      });
      expect(sent.result.ok).toBe(true);
      // Verify CR/LF header injection was stripped into a single Subject line
      expect(lastSendRaw).not.toContain("\r\nBcc:");

      const evt = await client.callTool<{ eventId: string }>("gcal.createEvent", {
        summary: "Customer Demo",
        startIso: "2026-12-16T14:00:00Z",
        endIso: "2026-12-16T14:30:00Z",
        attendees: ["vip@customer.io"],
      });
      expect(evt.result.eventId).toBe("ev_1");

      const doc = await client.callTool<{ content: string }>("gdrive.readFile", {
        fileId: "doc_1",
      });
      expect(doc.result.content).toContain("Ship Horizon");
    } finally {
      await server.close();
    }
  });

  it("routes gmail/gcal/gdrive calls across multiple connected accounts by label or email", async () => {
    const seenTokens: string[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      seenTokens.push(auth);
      if (url.includes("/gmail/v1/users/me/messages?maxResults=")) {
        return new Response(JSON.stringify({ messages: [] }), { status: 200 });
      }
      if (url.includes("/calendar/v3/users/me/calendarList")) {
        return new Response(JSON.stringify({ items: [{ id: "primary", summary: auth }] }), {
          status: 200,
        });
      }
      return new Response("not found", { status: 404 });
    };

    const multiPool = JSON.stringify({
      kind: "oauth_account_pool",
      defaultAccountId: "hritik@company.com",
      accounts: [
        {
          id: "hritik@company.com",
          email: "hritik@company.com",
          label: "work",
          scope: "personal",
          ownerUserId: "usr_hritik",
          bundle: { accessToken: "tok_work" },
        },
        {
          id: "hritik@gmail.com",
          email: "hritik@gmail.com",
          label: "personal",
          scope: "personal",
          ownerUserId: "usr_hritik",
          bundle: { accessToken: "tok_personal" },
        },
      ],
    });

    const server = createHorizonProxyServer({
      credentials: {
        getServiceSecret: (c) => (c === "gmail" || c === "gcal" ? multiPool : undefined),
        getPersonalSecret: () => undefined,
      },
      tools: DEFAULT_CONNECTOR_REGISTRY.list().flatMap((p) =>
        p.createTools({ fetchImpl: fakeFetch }),
      ),
      llmHandler: async () => ({ content: "", actualCostUsd: 0, inputTokens: 0, outputTokens: 0 }),
    });
    const baseUrl = await server.listen({ port: 0 });
    try {
      const tokens = server.issueRunTokens({
        runId: "run_multi_acct",
        crewId: "crew/ops",
        responsibilityId: "resp-1",
        goalId: "goal-1",
        authMode: "service-only",
        allowedTools: ["gmail.listAccounts", "gmail.search", "gcal.listCalendars"],
        budgetCapUsd: 1,
      });
      const client = new HorizonProxyClient({
        transport: { baseUrl },
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
      });

      const listed = await client.callTool<{
        accounts: { email: string; label?: string; isDefault: boolean }[];
      }>("gmail.listAccounts", {});
      expect(listed.result.accounts).toHaveLength(2);
      expect(listed.result.accounts[0]?.isDefault).toBe(true);

      await client.callTool("gmail.search", { query: "is:unread" });
      await client.callTool("gmail.search", { query: "is:unread", account: "personal" });
      await client.callTool("gcal.listCalendars", { account: "hritik@gmail.com" });

      expect(seenTokens).toEqual(["Bearer tok_work", "Bearer tok_personal", "Bearer tok_personal"]);
    } finally {
      await server.close();
    }
  });
});
