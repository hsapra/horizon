import { createHash } from "node:crypto";
import type { Crew, GoalSample, GoalSource } from "@horizon/core";
import { readWorkflowRuns } from "@horizon/proxy";
import { GoalConflict } from "@horizon/runtime";
import type { RouteContext } from "./routes/context.js";
import { roleFromLabel } from "./routes/org.js";
import { resolveScopedConnectorSecret } from "./runner-connectors.js";

type SourceContext = Pick<RouteContext, "getState" | "daemon" | "secretVault" | "fetchImpl">;

const duration = {
  label: "Run time",
  unit: "min",
  direction: "lower",
  aggregate: "median",
} as const;
const sessions = "horizon.sessions.v1:";
const sessionMetrics: GoalSource["metrics"] = {
  meanTurns: {
    label: "Recorded model turns per session",
    unit: "turns",
    direction: "lower",
    aggregate: "mean",
  },
  meanCostUsd: {
    label: "Recorded model cost per session",
    unit: "USD",
    direction: "lower",
    aggregate: "mean",
  },
  medianMinutes: duration,
};
const github = "github.actions.v1:";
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

function ownedCrews(ctx: SourceContext, owner: string) {
  const state = ctx.getState();
  const member = state.orgMembers.find((m) => m.id === owner);
  if (!member || roleFromLabel(member.role) === "member")
    throw new GoalConflict("Goal owner no longer has access.");
  return state.crews.filter((crew) => crew.ownerId === owner);
}

// A transfer must not feed another crew's history into an approved investigation.
function sessionScope(owner: string, crews: readonly Crew[]) {
  const ids = crews.map((crew) => crew.id).sort();
  return (
    sessions +
    createHash("sha256")
      .update(JSON.stringify([owner, ids]))
      .digest("hex")
  );
}

export function goalSources(ctx: SourceContext, owner: string, context: string): GoalSource[] {
  const crews = ownedCrews(ctx, owner);
  const choices: GoalSource[] = [];
  if (crews.length) {
    choices.push({
      id: sessionScope(owner, crews),
      label: `Horizon · Completed service sessions · ${crews.length} owned ${crews.length === 1 ? "crew" : "crews"} at discovery`,
      metrics: sessionMetrics,
    });
  }
  const repos = new Set<string>();
  const links = /(?:^|[\s<("'\x60])https:\/\/github\.com\/([^\s>)"'\x60]+)/gi;
  for (const [, path] of context.matchAll(links)) {
    const repo = path
      ?.replace(/[.,;!?]$/, "")
      .replace(/\/$/, "")
      .toLowerCase();
    if (repo && isRepo(repo)) repos.add(repo);
  }
  if (repos.size && !resolveScopedConnectorSecret(ctx.secretVault, "github", owner)) {
    if (!choices.length)
      throw new GoalConflict("Connect your GitHub account in Settings and retry.");
    return choices;
  }
  for (const repo of repos) {
    choices.push({
      id: github + repo,
      label: `GitHub Actions · ${repo} · All branches`,
      metrics: actions,
    });
  }
  return choices;
}

function authorize(ctx: SourceContext, owner: string, source: GoalSource) {
  const crews = ownedCrews(ctx, owner);
  if (source.id.startsWith(sessions)) {
    if (!crews.length || sessionScope(owner, crews) !== source.id)
      throw new GoalConflict("Crew ownership changed. Review the scope in a new goal.");
    return { crews };
  }
  const repo = source.id.slice(github.length);
  if (!source.id.startsWith(github) || !isRepo(repo))
    throw new GoalConflict("Unknown measurement source.");
  const token = resolveScopedConnectorSecret(ctx.secretVault, "github", owner);
  if (!token) throw new GoalConflict("Connect your GitHub account in Settings and retry.");
  return { repo, token };
}

export function checkGoalSource(
  ctx: SourceContext,
  owner: string,
  source: GoalSource | null,
): void {
  if (source) authorize(ctx, owner, source);
  else ownedCrews(ctx, owner);
}

export async function readGoalEvidence(
  ctx: SourceContext,
  owner: string,
  source: GoalSource,
): Promise<readonly GoalSample[]> {
  const access = authorize(ctx, owner, source);
  const samples: GoalSample[] = [];
  if (access.crews) {
    for (const crew of access.crews) {
      const running = ctx.daemon.getLiveRunSnapshot(crew.id)?.runId;
      for (const session of ctx.daemon.listSessions(crew.id)) {
        if (
          session.crewId !== crew.id ||
          session.mode !== "live" ||
          session.fork ||
          session.scope !== "service" ||
          session.sessionId === running ||
          session.events.some((e) => "scope" in e && e.scope !== "service")
        )
          continue;
        const end = session.events.at(-1);
        if (end?.kind !== "decision") continue;
        const turns = session.events.filter((e) => e.kind === "llm_turn");
        if (
          typeof session.sessionId !== "string" ||
          !session.sessionId ||
          !Number.isSafeInteger(session.startedAtMs) ||
          !Number.isSafeInteger(end.atMs) ||
          end.atMs < session.startedAtMs ||
          turns.some((turn) => !Number.isFinite(turn.costUsd) || turn.costUsd < 0)
        )
          throw new GoalConflict("Invalid recorded session usage or duration.");
        samples.push({
          id: `${crew.id}:${session.sessionId}`,
          label: `${crew.name.slice(0, 80)} · ${session.sessionId}`,
          at: end.atMs,
          values: {
            meanTurns: turns.length,
            meanCostUsd: turns.reduce((sum, turn) => sum + turn.costUsd, 0),
            medianMinutes: (end.atMs - session.startedAtMs) / 60_000,
          },
        });
      }
    }
  } else {
    const { repo, token } = access;
    const runs = await readWorkflowRuns(repo, token, ctx.fetchImpl).catch(() => {
      throw new GoalConflict(
        "Could not verify GitHub Actions. Check the repository and your GitHub access.",
      );
    });
    for (const { id, attempt, workflow, conclusion, startedAt, updatedAt } of runs) {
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
  }
  return samples.sort((a, b) => b.at - a.at).slice(0, 50);
}
