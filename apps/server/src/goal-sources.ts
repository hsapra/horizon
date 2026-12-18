import type { GoalSample, GoalSource } from "@horizon/core";
import { createGitHubConnectorTools, readWorkflowRuns } from "@horizon/proxy";
import { GoalConflict, type GoalTool } from "@horizon/runtime";
import { evidenceReport } from "./evidence-report.js";
import { type ExecutorToolContext, executorGoalTools } from "./executor-tools.js";
import { roleFromLabel } from "./routes/org.js";
import { invokeLiveTool, resolveScopedConnectorSecret } from "./runner-connectors.js";

type SourceContext = ExecutorToolContext;

const duration = {
  label: "Run time",
  unit: "min",
  direction: "lower",
  aggregate: "median",
} as const;
const github = "github.actions.v2:";
const githubV1 = "github.actions.v1:";
const actions: GoalSource["metrics"] = {
  failureRate: { label: "Failed runs", unit: "%", direction: "lower", aggregate: "mean" },
  successRate: { label: "Successful runs", unit: "%", direction: "higher", aggregate: "mean" },
  cancellationRate: { label: "Cancelled runs", unit: "%", direction: "lower", aggregate: "mean" },
  medianMinutes: duration,
};

// Only explicit repository references extend the set of possible reads.
const repoName = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i;
function isRepo(value: string) {
  return repoName.test(value) && !value.endsWith("/.") && !value.endsWith("/..");
}

function checkOwner(ctx: SourceContext, owner: string) {
  const state = ctx.getState();
  const member = state.orgMembers.find((m) => m.id === owner);
  if (!member || roleFromLabel(member.role) === "member")
    throw new GoalConflict("Goal owner no longer has access.");
}

function missingGitHubError(isPrivate: boolean): GoalConflict {
  return new GoalConflict(
    isPrivate
      ? "Connect your GitHub account in Settings and retry."
      : "Connect the company GitHub account in Settings and retry.",
  );
}

export function goalSources(
  ctx: SourceContext,
  owner: string,
  context: string,
  isPrivate: boolean,
): GoalSource[] {
  checkOwner(ctx, owner);
  const choices: GoalSource[] = [];
  const repos = new Set<string>();
  const links = /(?:^|[\s<("'\x60])https:\/\/github\.com\/([^\s>)"'\x60]+)/gi;
  for (const [, path] of context.matchAll(links)) {
    const repo = path
      ?.replace(/[.,;!?]$/, "")
      .replace(/\/$/, "")
      .match(/^([^/]+\/[^/]+)(?:\/(?:actions|pull\/[1-9]\d*))?$/i)?.[1]
      ?.toLowerCase();
    if (repo && isRepo(repo)) repos.add(repo);
  }
  if (repos.size && !resolveScopedConnectorSecret(ctx.secretVault, "github", owner, isPrivate)) {
    throw missingGitHubError(isPrivate);
  }
  for (const repo of repos) {
    choices.push({
      id: github + repo,
      label: `GitHub Actions · ${repo} · All branches · Excludes skipped and action-required runs`,
      metrics: actions,
    });
  }
  return choices;
}

function authorize(ctx: SourceContext, owner: string, source: GoalSource, isPrivate: boolean) {
  checkOwner(ctx, owner);
  const prefix = [github, githubV1].find((id) => source.id.startsWith(id));
  const repo = prefix && source.id.slice(prefix.length);
  if (!repo || !isRepo(repo)) throw new GoalConflict("Unknown measurement source.");
  const token = resolveScopedConnectorSecret(ctx.secretVault, "github", owner, isPrivate);
  if (!token) throw missingGitHubError(isPrivate);
  return { repo, token, legacy: prefix === githubV1 };
}

export function checkGoalSource(
  ctx: SourceContext,
  owner: string,
  source: GoalSource | null,
  isPrivate: boolean,
): void {
  if (source) authorize(ctx, owner, source, isPrivate);
  else checkOwner(ctx, owner);
}

export async function readGoalEvidence(
  ctx: SourceContext,
  owner: string,
  source: GoalSource,
  isPrivate: boolean,
): Promise<readonly GoalSample[]> {
  const { repo, token, legacy } = authorize(ctx, owner, source, isPrivate);
  const samples: GoalSample[] = [];
  const runs = await readWorkflowRuns(repo, token, ctx.fetchImpl).catch(() => {
    throw new GoalConflict(
      "Could not verify GitHub Actions. Check the repository and your GitHub access.",
    );
  });
  for (const { id, attempt, workflow, conclusion, startedAt, updatedAt } of runs) {
    // Approved v1 windows counted these rows in every metric and the sample size.
    if (!legacy && (conclusion === "skipped" || conclusion === "action_required")) continue;
    samples.push({
      id: `${id}:${attempt}`,
      label: `#${id} · attempt ${attempt} · ${workflow ? `${workflow} · ` : ""}${conclusion}`,
      href: `https://github.com/${repo}/actions/runs/${id}/attempts/${attempt}`,
      at: updatedAt,
      values: {
        failureRate: ["failure", "timed_out", "startup_failure"].includes(conclusion) ? 100 : 0,
        successRate: conclusion === "success" ? 100 : 0,
        cancellationRate: conclusion === "cancelled" ? 100 : 0,
        medianMinutes: (updatedAt - startedAt) / 60_000,
      },
    });
  }
  return samples.sort((a, b) => b.at - a.at).slice(0, 50);
}

// Only the selected source's read surface is eligible for approval. Never pass
// a model-supplied repository, user or connector token to a handler.
export function goalTools(
  ctx: SourceContext,
  owner: string,
  source: GoalSource,
  isPrivate: boolean,
): GoalTool[] {
  const access = authorize(ctx, owner, source, isPrivate);
  const tools: GoalTool[] = createGitHubConnectorTools({
    fetchImpl: (url, init) =>
      ctx.fetchImpl(url, { ...init, redirect: "error", signal: AbortSignal.timeout(15000) }),
  })
    .filter(
      (def) =>
        def.effect === "read" &&
        ["github.listIssues", "github.listPullRequests"].includes(def.name),
    )
    .map((def) => {
      // Preserve an approved service tool grant when a shared goal becomes private in place.
      const pinnedScope = source.tools?.find((t) => t.tool === def.name)?.scope;
      return {
        name: def.name,
        effect: def.effect,
        scope: isPrivate ? (pinnedScope ?? "personal") : "service",
        description: `${def.description} · ${access.repo}`,
        inputSchema: '{state: "open" | "closed" | "all"}',
        validate: (args) =>
          Object.keys(args).length === 1 &&
          ["open", "closed", "all"].some((state) => args.state === state),
        async execute({ state }, operationId) {
          const { repo } = authorize(ctx, owner, source, isPrivate);
          const response = await invokeLiveTool({
            def,
            crewId: source.id,
            runId: operationId,
            userId: owner,
            isPrivate,
            secretVault: ctx.secretVault,
            nowSec: Math.floor(Date.now() / 1000),
            args: { repo, state, limit: 10 },
          });
          if (!response.ok) throw new Error("Connector unavailable.");
          return response.result;
        },
      };
    });
  tools.push(...executorGoalTools(ctx, owner, isPrivate));
  const image = process.env.HORIZON_REPORT_IMAGE;
  if (image && /^sha256:[a-f0-9]{64}$/.test(image)) tools.push(evidenceReport(source, image));
  return tools;
}
