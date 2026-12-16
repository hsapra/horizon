import { ArrowRight, BookOpen, Code2, GitPullRequest, type LucideIcon } from "lucide-react";
import { type ProviderLogoId, ProviderMark } from "../../components/ProviderLogo";

export interface ConnectedIntegration {
  readonly id: ProviderLogoId;
  readonly name: string;
  readonly account?: string;
}

type ChainBadge =
  | { readonly kind: "brand"; readonly logoId: ProviderLogoId; readonly label: string }
  | { readonly kind: "icon"; readonly icon: LucideIcon; readonly label: string };

interface Recipe {
  readonly goal: string;
  readonly description: string;
  readonly chain: readonly ChainBadge[];
}

function buildConnectedRecipes(connected: readonly ConnectedIntegration[]): readonly Recipe[] {
  const byId = new Map(connected.map((c) => [c.id, c]));
  const has = (id: ProviderLogoId) => byId.has(id);
  const ghAccount = byId.get("github")?.account;
  const ghScope = ghAccount
    ? `under @${ghAccount.replace(/^@/, "")}`
    : "in my connected GitHub account";
  const recipes: Recipe[] = [];

  if (has("github") && has("slack")) {
    recipes.push({
      goal: `Review open GitHub pull requests ${ghScope} and post a concise daily digest to Slack`,
      description:
        "Reads diffs and CI state in GitHub, then summarizes blockers for the team in Slack.",
      chain: [
        { kind: "brand", logoId: "github", label: "GitHub" },
        { kind: "brand", logoId: "slack", label: "Slack" },
      ],
    });
  }

  if (has("github")) {
    recipes.push(
      {
        goal: `Continuously audit repositories ${ghScope} for schema sprawl and tech debt, and open small cleanup PRs`,
        description:
          "Scans codebases with deterministic scripts, builds checks, and opens reviewable PRs.",
        chain: [
          { kind: "brand", logoId: "github", label: "GitHub" },
          { kind: "icon", icon: Code2, label: "$0 scripts" },
          { kind: "icon", icon: GitPullRequest, label: "Pull requests" },
        ],
      },
      {
        goal: `Triage open GitHub issues and review new pull requests ${ghScope}, asking in Inbox before external writes`,
        description:
          "Inspects incoming issues and diffs, drafts reviews, and learns from maintainer feedback.",
        chain: [
          { kind: "brand", logoId: "github", label: "GitHub" },
          { kind: "icon", icon: GitPullRequest, label: "PR review" },
          { kind: "icon", icon: BookOpen, label: "Org wiki" },
        ],
      },
    );
  }

  if (has("slack")) {
    recipes.push({
      goal: "Monitor connected Slack channels for recurring questions, draft answers from org-wiki, and record decisions",
      description:
        "Reads channel threads, drafts grounded replies, and keeps org memory up to date.",
      chain: [
        { kind: "brand", logoId: "slack", label: "Slack" },
        { kind: "icon", icon: BookOpen, label: "Org wiki" },
      ],
    });
  }

  if (has("teams")) {
    recipes.push({
      goal: "Post crew progress digests and guardrail approval requests into Microsoft Teams channels",
      description: "Keeps your team looped in on active goals and approvals directly inside Teams.",
      chain: [
        { kind: "brand", logoId: "teams", label: "Microsoft Teams" },
        { kind: "icon", icon: BookOpen, label: "Org wiki" },
      ],
    });
  }

  if (has("linear")) {
    recipes.push({
      goal: "Triage incoming Linear issues, check for duplicates, and keep sprint status accurate",
      description: "Labels new issues, summarizes missing context, and flags blocked tickets.",
      chain: [
        { kind: "brand", logoId: "linear", label: "Linear" },
        { kind: "icon", icon: Code2, label: "$0 scripts" },
      ],
    });
  }

  if (has("sentry")) {
    recipes.push({
      goal: "Watch Sentry for new production exceptions, correlate stack traces, and draft root-cause reports",
      description:
        "Groups noisy alerts, identifies regressions, and prepares actionable fix briefs.",
      chain: [
        { kind: "brand", logoId: "sentry", label: "Sentry" },
        ...(has("github")
          ? [{ kind: "brand" as const, logoId: "github" as const, label: "GitHub" }]
          : [{ kind: "icon" as const, icon: BookOpen, label: "Org wiki" }]),
      ],
    });
  }

  if (has("notion")) {
    recipes.push({
      goal: "Keep Notion engineering specs and team docs current based on recent changes and decisions",
      description: "Flags stale pages and drafts clean updates for owner approval in Inbox.",
      chain: [
        { kind: "brand", logoId: "notion", label: "Notion" },
        { kind: "icon", icon: BookOpen, label: "Org wiki" },
      ],
    });
  }

  if (has("stripe")) {
    recipes.push({
      goal: "Monitor Stripe subscriptions and failed invoices, flagging billing anomalies for review",
      description: "Catches failed payments and unusual spend drops before they become churn.",
      chain: [
        { kind: "brand", logoId: "stripe", label: "Stripe" },
        { kind: "icon", icon: Code2, label: "$0 scripts" },
      ],
    });
  }

  if (has("hubspot")) {
    recipes.push({
      goal: "Enrich, qualify, and draft follow-ups for new HubSpot inbound leads within guardrails",
      description: "Scores incoming leads deterministically and routes exceptions to Inbox.",
      chain: [
        { kind: "brand", logoId: "hubspot", label: "HubSpot" },
        { kind: "icon", icon: Code2, label: "$0 scripts" },
      ],
    });
  }

  for (const item of connected) {
    if (item.id === "mcp" && recipes.length < 4) {
      recipes.push({
        goal: `Automate recurring operational checks using the connected ${item.name} MCP server`,
        description: `Runs deterministic checks and bounded agent actions against ${item.name}.`,
        chain: [
          { kind: "brand", logoId: "mcp", label: item.name },
          { kind: "icon", icon: Code2, label: "$0 scripts" },
        ],
      });
    }
  }

  if (recipes.length === 0) {
    recipes.push(
      {
        goal: "Paste any GitHub repository URL to continuously audit code quality and maintain an action plan",
        description:
          "Reads the repo, writes reusable Python checks, and proposes concrete improvements.",
        chain: [
          { kind: "icon", icon: Code2, label: "$0 scripts" },
          { kind: "icon", icon: BookOpen, label: "Org wiki" },
        ],
      },
      {
        goal: "Maintain and synthesize team playbooks, policies, and recurring checklists in org-wiki",
        description:
          "Turns your feedback and Inbox resolutions into durable, versioned operating rules.",
        chain: [{ kind: "icon", icon: BookOpen, label: "Org wiki" }],
      },
    );
  }

  return recipes.slice(0, 4);
}

