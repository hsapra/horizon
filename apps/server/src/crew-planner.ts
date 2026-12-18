import {
  type AgentTier,
  type CrewDomain,
  type CrewPlan,
  type FleetProgramTrigger,
  type OrgMember,
  type PersistentAgentMode,
  type PlanAgent,
  addPlanChannel,
  addPlanGuardrail,
  draftCrewPlan,
  extractChannels,
  extractDailyBudgetUsd,
  formatTriggerPlainEnglish,
  normalizeChannelList,
  normalizeCollaboratorIds,
  normalizeTrigger,
  normalizeTriggerList,
  setPlanOwner,
} from "@horizon/core";
import { type OrgModelConfig, invokeOrgModel, resolveFleetModels } from "./llm-adapter.js";

const VALID_DOMAINS: readonly CrewDomain[] = [
  "revenue",
  "account-management",
  "recruiting",
  "procurement",
  "risk",
];

function defaultHostTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export interface PlanCrewResult {
  readonly plan: CrewPlan;
  readonly source: "llm" | "fallback";
}

interface GitHubRef {
  readonly owner: string;
  readonly repo: string;
  readonly prNumber?: number;
}

function extractGitHubRefs(text: string): readonly GitHubRef[] {
  const refs: GitHubRef[] = [];
  const seen = new Set<string>();
  const re = /github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:\/pull\/(\d+))?/gi;
  for (const match of text.matchAll(re)) {
    const owner = match[1];
    const repo = match[2]?.replace(/\.git$/, "");
    const prNumber = match[3] ? Number(match[3]) : undefined;
    if (!owner || !repo) {
      continue;
    }
    const key = `${owner}/${repo}#${prNumber ?? ""}`.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    refs.push({ owner, repo, ...(prNumber ? { prNumber } : {}) });
    if (refs.length >= 2) {
      break;
    }
  }
  return refs;
}

async function fetchGitHubContext(
  refs: readonly GitHubRef[],
  fetchImpl: typeof fetch,
  githubToken?: string,
): Promise<{ readonly summary: string; readonly sources: readonly string[] }> {
  if (refs.length === 0) {
    return { summary: "", sources: [] };
  }
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "user-agent": "horizon-control-plane",
    ...(githubToken ? { authorization: `Bearer ${githubToken}` } : {}),
  };
  const blocks: string[] = [];
  const sources: string[] = [];
  for (const ref of refs) {
    const slug = `${ref.owner}/${ref.repo}`;
    try {
      const repoRes = await fetchImpl(`https://api.github.com/repos/${slug}`, {
        headers,
        signal: AbortSignal.timeout(6_000),
      });
      if (!repoRes.ok) {
        continue;
      }
      const repoData = (await repoRes.json()) as {
        description?: string;
        language?: string;
        default_branch?: string;
      };
      sources.push(`github.com/${slug}`);
      const parts = [
        `Repository: ${slug}`,
        repoData.description ? `Description: ${repoData.description}` : "",
        repoData.language ? `Primary language: ${repoData.language}` : "",
      ].filter(Boolean);

      const [readmeRes, treeRes, prRes] = await Promise.all([
        fetchImpl(`https://api.github.com/repos/${slug}/readme`, {
          headers,
          signal: AbortSignal.timeout(6_000),
        }).catch(() => null),
        fetchImpl(`https://api.github.com/repos/${slug}/contents`, {
          headers,
          signal: AbortSignal.timeout(6_000),
        }).catch(() => null),
        ref.prNumber
          ? fetchImpl(`https://api.github.com/repos/${slug}/pulls/${ref.prNumber}`, {
              headers,
              signal: AbortSignal.timeout(6_000),
            }).catch(() => null)
          : Promise.resolve(null),
      ]);

      if (treeRes?.ok) {
        const entries = (await treeRes.json()) as { name?: string; type?: string }[];
        if (Array.isArray(entries)) {
          const names = entries
            .slice(0, 20)
            .map((e) => `${e.name ?? ""}${e.type === "dir" ? "/" : ""}`)
            .filter(Boolean);
          if (names.length > 0) {
            parts.push(`Top-level files: ${names.join(", ")}`);
          }
        }
      }
      if (readmeRes?.ok) {
        const readme = (await readmeRes.json()) as { content?: string; encoding?: string };
        if (readme.content && readme.encoding === "base64") {
          const text = Buffer.from(readme.content, "base64")
            .toString("utf8")
            .trim()
            .slice(0, 1_800);
          if (text) {
            parts.push(`README excerpt:\n${text}`);
          }
        }
      }
      if (prRes?.ok) {
        const pr = (await prRes.json()) as { title?: string; body?: string; state?: string };
        parts.push(
          `PR #${ref.prNumber} (${pr.state ?? "open"}): ${pr.title ?? ""}\n${(pr.body ?? "").slice(0, 1_000)}`,
        );
      }
      blocks.push(parts.join("\n"));
    } catch {
      // Ignore network/timeout errors and fall through cleanly.
    }
  }
  return { summary: blocks.join("\n\n---\n\n"), sources };
}

