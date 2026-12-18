import type { RpcToolDefinition } from "./types.js";

export interface ConnectorOptions {
  readonly fetchImpl?: typeof fetch;
  readonly apiBaseUrl?: string;
}

/** Only for a confirmed rejection of the entire write, never an ambiguous transport error. */
export class WriteRejectedError extends Error {}

const ghHeaders = (token: string) => ({
  authorization: `Bearer ${token}`,
  accept: "application/vnd.github+json",
  "content-type": "application/json",
  "x-github-api-version": "2022-11-28",
  "user-agent": "horizon-control-plane/0.1",
});

interface WorkflowRun {
  readonly id: number;
  readonly attempt: number;
  readonly workflow: string;
  readonly conclusion: string;
  readonly startedAt: number;
  readonly updatedAt: number;
}

/** Scope is fixed by the owner before discovery, never selected by the model. */
export async function readWorkflowRuns(
  repo: string,
  token: string,
  fetchImpl = fetch,
): Promise<WorkflowRun[]> {
  const url = `https://api.github.com/repos/${requireRepo(repo)}/actions/runs?status=completed&per_page=50`;
  const response = await fetchImpl(url, {
    headers: ghHeaders(token),
    signal: AbortSignal.timeout(15_000),
    redirect: "error",
  });
  if (!response.ok) throw new Error(`GitHub Actions returned HTTP ${response.status}`);
  const { workflow_runs: rows } = (await response.json()) as { workflow_runs?: unknown };
  if (!Array.isArray(rows)) throw new Error("Missing GitHub Actions runs");
  const seen = new Set<number>();
  return rows.map((row: unknown) => {
    if (!row || typeof row !== "object") throw new Error("Invalid GitHub Actions run");
    const { id, run_attempt, name, status, conclusion, repository, run_started_at, updated_at } =
      row as Record<string, unknown>;
    const source = (repository as { full_name?: unknown } | null)?.full_name;
    const startedAt = typeof run_started_at === "string" ? Date.parse(run_started_at) : Number.NaN;
    const updatedAt = typeof updated_at === "string" ? Date.parse(updated_at) : Number.NaN;
    if (
      typeof id !== "number" ||
      !Number.isSafeInteger(id) ||
      id <= 0 ||
      seen.has(id) ||
      typeof run_attempt !== "number" ||
      !Number.isSafeInteger(run_attempt) ||
      run_attempt < 1 ||
      typeof source !== "string" ||
      source.toLowerCase() !== repo.toLowerCase() ||
      status !== "completed" ||
      typeof conclusion !== "string" ||
      ![
        "success",
        "failure",
        "timed_out",
        "cancelled",
        "startup_failure",
        "action_required",
        "neutral",
        "skipped",
        "stale",
      ].includes(conclusion) ||
      !Number.isFinite(startedAt) ||
      !Number.isFinite(updatedAt) ||
      updatedAt < startedAt
    ) {
      throw new Error("Invalid GitHub Actions evidence");
    }
    seen.add(id);
    return {
      id,
      attempt: run_attempt,
      workflow: typeof name === "string" ? name.slice(0, 100) : "",
      conclusion,
      startedAt,
      updatedAt,
    };
  });
}

/**
 * Real GitHub REST API v3 connector tools plugged straight into `@horizon/proxy`.
 * Credentials stay strictly on the host vault (`connector: "github"`); every call
 * declares explicit `effect: "read" | "write"` for replay & recording parity.
 */