export function StarterRecipes({
  connected,
  onPick,
}: {
  readonly connected: readonly ConnectedIntegration[];
  readonly onPick: (goal: string) => void;
}) {
  const recipes = buildConnectedRecipes(connected);

  return (
    <div className="space-y-3">
      {connected.length > 0 ? (
        <p className="text-[12px] text-[var(--muted)]">
          Based on your connected tools:{" "}
          <span className="text-[var(--ink-secondary)]">
            {connected.map((c) => (c.account ? `${c.name} (${c.account})` : c.name)).join(", ")}
          </span>
        </p>
      ) : (
        <p className="text-[12px] text-[var(--muted)]">
          Describe any goal below, or connect GitHub, Slack, or MCP tools in Workspace settings to
          tailor starters.
        </p>
      )}
      <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {recipes.map((recipe) => (
          <li key={recipe.goal}>
            <button
              type="button"
              onClick={() => onPick(recipe.goal)}
              className="glass-panel group flex h-full w-full flex-col gap-2 rounded-[10px] border border-[var(--border-chrome)] p-3 text-left transition-[border-color,background-color] duration-150 hover:border-[var(--border-strong)] hover:bg-[var(--surface-panel-strong)]"
            >
              <span className="flex items-center gap-1" aria-hidden="true">
                {recipe.chain.map((step, i) => (
                  <span key={`${step.label}-${i}`} className="flex items-center gap-1">
                    <span
                      title={step.label}
                      className="flex h-6 w-6 items-center justify-center rounded-[6px] border border-[var(--border)] bg-[var(--bg)] text-[var(--ink-secondary)]"
                    >
                      {step.kind === "brand" ? (
                        <ProviderMark id={step.logoId} size={14} />
                      ) : (
                        <step.icon className="h-3.5 w-3.5" strokeWidth={1.75} />
                      )}
                    </span>
                    {i < recipe.chain.length - 1 ? (
                      <ArrowRight className="h-3 w-3 text-[var(--faint)]" />
                    ) : null}
                  </span>
                ))}
              </span>
              <span className="text-[13.5px] font-medium text-[var(--ink)]">{recipe.goal}</span>
              <span className="line-clamp-2 text-[12.5px] leading-[1.45] text-[var(--muted)]">
                {recipe.description}
              </span>
              <span className="mt-auto flex items-center justify-between border-t border-[var(--border)] pt-2 text-[12px]">
                <span className="text-[var(--muted)]">Draft with your model</span>
                <span className="inline-flex items-center gap-1 font-medium text-[var(--ink)]">
                  Start
                  <ArrowRight
                    aria-hidden="true"
                    className="h-3 w-3 transition-transform duration-150 group-hover:translate-x-0.5"
                  />
                </span>
              </span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