function asNonEmptyString(val: unknown): string | null {
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : null;
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced?.[1] ?? raw;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(candidate.slice(start, end + 1));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function normalizePlan(
  raw: Record<string, unknown>,
  goal: string,
  realSources: readonly string[],
): CrewPlan | null {
  const fallback = draftCrewPlan(goal);
  const name = asNonEmptyString(raw.name);
  if (!name) {
    return null;
  }
  const domain = VALID_DOMAINS.includes(raw.domain as CrewDomain)
    ? (raw.domain as CrewDomain)
    : fallback.domain;

  const rawKpis = Array.isArray(raw.kpis) ? raw.kpis : [];
  const kpis = rawKpis
    .flatMap((k) => {
      if (!k || typeof k !== "object") {
        return [];
      }
      const rec = k as Record<string, unknown>;
      const label = asNonEmptyString(rec.label);
      const target = asNonEmptyString(rec.target);
      return label && target ? [{ label, target }] : [];
    })
    .slice(0, 3);

  const rawSources = Array.isArray(raw.sources)
    ? raw.sources
        .map(asNonEmptyString)
        .filter((s): s is string => s !== null)
        .slice(0, 3)
    : [];

  const normalizedTrigger = normalizeTrigger(raw.trigger);
  const normalizedTriggers = normalizeTriggerList(raw.triggers);
  const effectiveTrigger: FleetProgramTrigger =
    normalizedTrigger ?? normalizedTriggers[0] ?? fallback.trigger;
  const triggerWithLabel: FleetProgramTrigger = {
    ...effectiveTrigger,
    label: effectiveTrigger.label ?? formatTriggerPlainEnglish(effectiveTrigger),
  };
  const effectiveTriggers: readonly FleetProgramTrigger[] =
    normalizedTriggers.length > 0
      ? normalizedTriggers.map((t) => ({ ...t, label: t.label ?? formatTriggerPlainEnglish(t) }))
      : [triggerWithLabel];

  const rawScripts = Array.isArray(raw.scripts) ? raw.scripts : [];
  const scripts = rawScripts.flatMap((s) => {
    if (!s || typeof s !== "object") {
      return [];
    }
    const rec = s as Record<string, unknown>;
    const path = asNonEmptyString(rec.path);
    const does = asNonEmptyString(rec.does);
    return path && does ? [{ path, does }] : [];
  });

  const validModes = new Set<PersistentAgentMode>(["read_only", "coder", "verify", "coordinator"]);
  const validTiers = new Set<AgentTier>(["lead", "specialist", "fast"]);
  const rawAgents = Array.isArray(raw.agents) ? raw.agents : [];
  const agents: PlanAgent[] = rawAgents.flatMap((a) => {
    if (!a || typeof a !== "object") {
      return [];
    }
    const rec = a as Record<string, unknown>;
    const agentName = asNonEmptyString(rec.name);
    const role = asNonEmptyString(rec.role);
    if (!agentName || !role) {
      return [];
    }
    const id = asNonEmptyString(rec.id) ?? undefined;
    const mode =
      typeof rec.mode === "string" && validModes.has(rec.mode as PersistentAgentMode)
        ? (rec.mode as PersistentAgentMode)
        : undefined;
    const tier =
      typeof rec.tier === "string" && validTiers.has(rec.tier as AgentTier)
        ? (rec.tier as AgentTier)
        : undefined;
    const prompt = asNonEmptyString(rec.prompt) ?? undefined;
    const allowedTools = Array.isArray(rec.allowedTools)
      ? rec.allowedTools
          .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
          .map((t) => t.trim())
      : undefined;
    return [
      {
        ...(id ? { id } : {}),
        name: agentName,
        role,
        ...(mode ? { mode } : {}),
        ...(tier ? { tier } : {}),
        ...(prompt ? { prompt } : {}),
        ...(allowedTools && allowedTools.length > 0 ? { allowedTools } : {}),
      },
    ];
  });

  const rawGuardrails = Array.isArray(raw.guardrails)
    ? raw.guardrails
        .map(asNonEmptyString)
        .filter((g): g is string => g !== null)
        .slice(0, 5)
    : [];

  const rawScenarios = Array.isArray(raw.scenarios) ? raw.scenarios : [];
  const scenarios = rawScenarios
    .flatMap((s, i) => {
      if (!s || typeof s !== "object") {
        return [];
      }
      const rec = s as Record<string, unknown>;
      const account = asNonEmptyString(rec.account);
      const situation = asNonEmptyString(rec.situation);
      const action = asNonEmptyString(rec.action);
      const copy = asNonEmptyString(rec.copy);
      return account && situation && action && copy
        ? [{ id: `sc-${i + 1}`, account, situation, action, copy, status: "pending" as const }]
        : [];
    })
    .slice(0, 2);

  const parsedBudget =
    typeof raw.dailyBudgetUsd === "number" &&
    Number.isFinite(raw.dailyBudgetUsd) &&
    raw.dailyBudgetUsd > 0
      ? raw.dailyBudgetUsd
      : extractDailyBudgetUsd(goal);

  const goalSummary = asNonEmptyString(raw.goalSummary) ?? goal;

  const effectiveSources =
    realSources.length > 0
      ? realSources.slice(0, 3)
      : rawSources.length > 0
        ? rawSources
        : fallback.sources;

  return {
    name: name.slice(0, 48),
    domain,
    goal: goalSummary,
    kpis: kpis.length > 0 ? kpis : fallback.kpis,
    sources: effectiveSources,
    trigger: triggerWithLabel,
    ...(effectiveTriggers.length > 0 ? { triggers: effectiveTriggers } : {}),
    scripts: scripts.length > 0 ? scripts : fallback.scripts,
    agents: agents.length > 0 ? agents : fallback.agents,
    guardrails:
      rawGuardrails.length > 0
        ? rawGuardrails.map((text, i) => ({
            id: `g-${i + 1}`,
            text,
            enabled: true,
            origin: "suggested" as const,
          }))
        : fallback.guardrails,
    scenarios: scenarios.length > 0 ? scenarios : fallback.scenarios,
    ...(parsedBudget !== undefined ? { dailyBudgetUsd: parsedBudget } : {}),
  };
}

/**
 * Synthesizes a tailored `CrewPlan` from a plain-English goal using the org's
 * configured live model (Anthropic CLI / Ollama), falling back cleanly to the
 * deterministic core planner when running offline or in unit tests.
 */
export async function planCrewWithModel(
  goalText: string,
  orgModel: OrgModelConfig,
  options?: {
    readonly orgName?: string;
    readonly timezone?: string;
    readonly connectedConnectors?: readonly string[];
    readonly githubToken?: string;
    readonly fetchImpl?: typeof fetch;
    readonly allowLiveCli?: boolean;
    readonly onProgress?: (message: string) => void | Promise<void>;
  },
): Promise<PlanCrewResult> {
  const goal = goalText.trim();
  const fallback = draftCrewPlan(goal);
  if (!options?.allowLiveCli && orgModel.mode === "cli") {
    return { plan: fallback, source: "fallback" };
  }

  const fetchImpl = options?.fetchImpl ?? fetch;
  const ghRefs = extractGitHubRefs(goal);
  if (ghRefs.length > 0) {
    await options?.onProgress?.(
      `Inspecting ${ghRefs.map((r) => `${r.owner}/${r.repo}`).join(", ")}…`,
    );
  }
  const ghContext = await fetchGitHubContext(ghRefs, fetchImpl, options?.githubToken);
  if (ghContext.sources.length > 0) {
    await options?.onProgress?.(`Loaded ${ghContext.sources.join(", ")}`);
  }
  const connected = options?.connectedConnectors ?? [];
  const realSources = [
    ...ghContext.sources,
    ...connected.map((c) => `${c} connector`),
    "org-wiki playbooks",
  ].slice(0, 3);

  const modelLabel = orgModel.model ?? orgModel.provider;
  const effortSuffix = orgModel.reasoningEffort ? ` (${orgModel.reasoningEffort})` : "";
  await options?.onProgress?.(`Thinking with ${modelLabel}${effortSuffix}…`);

  const res = await invokeOrgModel(
    orgModel,
    {
      model: orgModel.model ?? "sonnet",
      estimatedMaxCostUsd: 0.06,
      messages: [
        {
          role: "user",
          content: [
            `Organization: ${options?.orgName || "Horizon Org"}`,
            `Default IANA timezone: ${options?.timezone || defaultHostTimezone()}`,
            `Connected integrations: ${connected.length > 0 ? connected.join(", ") : "None connected yet (workspace files + org-wiki only)"}`,
            `User goal brief: ${goal}`,
            ...(ghContext.summary
              ? [
                  "",
                  "Live GitHub repository context fetched from the URL in the user's goal:",
                  ghContext.summary,
                  "",
                ]
              : []),
            "IMPORTANT: Ground every field strictly in the user's goal, the fetched repository context above (if present), and the connected integrations listed above. NEVER invent disconnected systems (such as CRM, HubSpot, Salesforce, Team calendar, or made-up companies like Acme Logistics).",
            "Synthesize a concrete, domain-accurate Horizon CrewPlan as ONE JSON object (no markdown prose outside JSON) with these exact keys:",
            '- "name": short clean crew name (2-5 words, NOT the raw prompt)',
            '- "goalSummary": 1 concise, plain-English sentence describing what this crew owns and achieves (strip raw guardrail/budget commands since those live in guardrails/dailyBudgetUsd)',
            '- "domain": one of "revenue" | "account-management" | "recruiting" | "procurement" | "risk" (use "risk" for security/engineering/incident triage)',
            '- "kpis": array of 2-3 objects { "label": string, "target": string } matching the exact targets requested (e.g. "< 20m", "≥ 95%", "≥ 80%")',
            '- "sources": array of 1-3 real context sources actually connected or referenced above',
            '- "trigger": typed trigger object (ONE of two kinds):',
            '  * Event: { "kind": "event", "source": "github"|"slack"|"linear"|"gmail"|"webhook"|..., "topic": string, "entityKey"?: string, "filter"?: object, "debounceSec"?: number, "label": "short plain-English trigger description" }',
            '  * Schedule: { "kind": "schedule", "cron": "5-field cron e.g. 0 9 * * 1", "tz": "<IANA timezone>", "missedPolicy"?: "run_once"|"skip", "label": "plain English e.g. Mondays at 9:00 AM PT" } OR { "kind": "schedule", "every": seconds, "window"?: { "startHour": 9, "endHour": 17, "days": [1,2,3,4,5], "tz": "<IANA tz>" }, "label": "Every 4 hours" } OR { "kind": "schedule", "after": seconds, "label": "..." }',
            '  Translate any natural-language cadence (like "every Monday morning" -> cron "0 9 * * 1" with the user\'s IANA timezone) into a typed schedule object. NEVER leave raw cron strings in `label`.',
            '- "triggers": optional array of all typed triggers/routines if the crew has more than one (same schema as `trigger`)',
            '- "scripts": array of reusable deterministic software modules this crew will build & maintain under software/ ({ "path": "software/...", "does": "short 6-10 word description" }) — include as many or as few as the goal genuinely warrants',
            '- "agents": array of persistent fleet agents forming this crew\'s starting topology ({ "name": string, "role": "short 6-10 word description", "mode": "read_only" | "coder" | "verify" | "coordinator", "tier": "lead" | "specialist" | "fast", "prompt": "1-2 crisp sentences of operating focus" }) — design the exact persistent fleet this goal naturally requires (never pad with filler roles and never artificially shrink a complex multi-stream fleet; Meta-Loops evolve the fleet structure over time from live traces)',
            '- "guardrails": array of 2-3 short, plain-English guardrails honoring every constraint the user asked for',
            '- "scenarios": array of 2 concise, plain-English dry-run checks { "account": "4-7 word situation title (never just the repo name)", "situation": "1 plain-English sentence: what happened", "action": "1 plain-English sentence: what the crew will do (NO internal filenames or sub-agent names)", "copy": "1-2 sentence example message/PR comment it would post" } grounded in THIS exact repo/goal',
            '- "dailyBudgetUsd": number if the user mentioned a daily spend cap (e.g. 15)',
          ].join("\n"),
        },
      ],
    },
    {
      ...(options?.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      allowLiveCli: options?.allowLiveCli ?? false,
    },
  );

  await options?.onProgress?.("Finalizing plan & guardrails…");
  const json = extractJsonObject(res.content);
  const normalized = json ? normalizePlan(json, goal, realSources) : null;
  return normalized ? { plan: normalized, source: "llm" } : { plan: fallback, source: "fallback" };
}

export interface RefineCrewPlanResult {
  readonly plan: CrewPlan;
  readonly reply: string;
  readonly source: "llm" | "fallback";
}

function applyOfflinePlanFallback(plan: CrewPlan, message: string): RefineCrewPlanResult {
  let next = plan;
  const extractedChannels = extractChannels(message);
  for (const ch of extractedChannels) {
    next = addPlanChannel(next, ch);
  }
  const withRule = addPlanGuardrail(next, message);
  if (withRule !== next) {
    return {
      plan: withRule,
      reply:
        "Added to guardrails (connect a live model for full natural-language charter editing).",
      source: "fallback",
    };
  }
  if (next !== plan) {
    return {
      plan: next,
      reply: `Updated channels: ${extractedChannels.join(", ")}.`,
      source: "fallback",
    };
  }
  return { plan, reply: "Charter is already up to date with that.", source: "fallback" };
}

/**
 * Semantically refines an existing `CrewPlan` charter from a plain-English follow-up message using
 * the org's configured LLM — zero English intent/verb/negation regexes. Validates owner &
 * collaborator IDs strictly against the org's real member roster.
 */
export async function refineCrewPlanWithModel(
  plan: CrewPlan,
  message: string,
  orgModel: OrgModelConfig,
  options?: {
    readonly members?: readonly OrgMember[];
    readonly slackChannels?: readonly string[];
    readonly timezone?: string;
    readonly apiKey?: string;
    readonly fetchImpl?: typeof fetch;
    readonly allowLiveCli?: boolean;
  },
): Promise<RefineCrewPlanResult> {
  const cleanMsg = message.trim();
  if (!cleanMsg) {
    return { plan, reply: "No changes requested.", source: "fallback" };
  }
  const canUseLiveModel =
    Boolean(options?.allowLiveCli) || (orgModel.mode === "api_key" && Boolean(options?.apiKey));
  if (!canUseLiveModel) {
    return applyOfflinePlanFallback(plan, cleanMsg);
  }

  const members = options?.members ?? [];
  const validMemberIds = new Set(members.map((m) => m.id));
  const model = resolveFleetModels(orgModel, plan.modelTier ?? "balanced").specialist;
  const refineModelCfg: OrgModelConfig = { ...orgModel, reasoningEffort: "low" };

  try {
    const res = await invokeOrgModel(
      refineModelCfg,
      {
        model,
        estimatedMaxCostUsd: 0.03,
        messages: [
          {
            role: "system",
            content: [
              "You refine a Horizon Crew Charter from a teammate's natural-language edit request.",
              "Understand the user's intent semantically (changing role/name, assigning/changing owner, adding/removing collaborators, adding/removing #channels, changing schedule/triggers, adding/editing/removing key results or guardrails, or adjusting daily budget).",
              "Return strictly ONE JSON object (no prose outside JSON) with ONLY the fields that should change, plus a concise 1-sentence `reply`:",
              '{ "name"?: string, "goal"?: string, "ownerId"?: string, "collaboratorIds"?: string[], "channels"?: string[], "trigger"?: { "kind": "event", "source": string, "topic": string, "entityKey"?: string, "filter"?: object, "label"?: string } | { "kind": "schedule", "cron": string, "tz": string, "label"?: string } | { "kind": "schedule", "every": number, "label"?: string }, "triggers"?: [...], "kpis"?: [{"label": string, "target": string}], "guardrails"?: [{"text": string, "enabled": boolean}], "dailyBudgetUsd"?: number, "reply": string }',
              "Rules:",
              `- Default IANA timezone when converting natural-language schedules (e.g. "every Monday morning" -> cron "0 9 * * 1") is "${options?.timezone || defaultHostTimezone()}".`,
              "- Only use `ownerId` and `collaboratorIds` values from the provided Org Members list.",
              "- When modifying `collaboratorIds`, `channels`, `kpis`, or `guardrails`, return the complete updated array for that field (preserving existing untouched entries).",
              "- Never invent fake member IDs or disconnected channels not asked for by the user.",
            ].join("\n"),
          },
          {
            role: "user",
            content: [
              "Current Charter JSON:",
              JSON.stringify(
                {
                  name: plan.name,
                  goal: plan.goal,
                  ownerId: plan.ownerId,
                  collaboratorIds: plan.collaboratorIds ?? [],
                  channels: plan.channels ?? [],
                  trigger: plan.trigger,
                  ...(plan.triggers ? { triggers: plan.triggers } : {}),
                  kpis: plan.kpis,
                  guardrails: plan.guardrails.map((g) => ({ text: g.text, enabled: g.enabled })),
                  dailyBudgetUsd: plan.dailyBudgetUsd,
                },
                null,
                2,
              ),
              "",
              "Org Members (id | name | team | role):",
              ...(members.length > 0
                ? members.map((m) => `- ${m.id} | ${m.name} | ${m.team} | ${m.role}`)
                : ["- None"]),
              ...(options?.slackChannels && options.slackChannels.length > 0
                ? ["", `Connected Slack channels: ${options.slackChannels.slice(0, 25).join(", ")}`]
                : []),
              "",
              `User refinement request: ${cleanMsg}`,
            ].join("\n"),
          },
        ],
      },
      {
        ...(options?.apiKey ? { apiKey: options.apiKey } : {}),
        ...(options?.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        allowLiveCli: options?.allowLiveCli ?? false,
        modelOverride: model,
      },
    );

    const parsed = extractJsonObject(res.content);
    if (!parsed) {
      return applyOfflinePlanFallback(plan, cleanMsg);
    }

    let next: CrewPlan = plan;
    if (typeof parsed.name === "string" && parsed.name.trim()) {
      next = { ...next, name: parsed.name.trim().slice(0, 80) };
    }
    if (typeof parsed.goal === "string" && parsed.goal.trim()) {
      next = { ...next, goal: parsed.goal.trim().slice(0, 400) };
    }
    if (
      typeof parsed.ownerId === "string" &&
      parsed.ownerId.trim() &&
      (validMemberIds.size === 0 || validMemberIds.has(parsed.ownerId.trim()))
    ) {
      next = setPlanOwner(next, parsed.ownerId.trim());
    }
    if (Array.isArray(parsed.collaboratorIds)) {
      const ids = parsed.collaboratorIds
        .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        .map((v) => v.trim())
        .filter((id) => validMemberIds.size === 0 || validMemberIds.has(id));
      next = {
        ...next,
        collaboratorIds: normalizeCollaboratorIds(ids, next.ownerId),
      };
    }
    if (Array.isArray(parsed.channels)) {
      const rawCh = parsed.channels.filter(
        (v): v is string => typeof v === "string" && v.trim().length > 0,
      );
      next = {
        ...next,
        channels: normalizeChannelList(rawCh),
      };
    }
    if (Array.isArray(parsed.kpis)) {
      const nextKpis = parsed.kpis
        .filter(
          (k): k is Record<string, unknown> =>
            typeof k === "object" && k !== null && !Array.isArray(k),
        )
        .map((k) => ({
          label: typeof k.label === "string" ? k.label.trim() : "",
          target: typeof k.target === "string" && k.target.trim() ? k.target.trim() : "Tracked",
        }))
        .filter((k) => k.label.length > 0)
        .slice(0, 8);
      if (nextKpis.length > 0) {
        next = { ...next, kpis: nextKpis };
      }
    }
    if (Array.isArray(parsed.guardrails)) {
      const existingByText = new Map(
        plan.guardrails.map((g) => [g.text.trim().toLowerCase(), g] as const),
      );
      const nextGuardrails = parsed.guardrails
        .filter(
          (g): g is Record<string, unknown> =>
            typeof g === "object" && g !== null && !Array.isArray(g),
        )
        .map((g, idx) => {
          const text = typeof g.text === "string" ? g.text.trim() : "";
          const enabled = typeof g.enabled === "boolean" ? g.enabled : true;
          const prev = existingByText.get(text.toLowerCase());
          return {
            id: prev?.id ?? `g-ref-${idx + 1}`,
            text,
            enabled,
            origin: prev?.origin ?? ("user" as const),
          };
        })
        .filter((g) => g.text.length > 0)
        .slice(0, 12);
      next = { ...next, guardrails: nextGuardrails };
    }
    if (parsed.trigger !== undefined) {
      const nextTrig = normalizeTrigger(parsed.trigger);
      if (nextTrig) {
        const labeled: FleetProgramTrigger = {
          ...nextTrig,
          label: nextTrig.label ?? formatTriggerPlainEnglish(nextTrig),
        };
        next = {
          ...next,
          trigger: labeled,
          triggers: [labeled, ...(next.triggers?.slice(1) ?? [])],
        };
      }
    }
    if (Array.isArray(parsed.triggers)) {
      const nextList = normalizeTriggerList(parsed.triggers).map((t) => ({
        ...t,
        label: t.label ?? formatTriggerPlainEnglish(t),
      }));
      if (nextList.length > 0 && nextList[0]) {
        next = {
          ...next,
          trigger: nextList[0],
          triggers: nextList,
        };
      }
    }
    if (
      typeof parsed.dailyBudgetUsd === "number" &&
      Number.isFinite(parsed.dailyBudgetUsd) &&
      parsed.dailyBudgetUsd >= 0
    ) {
      next = { ...next, dailyBudgetUsd: parsed.dailyBudgetUsd };
    }

    const reply =
      typeof parsed.reply === "string" && parsed.reply.trim()
        ? parsed.reply.trim()
        : "Updated the crew charter.";
    return { plan: next, reply, source: "llm" };
  } catch {
    return applyOfflinePlanFallback(plan, cleanMsg);
  }
}