export function createGitHubConnectorTools(
  options?: ConnectorOptions,
): readonly RpcToolDefinition[] {
  const fetchFn = options?.fetchImpl ?? fetch;
  const baseUrl = (options?.apiBaseUrl ?? "https://api.github.com").replace(/\/$/, "");

  return [
    {
      name: "github.listRepos",
      connector: "github",
      scope: "service",
      effect: "read",
      description: "List recently updated repositories for the authenticated account",
      inputSchema: "{ limit?: number }",
      async handler({ injectedSecret, args }) {
        const limit = clampInt(args.limit, 1, 50, 20);
        const res = await fetchFn(`${baseUrl}/user/repos?sort=updated&per_page=${limit}`, {
          headers: ghHeaders(injectedSecret),
        });
        if (!res.ok) {
          throw new Error(`GitHub listRepos failed (HTTP ${res.status})`);
        }
        const items = (await res.json()) as {
          full_name: string;
          private?: boolean;
          description?: string | null;
          open_issues_count?: number;
          updated_at?: string;
          html_url: string;
        }[];
        return {
          repos: items.map((r) => ({
            fullName: r.full_name,
            private: Boolean(r.private),
            description: r.description ?? "",
            openIssues: r.open_issues_count ?? 0,
            updatedAt: r.updated_at ?? "",
            url: r.html_url,
          })),
        };
      },
    },
    {
      name: "github.listPullRequests",
      connector: "github",
      scope: "service",
      effect: "read",
      description: "List pull requests for a repository",
      inputSchema: '{ repo: "owner/name", state?: "open"|"closed"|"all", limit?: number }',
      async handler({ injectedSecret, args }) {
        const repo = requireRepo(args.repo);
        const state = args.state === "closed" || args.state === "all" ? args.state : "open";
        const limit = clampInt(args.limit, 1, 50, 20);
        const res = await fetchFn(
          `${baseUrl}/repos/${repo}/pulls?state=${state}&per_page=${limit}`,
          { headers: ghHeaders(injectedSecret) },
        );
        if (!res.ok) {
          throw new Error(`GitHub listPullRequests failed (HTTP ${res.status})`);
        }
        const items = (await res.json()) as {
          number: number;
          title: string;
          state: string;
          draft?: boolean;
          user?: { login?: string } | null;
          html_url: string;
        }[];
        return {
          repo,
          pullRequests: items.map((pr) => ({
            number: pr.number,
            title: pr.title,
            state: pr.state,
            draft: Boolean(pr.draft),
            user: pr.user?.login ?? "",
            url: pr.html_url,
          })),
        };
      },
    },
    {
      name: "github.getIssue",
      connector: "github",
      scope: "service",
      effect: "read",
      description: "Fetch a single issue or pull request summary and body",
      inputSchema: '{ repo: "owner/name", issueNumber: number }',
      async handler({ injectedSecret, args }) {
        const repo = requireRepo(args.repo);
        const issueNumber = Number(args.issueNumber);
        if (!Number.isInteger(issueNumber) || issueNumber <= 0) {
          throw new Error("github.getIssue requires positive integer issueNumber");
        }
        const res = await fetchFn(`${baseUrl}/repos/${repo}/issues/${issueNumber}`, {
          headers: ghHeaders(injectedSecret),
        });
        if (!res.ok) {
          throw new Error(`GitHub getIssue failed (HTTP ${res.status})`);
        }
        const item = (await res.json()) as {
          number: number;
          title: string;
          state: string;
          body?: string | null;
          labels?: { name?: string }[];
          html_url: string;
        };
        return {
          repo,
          number: item.number,
          title: item.title,
          state: item.state,
          body: (item.body ?? "").slice(0, 2000),
          labels: (item.labels ?? []).map((l) => l.name ?? "").filter(Boolean),
          url: item.html_url,
        };
      },
    },
    {
      name: "github.listIssues",
      connector: "github",
      scope: "service",
      effect: "read",
      description: "List issues for a repository",
      inputSchema: '{ repo: "owner/name", state?: "open"|"closed"|"all", limit?: number }',
      async handler({ injectedSecret, args }) {
        const repo = requireRepo(args.repo);
        const state = args.state === "closed" || args.state === "all" ? args.state : "open";
        const limit = clampInt(args.limit, 1, 50, 20);
        const res = await fetchFn(
          `${baseUrl}/repos/${repo}/issues?state=${state}&per_page=${limit}`,
          { headers: ghHeaders(injectedSecret) },
        );
        if (!res.ok) {
          throw new Error(`GitHub listIssues failed (HTTP ${res.status})`);
        }
        const items = (await res.json()) as {
          number: number;
          title: string;
          state: string;
          html_url: string;
          labels?: { name?: string }[];
        }[];
        return {
          repo,
          issues: items.map((i) => ({
            number: i.number,
            title: i.title,
            state: i.state,
            url: i.html_url,
            labels: (i.labels ?? []).map((l) => l.name ?? "").filter(Boolean),
          })),
        };
      },
    },
    {
      name: "github.commentIssue",
      connector: "github",
      scope: "service",
      effect: "write",
      description: "Post a comment on an issue or pull request",
      inputSchema: '{ repo: "owner/name", issueNumber: number, body: string }',
      async handler({ injectedSecret, args }) {
        const repo = requireRepo(args.repo);
        const issueNumber = Number(args.issueNumber);
        const body = typeof args.body === "string" ? args.body.trim() : "";
        if (!Number.isInteger(issueNumber) || issueNumber <= 0 || !body) {
          throw new Error(
            "github.commentIssue requires positive integer issueNumber and non-empty body",
          );
        }
        const res = await fetchFn(`${baseUrl}/repos/${repo}/issues/${issueNumber}/comments`, {
          method: "POST",
          headers: ghHeaders(injectedSecret),
          body: JSON.stringify({ body }),
        });
        if (!res.ok) {
          const message = `GitHub commentIssue failed (HTTP ${res.status})`;
          if (res.status === 422 && !res.redirected) throw new WriteRejectedError(message);
          throw new Error(message);
        }
        const data = (await res.json()) as { id?: number; html_url?: string };
        return { commentId: data.id, url: data.html_url };
      },
    },
    {
      name: "github.getFile",
      connector: "github",
      scope: "service",
      effect: "read",
      description:
        "Read a text file (with optional startLine/endLine pagination) or list a directory in a repository",
      inputSchema:
        '{ repo: "owner/name", path: string, ref?: string, startLine?: number, endLine?: number }',
      async handler({ injectedSecret, args }) {
        const repo = requireRepo(args.repo);
        const filePath = typeof args.path === "string" ? args.path.replace(/^\/+/, "").trim() : "";
        if (filePath.includes("..")) {
          throw new Error("github.getFile requires a valid relative path");
        }
        const ref =
          typeof args.ref === "string" && args.ref.trim()
            ? `?ref=${encodeURIComponent(args.ref.trim())}`
            : "";
        const res = await fetchFn(`${baseUrl}/repos/${repo}/contents/${filePath}${ref}`, {
          headers: ghHeaders(injectedSecret),
        });
        if (!res.ok) {
          throw new Error(`GitHub getFile failed (HTTP ${res.status})`);
        }
        const raw: unknown = await res.json();
        if (Array.isArray(raw)) {
          return {
            repo,
            path: filePath || "/",
            kind: "directory",
            entries: raw.slice(0, 60).map((item) => {
              const e = item as { name?: string; path?: string; type?: string; size?: number };
              return { name: e.name ?? "", path: e.path ?? "", type: e.type ?? "file" };
            }),
          };
        }
        const data = raw as {
          path?: string;
          sha?: string;
          content?: string;
          encoding?: string;
          html_url?: string;
        };
        const decoded =
          data.encoding === "base64" && typeof data.content === "string"
            ? Buffer.from(data.content, "base64").toString("utf8")
            : (data.content ?? "");
        const lines = decoded.split("\n");
        const startLine =
          typeof args.startLine === "number" && Number.isFinite(args.startLine)
            ? Math.max(1, Math.floor(args.startLine))
            : 1;
        const endLine =
          typeof args.endLine === "number" && Number.isFinite(args.endLine)
            ? Math.min(lines.length, Math.max(startLine, Math.floor(args.endLine)))
            : Math.min(lines.length, startLine + 249);
        const sliced = lines.slice(startLine - 1, endLine).join("\n");
        return {
          repo,
          path: data.path ?? filePath,
          sha: data.sha ?? "",
          totalLines: lines.length,
          startLine,
          endLine,
          content: sliced.slice(0, 6_000),
          url: data.html_url ?? "",
        };
      },
    },
    {
      name: "github.listPrComments",
      connector: "github",
      scope: "service",
      effect: "read",
      description: "Read issue and review comments on a pull request",
      inputSchema: '{ repo: "owner/name", pullNumber: number }',
      async handler({ injectedSecret, args }) {
        const repo = requireRepo(args.repo);
        const pr = Number(args.pullNumber ?? args.issueNumber);
        if (!Number.isInteger(pr) || pr <= 0) {
          throw new Error("github.listPrComments requires positive integer pullNumber");
        }
        const [issueRes, reviewRes] = await Promise.all([
          fetchFn(`${baseUrl}/repos/${repo}/issues/${pr}/comments?per_page=30`, {
            headers: ghHeaders(injectedSecret),
          }),
          fetchFn(`${baseUrl}/repos/${repo}/pulls/${pr}/comments?per_page=30`, {
            headers: ghHeaders(injectedSecret),
          }),
        ]);
        const parse = async (r: Response) =>
          r.ok
            ? ((await r.json()) as {
                id: number;
                user?: { login?: string };
                body?: string;
                path?: string;
                created_at?: string;
              }[])
            : [];
        const comments = [...(await parse(issueRes)), ...(await parse(reviewRes))].map((c) => ({
          id: c.id,
          author: c.user?.login ?? "unknown",
          body: (c.body ?? "").slice(0, 600),
          ...(c.path ? { path: c.path } : {}),
          createdAt: c.created_at ?? "",
        }));
        return { repo, pullNumber: pr, comments };
      },
    },
    {
      name: "github.getPullRequestStatus",
      connector: "github",
      scope: "service",
      effect: "read",
      description:
        "Inspect a pull request's mergeability, CI check runs, and review status in one call",
      inputSchema: '{ repo: "owner/name", pullNumber: number }',
      async handler({ injectedSecret, args }) {
        const repo = requireRepo(args.repo);
        const pr = Number(args.pullNumber ?? args.issueNumber);
        if (!Number.isInteger(pr) || pr <= 0) {
          throw new Error("github.getPullRequestStatus requires positive integer pullNumber");
        }
        const headers = ghHeaders(injectedSecret);
        const [prRes, reviewsRes] = await Promise.all([
          fetchFn(`${baseUrl}/repos/${repo}/pulls/${pr}`, { headers }),
          fetchFn(`${baseUrl}/repos/${repo}/pulls/${pr}/reviews?per_page=30`, { headers }),
        ]);
        if (!prRes.ok) {
          throw new Error(`GitHub getPullRequest failed (HTTP ${prRes.status})`);
        }
        const prData = (await prRes.json()) as {
          number?: number;
          title?: string;
          state?: string;
          draft?: boolean;
          merged?: boolean;
          mergeable?: boolean | null;
          mergeable_state?: string;
          html_url?: string;
          head?: { ref?: string; sha?: string };
          base?: { ref?: string };
        };
        const headSha = prData.head?.sha ?? "";
        const checksRes = headSha
          ? await fetchFn(`${baseUrl}/repos/${repo}/commits/${headSha}/check-runs?per_page=30`, {
              headers,
            })
          : null;
        const checksData = checksRes?.ok
          ? ((await checksRes.json()) as {
              check_runs?: {
                name?: string;
                status?: string;
                conclusion?: string | null;
              }[];
            })
          : {};
        const reviewsData = reviewsRes.ok
          ? ((await reviewsRes.json()) as {
              user?: { login?: string };
              state?: string;
              body?: string;
              submitted_at?: string;
            }[])
          : [];
        return {
          repo,
          pullNumber: prData.number ?? pr,
          title: prData.title ?? "",
          state: prData.merged ? "merged" : (prData.state ?? "open"),
          draft: Boolean(prData.draft),
          mergeable: prData.mergeable ?? null,
          mergeableState: prData.mergeable_state ?? "unknown",
          headBranch: prData.head?.ref ?? "",
          baseBranch: prData.base?.ref ?? "",
          headSha,
          url: prData.html_url ?? "",
          checks: (checksData.check_runs ?? []).map((c) => ({
            name: c.name ?? "check",
            status: c.status ?? "unknown",
            conclusion: c.conclusion ?? null,
          })),
          reviews: reviewsData.map((r) => ({
            author: r.user?.login ?? "unknown",
            state: r.state ?? "COMMENTED",
            body: (r.body ?? "").slice(0, 400),
            submittedAt: r.submitted_at ?? "",
          })),
        };
      },
    },
    {
      name: "github.createPullRequest",
      connector: "github",
      scope: "service",
      effect: "write",
      description:
        "Idempotently create or push new commits to a feature branch via the host proxy and open (or update the existing) GitHub Pull Request",
      inputSchema:
        '{ repo: "owner/name", branch: string, base?: string, title: string, body: string, files?: [{ path: string, content: string }], path?: string, content?: string, commitMessage?: string, draft?: boolean }',
      async handler({ injectedSecret, args }) {
        const repo = requireRepo(args.repo);
        const branch =
          typeof args.branch === "string"
            ? args.branch.trim().replace(/[^a-zA-Z0-9/_.-]/g, "-")
            : "";
        const title = typeof args.title === "string" ? args.title.trim() : "";
        const body = typeof args.body === "string" ? args.body.trim() : "";
        const explicitBase =
          typeof args.base === "string" && args.base.trim() ? args.base.trim() : "";

        const fileUpdates: { readonly path: string; readonly content: string }[] = [];
        if (Array.isArray(args.files)) {
          for (const entry of args.files) {
            if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
              continue;
            }
            const rec = entry as Record<string, unknown>;
            const p = typeof rec.path === "string" ? rec.path.replace(/^\/+/, "").trim() : "";
            const c = typeof rec.content === "string" ? rec.content : "";
            if (p && !p.includes("..")) {
              fileUpdates.push({ path: p, content: c });
            }
          }
        } else if (typeof args.path === "string" && typeof args.content === "string") {
          const p = args.path.replace(/^\/+/, "").trim();
          if (p && !p.includes("..")) {
            fileUpdates.push({ path: p, content: args.content });
          }
        }

        if (!branch || branch === "main" || branch === "master" || !title) {
          throw new Error("github.createPullRequest requires non-main branch and title");
        }
        const headers = ghHeaders(injectedSecret);
        let baseBranch = explicitBase;
        if (!baseBranch) {
          const repoRes = await fetchFn(`${baseUrl}/repos/${repo}`, { headers });
          if (!repoRes.ok) {
            throw new Error(`GitHub getRepo failed (HTTP ${repoRes.status})`);
          }
          const repoMeta = (await repoRes.json()) as { default_branch?: string };
          baseBranch = repoMeta.default_branch ?? "main";
        }

        if (fileUpdates.length > 0) {
          const refRes = await fetchFn(
            `${baseUrl}/repos/${repo}/git/ref/heads/${encodeURIComponent(baseBranch)}`,
            { headers },
          );
          if (!refRes.ok) {
            throw new Error(`GitHub getRef(${baseBranch}) failed (HTTP ${refRes.status})`);
          }
          const refData = (await refRes.json()) as { object?: { sha?: string } };
          const baseSha = refData.object?.sha;
          if (!baseSha) {
            throw new Error("Could not resolve base branch SHA");
          }

          // Create branch (ignore 422 if branch already exists so crews can push follow-up commits)
          const createRef = await fetchFn(`${baseUrl}/repos/${repo}/git/refs`, {
            method: "POST",
            headers,
            body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: baseSha }),
          });
          if (!createRef.ok && createRef.status !== 422) {
            throw new Error(`GitHub createBranch failed (HTTP ${createRef.status})`);
          }

          const commitMsg =
            typeof args.commitMessage === "string" && args.commitMessage.trim()
              ? args.commitMessage.trim()
              : title;
          let committedFiles = 0;
          for (const file of fileUpdates) {
            const existingRes = await fetchFn(
              `${baseUrl}/repos/${repo}/contents/${file.path}?ref=${encodeURIComponent(branch)}`,
              { headers },
            );
            const existingData = existingRes.ok
              ? ((await existingRes.json()) as { sha?: string; content?: string })
              : undefined;
            const existingSha = existingData?.sha;
            const existingDecoded =
              typeof existingData?.content === "string"
                ? Buffer.from(existingData.content.replace(/\n/g, ""), "base64").toString("utf8")
                : undefined;
            if (existingDecoded !== undefined && existingDecoded === file.content) {
              continue;
            }
            const putRes = await fetchFn(`${baseUrl}/repos/${repo}/contents/${file.path}`, {
              method: "PUT",
              headers,
              body: JSON.stringify({
                message: commitMsg,
                content: Buffer.from(file.content, "utf8").toString("base64"),
                branch,
                ...(existingSha ? { sha: existingSha } : {}),
              }),
            });
            if (!putRes.ok) {
              throw new Error(`GitHub commitFile(${file.path}) failed (HTTP ${putRes.status})`);
            }
            committedFiles += 1;
          }
          const prRes = await fetchFn(`${baseUrl}/repos/${repo}/pulls`, {
            method: "POST",
            headers,
            body: JSON.stringify({
              title,
              head: branch,
              base: baseBranch,
              body: body || title,
              draft: Boolean(args.draft),
            }),
          });
          if (prRes.status === 422) {
            const owner = repo.split("/")[0] ?? "";
            const listRes = await fetchFn(
              `${baseUrl}/repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}`,
              { headers },
            );
            if (listRes.ok) {
              const openPrs = (await listRes.json()) as {
                number?: number;
                html_url?: string;
                state?: string;
              }[];
              const existingPr = openPrs[0];
              if (existingPr?.number) {
                return {
                  repo,
                  branch,
                  baseBranch,
                  committedFiles,
                  pullNumber: existingPr.number,
                  url: existingPr.html_url,
                  state: existingPr.state ?? "open",
                  updated: true,
                };
              }
            }
          }
          if (!prRes.ok) {
            const errText = await prRes.text().catch(() => "");
            throw new Error(
              `GitHub createPullRequest failed (HTTP ${prRes.status}): ${errText.slice(0, 200)}`,
            );
          }
          const prData = (await prRes.json()) as {
            number?: number;
            html_url?: string;
            state?: string;
          };
          return {
            repo,
            branch,
            baseBranch,
            committedFiles,
            pullNumber: prData.number,
            url: prData.html_url,
            state: prData.state ?? "open",
            updated: false,
          };
        }

        const prRes = await fetchFn(`${baseUrl}/repos/${repo}/pulls`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            title,
            head: branch,
            base: baseBranch,
            body: body || title,
            draft: Boolean(args.draft),
          }),
        });
        if (prRes.status === 422) {
          const owner = repo.split("/")[0] ?? "";
          const listRes = await fetchFn(
            `${baseUrl}/repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}`,
            { headers },
          );
          if (listRes.ok) {
            const openPrs = (await listRes.json()) as {
              number?: number;
              html_url?: string;
              state?: string;
            }[];
            const existingPr = openPrs[0];
            if (existingPr?.number) {
              return {
                repo,
                branch,
                baseBranch,
                committedFiles: 0,
                pullNumber: existingPr.number,
                url: existingPr.html_url,
                state: existingPr.state ?? "open",
                updated: true,
              };
            }
          }
        }
        if (!prRes.ok) {
          const errText = await prRes.text().catch(() => "");
          throw new Error(
            `GitHub createPullRequest failed (HTTP ${prRes.status}): ${errText.slice(0, 200)}`,
          );
        }
        const prData = (await prRes.json()) as {
          number?: number;
          html_url?: string;
          state?: string;
        };
        return {
          repo,
          branch,
          baseBranch,
          committedFiles: 0,
          pullNumber: prData.number,
          url: prData.html_url,
          state: prData.state ?? "open",
          updated: false,
        };
      },
    },
  ];
}

