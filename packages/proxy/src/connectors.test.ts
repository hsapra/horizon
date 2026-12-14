import type { TraceEvent } from "@horizon/core";
import { describe, expect, it } from "vitest";
import { HorizonProxyClient } from "./client.js";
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
        pullRequests: {
          number: number;
          title: string;
          state: string;
          draft: boolean;
          user: string;
          url: string;
        }[];
      }>("github.listPullRequests", { repo: "acme/horizon", state: "open", limit: 10 });
      expect(prs.result).toEqual({
        repo: "acme/horizon",
        pullRequests: [
          {
            number: 18,
            title: "Add read tools",
            state: "open",
            draft: false,
            user: "alice",
            url: "https://github.com/acme/horizon/pull/18",
          },
        ],
      });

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
        "https://api.github.com/repos/acme/horizon/pulls?state=open&per_page=10",
        "https://api.github.com/repos/acme/horizon/issues/42",
        "https://slack.com/api/conversations.history?channel=C999&limit=15",
      ]);
      expect(recorded).toHaveLength(4);
      expect(recorded.every((e) => e.kind === "tool_call" && e.effect === "read")).toBe(true);
    } finally {
      await server.close();
    }
  });
});