/**
 * Real Slack Web API connector tools plugged straight into `@horizon/proxy`.
 * Uses org bot token from host vault (`connector: "slack"`).
 */
export function createSlackConnectorTools(
  options?: ConnectorOptions,
): readonly RpcToolDefinition[] {
  const fetchFn = options?.fetchImpl ?? fetch;
  const baseUrl = (options?.apiBaseUrl ?? "https://slack.com/api").replace(/\/$/, "");

  return [
    {
      name: "slack.listChannels",
      connector: "slack",
      scope: "service",
      effect: "read",
      description: "List accessible Slack channels",
      inputSchema: "{ limit?: number }",
      async handler({ injectedSecret, args }) {
        const limit = clampInt(args.limit, 1, 100, 30);
        const res = await fetchFn(`${baseUrl}/conversations.list?limit=${limit}`, {
          headers: { authorization: `Bearer ${injectedSecret}` },
        });
        if (!res.ok) {
          throw new Error(`Slack listChannels failed (HTTP ${res.status})`);
        }
        const data = (await res.json()) as {
          ok?: boolean;
          error?: string;
          channels?: { id: string; name: string; is_private?: boolean }[];
        };
        if (!data.ok) {
          throw new Error(`Slack API error: ${data.error ?? "unknown"}`);
        }
        return {
          channels: (data.channels ?? []).map((c) => ({
            id: c.id,
            name: c.name,
            isPrivate: Boolean(c.is_private),
          })),
        };
      },
    },
    {
      name: "slack.readChannel",
      connector: "slack",
      scope: "service",
      effect: "read",
      description: "Read recent messages from a Slack channel",
      inputSchema: "{ channel: string, limit?: number }",
      async handler({ injectedSecret, args }) {
        const channel = typeof args.channel === "string" ? args.channel.trim() : "";
        if (!channel) {
          throw new Error("slack.readChannel requires channel");
        }
        const limit = clampInt(args.limit, 1, 100, 20);
        const res = await fetchFn(
          `${baseUrl}/conversations.history?channel=${encodeURIComponent(channel)}&limit=${limit}`,
          { headers: { authorization: `Bearer ${injectedSecret}` } },
        );
        if (!res.ok) {
          throw new Error(`Slack readChannel failed (HTTP ${res.status})`);
        }
        const data = (await res.json()) as {
          ok?: boolean;
          error?: string;
          messages?: { ts?: string; user?: string; text?: string }[];
        };
        if (!data.ok) {
          throw new Error(`Slack API error: ${data.error ?? "unknown"}`);
        }
        return {
          channel,
          messages: (data.messages ?? []).map((m) => ({
            ts: m.ts ?? "",
            user: m.user ?? "",
            text: m.text ?? "",
          })),
        };
      },
    },
    {
      name: "slack.postMessage",
      connector: "slack",
      scope: "service",
      effect: "write",
      description: "Post a message or threaded reply to a Slack channel",
      inputSchema: "{ channel: string, text: string, threadTs?: string }",
      async handler({ injectedSecret, args }) {
        const channel = typeof args.channel === "string" ? args.channel.trim() : "";
        const text = typeof args.text === "string" ? args.text.trim() : "";
        const threadTs = typeof args.threadTs === "string" ? args.threadTs : undefined;
        if (!channel || !text) {
          throw new Error("slack.postMessage requires channel and text");
        }
        const res = await fetchFn(`${baseUrl}/chat.postMessage`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${injectedSecret}`,
            "content-type": "application/json; charset=utf-8",
          },
          body: JSON.stringify({
            channel,
            text,
            ...(threadTs ? { thread_ts: threadTs } : {}),
          }),
        });
        if (!res.ok) {
          throw new Error(`Slack postMessage failed (HTTP ${res.status})`);
        }
        const data = (await res.json()) as {
          ok?: boolean;
          error?: string;
          ts?: string;
          channel?: string;
        };
        if (!data.ok) {
          throw new Error(`Slack API error: ${data.error ?? "unknown"}`);
        }
        return { ts: data.ts, channel: data.channel };
      },
    },
  ];
}

function requireRepo(raw: unknown): string {
  const repo = typeof raw === "string" ? raw.trim() : "";
  if (
    !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repo) ||
    repo.split("/").some((part) => part === "." || part === "..")
  ) {
    throw new Error('repo must be in "owner/name" format');
  }
  return repo;
}

function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
  const n = Number(raw);
  return Number.isInteger(n) ? Math.max(min, Math.min(max, n)) : fallback;
}
