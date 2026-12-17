import type { GlobalEventBus } from "@horizon/bus";
import { DEFAULT_CONNECTOR_REGISTRY } from "@horizon/proxy";
import type { OrgWiki, WikiLintReport, WikiPage } from "@horizon/wiki";
import {
  type OrgModelConfig,
  invokeOrgModel,
  resolveFleetModels,
  resolveWikiModelConfig,
} from "./llm-adapter.js";
import { resolveScopedConnectorSecret } from "./runner-connectors.js";
import { extractFirstJsonObject } from "./runner-helpers.js";
import type { EncryptedHostVault } from "./vault.js";

export interface WikiLibrarianDeps {
  readonly wiki: OrgWiki;
  readonly bus: GlobalEventBus;
  readonly secretVault: EncryptedHostVault;
  readonly getOrgName: () => string;
  readonly getTeams: () => readonly string[];
  readonly getOrgModel: () => OrgModelConfig;
  readonly fetchImpl: typeof fetch;
  readonly allowLiveCli: boolean;
  readonly nowMs: () => number;
}

export interface WikiIngestInput {
  readonly title: string;
  readonly source: string;
  readonly content: string;
  readonly ownerCrew: string;
  readonly namespaceHint?: string;
  readonly rawArchivePath?: string;
}

export interface WikiIngestResult {
  readonly skipped: boolean;
  readonly reason: string;
  readonly rawPath: string;
  readonly updatedPages: readonly string[];
}

export interface WikiBootstrapResult {
  readonly archivedSources: readonly string[];
  readonly writtenPages: readonly string[];
  readonly detail: string;
}

export interface WikiLibrarian {
  bootstrap(userId?: string): Promise<WikiBootstrapResult>;
  ingest(input: WikiIngestInput): Promise<WikiIngestResult>;
  enqueueIngest(input: WikiIngestInput): void;
  enqueueConnectorSync(connectorId: string, userId?: string): void;
  syncMissingConnectors(userId?: string): readonly string[];
  lint(): Promise<{ readonly report: WikiLintReport; readonly updatedPages: readonly string[] }>;
}

function slugify(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 48) || "entry"
  );
}

function hasLiveModel(deps: WikiLibrarianDeps): boolean {
  const cfg = resolveWikiModelConfig(deps.getOrgModel());
  return (
    (cfg.mode === "cli" && deps.allowLiveCli) ||
    cfg.mode === "local" ||
    (cfg.mode === "api_key" && Boolean(deps.secretVault.getNamed(`llm:${cfg.provider}`)))
  );
}

const SIMPLE_CONNECTOR_SNAPSHOTS: readonly {
  readonly connector: string;
  readonly tool: string;
  readonly args: Record<string, unknown>;
  readonly namespaceHint: string;
}[] = [
  { connector: "slack", tool: "slack.listChannels", args: { limit: 20 }, namespaceHint: "company" },
  { connector: "notion", tool: "notion.search", args: { limit: 15 }, namespaceHint: "company" },
  { connector: "sentry", tool: "sentry.listIssues", args: { limit: 10 }, namespaceHint: "systems" },
  {
    connector: "posthog",
    tool: "posthog.listInsights",
    args: { limit: 12 },
    namespaceHint: "systems",
  },
  {
    connector: "datadog",
    tool: "datadog.listMonitors",
    args: { limit: 15 },
    namespaceHint: "systems",
  },
  {
    connector: "hubspot",
    tool: "hubspot.listDeals",
    args: { limit: 15 },
    namespaceHint: "customers",
  },
  {
    connector: "stripe",
    tool: "stripe.listSubscriptions",
    args: { limit: 15 },
    namespaceHint: "customers",
  },
  { connector: "airtable", tool: "airtable.listBases", args: {}, namespaceHint: "systems" },
  { connector: "gmail", tool: "gmail.listLabels", args: {}, namespaceHint: "company" },
  { connector: "gcal", tool: "gcal.listCalendars", args: {}, namespaceHint: "company" },
  { connector: "gdrive", tool: "gdrive.search", args: { pageSize: 15 }, namespaceHint: "company" },
];

interface ConnectorSnapshot {
  readonly connector: string;
  readonly rawPath: string;
  readonly content: string;
  readonly namespaceHint: string;
}

async function collectConnectorSnapshot(
  deps: WikiLibrarianDeps,
  connectorId: string,
  userId?: string,
): Promise<ConnectorSnapshot | null> {
  if (connectorId === "github") {
    const ghRepos = (await safeToolRead(
      deps,
      "github",
      "github.listRepos",
      { limit: 6 },
      userId,
    )) as {
      repos?: { fullName: string; description?: string; openIssues?: number }[];
    } | null;
    if (!ghRepos?.repos || ghRepos.repos.length === 0) {
      return null;
    }
    const orgName = deps.getOrgName();
    const repoDetails: string[] = [
      `# GitHub Repositories (${orgName})`,
      ...ghRepos.repos.map(
        (r) =>
          `- ${r.fullName}: ${r.description || "no description"} (${r.openIssues ?? 0} open issues)`,
      ),
    ];
    for (const repo of ghRepos.repos.slice(0, 3)) {
      for (const docFile of ["README.md", "AGENTS.md", "package.json"]) {
        const file = (await safeToolRead(
          deps,
          "github",
          "github.getFile",
          {
            repo: repo.fullName,
            path: docFile,
            startLine: 1,
            endLine: 120,
          },
          userId,
        )) as { content?: string } | null;
        if (file?.content) {
          repoDetails.push(`\n## ${repo.fullName} — ${docFile}\n${file.content.slice(0, 2_200)}`);
        }
      }
      const prs = (await safeToolRead(
        deps,
        "github",
        "github.listPullRequests",
        {
          repo: repo.fullName,
          state: "open",
          limit: 6,
        },
        userId,
      )) as { pullRequests?: { number: number; title: string; user: string }[] } | null;
      if (prs?.pullRequests && prs.pullRequests.length > 0) {
        repoDetails.push(
          `\n## ${repo.fullName} — Open PRs\n${prs.pullRequests.map((p) => `- #${p.number} ${p.title} (@${p.user})`).join("\n")}`,
        );
      }
    }
    const content = repoDetails.join("\n");
    const rawPath = deps.wiki.archiveRaw("onboarding/github.md", content);
    return { connector: "github", rawPath, content, namespaceHint: "repos" };
  }

  const entry = SIMPLE_CONNECTOR_SNAPSHOTS.find((c) => c.connector === connectorId);
  if (!entry) {
    return null;
  }
  const data = await safeToolRead(deps, entry.connector, entry.tool, entry.args, userId);
  if (!data) {
    return null;
  }
  const serialized = JSON.stringify(data, null, 2).slice(0, 3_500);
  const content = `# ${entry.connector} snapshot\n\n\`\`\`json\n${serialized}\n\`\`\`\n`;
  const rawPath = deps.wiki.archiveRaw(`onboarding/${entry.connector}.md`, content);
  return {
    connector: entry.connector,
    rawPath,
    content: serialized,
    namespaceHint: entry.namespaceHint,
  };
}

async function safeToolRead(
  deps: WikiLibrarianDeps,
  connector: string,
  toolName: string,
  args: Record<string, unknown>,
  userId?: string,
): Promise<unknown | null> {
  const cleanUserId = userId?.trim() || undefined;
  const secret = resolveScopedConnectorSecret(deps.secretVault, connector, cleanUserId);
  const plugin = DEFAULT_CONNECTOR_REGISTRY.get(connector);
  if (!secret || !plugin) {
    return null;
  }
  const tool = plugin.createTools({ fetchImpl: deps.fetchImpl }).find((t) => t.name === toolName);
  if (!tool) {
    return null;
  }
  const nowSec = Math.floor(deps.nowMs() / 1000);
  try {
    return await tool.handler({
      claims: {
        runId: `wiki_bootstrap_${nowSec}`,
        crewId: "system/wiki-librarian",
        responsibilityId: "wiki/bootstrap",
        goalId: "wiki/bootstrap",
        authMode: cleanUserId ? "user-scoped" : "service-only",
        ...(cleanUserId ? { userId: cleanUserId } : {}),
        allowedTools: [toolName],
        budgetCapUsd: 1,
        iat: nowSec,
        exp: nowSec + 120,
      },
      injectedSecret: secret,
      args,
    });
  } catch {
    return null;
  }
}

interface ProposedPageEdit {
  readonly path: string;
  readonly title: string;
  readonly summary?: string;
  readonly tags?: readonly string[];
  readonly sources?: readonly string[];
  readonly status?: "active" | "needs_review" | "superseded";
  readonly body: string;
}

function parseLibrarianPages(raw: string): {
  readonly skip: boolean;
  readonly reason: string;
  readonly pages: readonly ProposedPageEdit[];
} {
  const jsonText = extractFirstJsonObject(raw);
  if (!jsonText) {
    return { skip: true, reason: "Model returned non-JSON response.", pages: [] };
  }
  try {
    const parsed = JSON.parse(jsonText) as Record<string, unknown>;
    if (parsed.skip === true) {
      return {
        skip: true,
        reason:
          typeof parsed.reason === "string" && parsed.reason.trim()
            ? parsed.reason.trim()
            : "No durable knowledge to add.",
        pages: [],
      };
    }
    const rawPages = Array.isArray(parsed.pages) ? parsed.pages : [];
    const pages: ProposedPageEdit[] = [];
    for (const item of rawPages.slice(0, 6)) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        continue;
      }
      const rec = item as Record<string, unknown>;
      const path = typeof rec.path === "string" ? rec.path.trim() : "";
      const title = typeof rec.title === "string" ? rec.title.trim() : "";
      const body = typeof rec.body === "string" ? rec.body.trim() : "";
      if (!path || !title || body.length < 80) {
        continue;
      }
      const tags = Array.isArray(rec.tags)
        ? rec.tags
            .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
            .slice(0, 8)
        : undefined;
      const sources = Array.isArray(rec.sources)
        ? rec.sources
            .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
            .slice(0, 12)
        : undefined;
      const status =
        rec.status === "active" || rec.status === "needs_review" || rec.status === "superseded"
          ? rec.status
          : undefined;
      const summary =
        typeof rec.summary === "string" && rec.summary.trim() ? rec.summary.trim() : undefined;
      pages.push({
        path,
        title,
        body,
        ...(summary ? { summary } : {}),
        ...(tags ? { tags } : {}),
        ...(sources ? { sources } : {}),
        ...(status ? { status } : {}),
      });
    }
    return {
      skip: pages.length === 0,
      reason:
        typeof parsed.reason === "string" && parsed.reason.trim()
          ? parsed.reason.trim()
          : pages.length > 0
            ? `Compiled ${pages.length} wiki page(s).`
            : "No sufficiently dense pages synthesized.",
      pages,
    };
  } catch {
    return { skip: true, reason: "Failed to parse librarian JSON.", pages: [] };
  }
}

/**
 * Event-bus-driven LLM Wiki Librarian:
 * - Bootstraps a dense starter wiki from connected connectors during org setup
 * - Uses hybrid BM25 + semantic trigram matching to file Event Bus / crew / human sources
 *   into the right namespace and deepen existing pages instead of spawning sparse stubs
 * - Runs structural lint passes to flag contradictions, repair links, and connect orphans
 */
export function createWikiLibrarian(deps: WikiLibrarianDeps): WikiLibrarian {
  let queue: Promise<unknown> = Promise.resolve();
  let ingestsSinceLint = 0;
  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => {});
    return next;
  };

  async function callLibrarianModel(
    tier: "lead" | "specialist",
    systemPrompt: string,
    userPrompt: string,
  ): Promise<string> {
    const cfg = resolveWikiModelConfig(deps.getOrgModel());
    const model = cfg.model?.trim() || resolveFleetModels(cfg, "balanced")[tier];
    const apiKey =
      cfg.mode === "api_key" ? deps.secretVault.getNamed(`llm:${cfg.provider}`) : undefined;
    const res = await invokeOrgModel(
      cfg,
      {
        model,
        estimatedMaxCostUsd: 0.08,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
      },
      {
        fetchImpl: deps.fetchImpl,
        allowLiveCli: deps.allowLiveCli,
        ...(apiKey ? { apiKey } : {}),
        modelOverride: model,
      },
    );
    return res.content;
  }

  async function publishWikiUpdates(
    pages: readonly WikiPage[],
    op: "bootstrap" | "ingest" | "lint",
  ): Promise<void> {
    for (const p of pages) {
      await deps.bus.publish({
        topic: "wiki.page.updated",
        sourcePrincipal: "system/wiki-librarian",
        targetScope: "org",
        payload: {
          path: p.path,
          title: p.title,
          op,
          summary: p.summary ?? "",
          links: p.links,
        },
      });
    }
  }

  async function bootstrapImpl(userId?: string): Promise<WikiBootstrapResult> {
    const orgName = deps.getOrgName();
    const teams = deps.getTeams();
    const schema = deps.wiki.ensureSchema(orgName);
    const archivedSources: string[] = [];
    const sourceSections: string[] = [];

    // 1. Collect read-only snapshots from the triggering user's connected personal connectors
    const snapshotIds = ["github", ...SIMPLE_CONNECTOR_SNAPSHOTS.map((c) => c.connector)];
    for (const connectorId of snapshotIds) {
      const snap = await collectConnectorSnapshot(deps, connectorId, userId);
      if (snap) {
        archivedSources.push(snap.rawPath);
        const cap = connectorId === "github" ? 5_000 : 1_800;
        sourceSections.push(`### Source: ${snap.rawPath}\n${snap.content.slice(0, cap)}`);
      }
    }

    const connectedNames = DEFAULT_CONNECTOR_REGISTRY.ids().filter((id) =>
      Boolean(resolveScopedConnectorSecret(deps.secretVault, id, userId)),
    );
    const written: WikiPage[] = [];

    if (hasLiveModel(deps) && sourceSections.length > 0) {
      try {
        const existingIndex = deps.wiki
          .listPages({ teamIds: [] })
          .slice(0, 25)
          .map((p) => `- ${p.path}: ${p.title} (${p.snippet})`)
          .join("\n");
        const rawRes = await callLibrarianModel(
          "lead",
          [
            "You are the Horizon Company Wiki Librarian bootstrapping a dense, interlinked Markdown LLM Wiki from live connector snapshots.",
            "ANTI-SPARSITY CONTRACT: Every page MUST be information-dense — concrete file paths, architecture boundaries, build/test commands, tables, metrics, owners, and [[namespace/page]] cross-links. Never write generic filler or 2-line stubs.",
            'Reply with strictly ONE JSON object: {"skip":false,"reason":"...","pages":[{"path":"company/overview.md","title":"...","summary":"1 dense sentence","tags":["..."],"sources":["raw/onboarding/..."],"body":"full dense markdown with ## Summary, ## Key Facts, ## Invariants & Gotchas, ## Contradictions & Open Questions, ## Sources"}]}',
          ].join("\n"),
          [
            `Organization: ${orgName}`,
            `Teams: ${teams.join(", ") || "General"}`,
            `Connected integrations: ${connectedNames.join(", ") || "None"}`,
            "",
            "Wiki SCHEMA.md:",
            schema,
            ...(existingIndex ? ["", "Existing pages:", existingIndex] : []),
            "",
            "Archived raw onboarding sources:",
            sourceSections.join("\n\n").slice(0, 12_000),
            "",
            "Compile 2 to 5 high-density foundational pages (e.g. company/overview.md, repos/<repo>.md, systems/stack.md) grounded strictly in the raw sources above.",
          ].join("\n"),
        );
        const parsed = parseLibrarianPages(rawRes);
        for (const p of parsed.pages) {
          const saved = deps.wiki.writePage(p.path, {
            title: p.title,
            visibility: "org-shared",
            ownerCrew: "Wiki Librarian",
            body: p.body,
            ...(p.summary ? { summary: p.summary } : {}),
            ...(p.tags ? { tags: p.tags } : {}),
            sources: p.sources ?? archivedSources,
            ...(p.status ? { status: p.status } : {}),
            op: "bootstrap",
            reason: `Bootstrapped from ${archivedSources.length} connected source(s)`,
          });
          written.push(saved);
        }
      } catch {
        // Fall through to deterministic baseline overview page below
      }
    }

    if (written.length === 0) {
      const overviewBody = [
        "## Summary",
        `${orgName} operates an autonomous Horizon crew workspace with teams (${teams.join(", ") || "General"}) and ${connectedNames.length} connected integration(s).`,
        "",
        "## Key Facts",
        "| Dimension | Value |",
        "| :--- | :--- |",
        `| Organization | ${orgName} |`,
        `| Teams | ${teams.join(", ") || "General"} |`,
        `| Connected tools | ${connectedNames.join(", ") || "None connected yet"} |`,
        `| Archived onboarding sources | ${archivedSources.length} |`,
        "",
        "## Invariants & Gotchas",
        "- Raw source extracts live under `raw/` and are immutable; compiled knowledge lives under `company/`, `repos/`, `systems/`, `customers/`, `decisions/`, and `playbooks/`.",
        "- Crews deepen existing pages via `wiki.ingest` / `wiki.write` and cross-link pages using wikilinks.",
        "",
        "## Sources",
        ...(archivedSources.length > 0
          ? archivedSources.map((s) => `- \`${s}\``)
          : ["- Initialized during org setup"]),
      ].join("\n");
      written.push(
        deps.wiki.writePage("company/overview.md", {
          title: `${orgName} — Company Overview`,
          visibility: "org-shared",
          ownerCrew: "Wiki Librarian",
          summary: `Core workspace topology, teams, and connected tools for ${orgName}.`,
          tags: ["company", "overview"],
          sources: archivedSources,
          body: overviewBody,
          op: "bootstrap",
          reason: "Initial company knowledge baseline",
        }),
      );
    }

    await publishWikiUpdates(written, "bootstrap");
    return {
      archivedSources,
      writtenPages: written.map((w) => w.path),
      detail: `Compiled ${written.length} wiki page(s) from ${archivedSources.length} raw source(s).`,
    };
  }

  async function ingestImpl(input: WikiIngestInput): Promise<WikiIngestResult> {
    const schema = deps.wiki.ensureSchema(deps.getOrgName());
    const stamp = new Date(deps.nowMs()).toISOString().replace(/[:.]/g, "-");
    const rawPath =
      input.rawArchivePath ??
      deps.wiki.archiveRaw(
        `bus/${stamp}-${slugify(input.title)}.md`,
        [
          `# ${input.title}`,
          `- Source: ${input.source}`,
          `- Author: ${input.ownerCrew}`,
          `- Captured: ${new Date(deps.nowMs()).toISOString()}`,
          "",
          input.content,
        ].join("\n"),
      );

    const query = `${input.title} ${input.namespaceHint ?? ""} ${input.content.slice(0, 400)}`;
    const matchedHits = deps.wiki.search(query, { teamIds: [] }, 6);
    const matchedFull = matchedHits
      .slice(0, 4)
      .map((hit) => {
        const page = deps.wiki.readPage(hit.path, { teamIds: [] });
        return page
          ? `### Existing Page: ${page.path} (score=${hit.score ?? 0}, backlinks=${page.backlinks.length})\nTitle: ${page.title}\n${page.body.slice(0, 1_800)}`
          : null;
      })
      .filter((x): x is string => Boolean(x));

    const indexSummary = deps.wiki
      .listPages({ teamIds: [] })
      .slice(0, 30)
      .map((p) => `- ${p.path}: ${p.title}${p.summary ? ` — ${p.summary}` : ""}`)
      .join("\n");

    const updated: WikiPage[] = [];
    if (hasLiveModel(deps)) {
      try {
        const rawRes = await callLibrarianModel(
          "specialist",
          [
            "You are the Horizon Company Wiki Librarian filing a new Event Bus / crew discovery into the persistent LLM Wiki.",
            "RULES:",
            "1. Prefer MERGING into an existing matched page over creating a new page.",
            "2. Place any new page in the exact right namespace (`company/`, `repos/`, `systems/`, `customers/`, `decisions/`, `playbooks/`).",
            "3. Write DENSE, high-signal Markdown (tables, exact file paths, commands, metrics, dates, [[wikilinks]] to related pages, and cite the raw archive path). Never shrink or erase existing verified facts when updating a page.",
            '4. If the new source conflicts with an existing claim, keep both and explicitly flag it under `## Contradictions & Open Questions` with `status: "needs_review"`.',
            '5. If the input is routine noise with zero durable knowledge value, return {"skip":true,"reason":"..."}.',
            'Reply with strictly ONE valid JSON object: {"skip":false,"reason":"...","pages":[{"path":"...","title":"...","summary":"...","tags":["..."],"sources":["..."],"status":"active"|"needs_review","body":"..."}]}',
          ].join("\n"),
          [
            "Wiki SCHEMA.md:",
            schema,
            "",
            `Existing wiki catalog (${deps.wiki.listPages({ teamIds: [] }).length} pages):`,
            indexSummary || "(empty)",
            "",
            "Top hybrid-matched existing pages (BM25 + semantic trigram):",
            matchedFull.join("\n\n") || "(no close matches yet)",
            "",
            `New archived source (${rawPath}):`,
            `Title: ${input.title}`,
            `Origin: ${input.source} (by ${input.ownerCrew})`,
            ...(input.namespaceHint ? [`Suggested namespace: ${input.namespaceHint}`] : []),
            "",
            input.content.slice(0, 4_500),
          ].join("\n"),
        );
        const parsed = parseLibrarianPages(rawRes);
        if (parsed.skip) {
          return { skipped: true, reason: parsed.reason, rawPath, updatedPages: [] };
        }
        for (const p of parsed.pages) {
          const existing = deps.wiki.readPage(p.path, { teamIds: [] });
          const mergedSources = [
            ...new Set([...(existing?.sources ?? []), ...(p.sources ?? []), rawPath]),
          ].slice(0, 20);
          updated.push(
            deps.wiki.writePage(p.path, {
              title: p.title,
              visibility: existing?.visibility ?? "org-shared",
              ownerCrew: input.ownerCrew,
              body: p.body,
              ...(p.summary ? { summary: p.summary } : {}),
              ...(p.tags ? { tags: p.tags } : {}),
              sources: mergedSources,
              ...(p.status ? { status: p.status } : {}),
              op: "ingest",
              reason: `Ingested from ${input.source} (${rawPath})`,
            }),
          );
        }
        await publishWikiUpdates(updated, "ingest");
        return {
          skipped: false,
          reason: parsed.reason,
          rawPath,
          updatedPages: updated.map((u) => u.path),
        };
      } catch {
        // Fall through to deterministic append/merge below if model fails
      }
    }

    // Deterministic hybrid fallback (offline / tests): merge into top matched page or hint namespace
    const targetPath =
      matchedHits[0]?.path ??
      `${(input.namespaceHint || "playbooks").replace(/^\/+|\/+$/g, "")}/${slugify(input.title)}.md`;
    const existing = deps.wiki.readPage(targetPath, { teamIds: [] });
    const mergedBody = existing
      ? `${existing.body.trimEnd()}\n\n### Update — ${input.title}\n${input.content.trim()}\n\n- Source: \`${rawPath}\``
      : [
          "## Summary",
          input.title,
          "",
          "## Key Facts",
          input.content.trim(),
          "",
          "## Sources",
          `- \`${rawPath}\` (${input.source})`,
        ].join("\n");
    const saved = deps.wiki.writePage(targetPath, {
      title: existing?.title ?? input.title,
      visibility: existing?.visibility ?? "org-shared",
      ownerCrew: input.ownerCrew,
      sources: [...new Set([...(existing?.sources ?? []), rawPath])],
      body: mergedBody,
      op: "ingest",
      reason: `Filed from ${input.source}`,
    });
    await publishWikiUpdates([saved], "ingest");
    return {
      skipped: false,
      reason: `Filed into ${saved.path}.`,
      rawPath,
      updatedPages: [saved.path],
    };
  }

  async function lintImpl(): Promise<{
    readonly report: WikiLintReport;
    readonly updatedPages: readonly string[];
  }> {
    const report = deps.wiki.lint({ teamIds: [] });
    const hasIssues =
      report.thinPages.length > 0 || report.brokenLinks.length > 0 || report.orphanPages.length > 0;
    if (!hasIssues || !hasLiveModel(deps)) {
      return { report, updatedPages: [] };
    }
    const targetPaths = [
      ...new Set([
        ...report.thinPages.slice(0, 2),
        ...report.orphanPages.slice(0, 2),
        ...report.brokenLinks.slice(0, 2).map((b) => b.from),
      ]),
    ].slice(0, 3);
    const excerpts = targetPaths
      .map((path) => {
        const p = deps.wiki.readPage(path, { teamIds: [] });
        return p ? `### ${p.path}\nTitle: ${p.title}\n${p.body}` : null;
      })
      .filter((x): x is string => Boolean(x));
    const catalog = deps.wiki
      .listPages({ teamIds: [] })
      .map((p) => `- ${p.path}: ${p.title}`)
      .join("\n");
    const updated: WikiPage[] = [];
    try {
      const rawRes = await callLibrarianModel(
        "specialist",
        'You are the Horizon Wiki Librarian running a structural Lint pass. Repair broken [[wikilinks]], enrich thin pages with concrete facts/structure, and connect orphan pages into the graph. Reply with strictly ONE JSON object: {"skip":false,"reason":"...","pages":[{"path":"...","title":"...","summary":"...","body":"..."}]}',
        [
          `Lint report: ${JSON.stringify(report)}`,
          "",
          "All valid wiki pages:",
          catalog,
          "",
          "Pages needing lint:",
          excerpts.join("\n\n"),
        ].join("\n"),
      );
      const parsed = parseLibrarianPages(rawRes);
      for (const p of parsed.pages) {
        const existing = deps.wiki.readPage(p.path, { teamIds: [] });
        updated.push(
          deps.wiki.writePage(p.path, {
            title: p.title,
            visibility: existing?.visibility ?? "org-shared",
            ownerCrew: "Wiki Librarian",
            ...(p.summary ? { summary: p.summary } : {}),
            ...(existing?.tags ? { tags: existing.tags } : {}),
            ...(existing?.sources ? { sources: existing.sources } : {}),
            body: p.body,
            op: "lint",
            reason: "Wiki lint pass: strengthened density and cross-links",
          }),
        );
      }
      await publishWikiUpdates(updated, "lint");
    } catch {
      // Return structural report even if model lint skips
    }
    return { report: deps.wiki.lint({ teamIds: [] }), updatedPages: updated.map((u) => u.path) };
  }

  async function syncConnectorImpl(
    connectorId: string,
    userId?: string,
  ): Promise<WikiIngestResult | null> {
    deps.wiki.ensureSchema(deps.getOrgName());
    const snap = await collectConnectorSnapshot(deps, connectorId, userId);
    if (!snap) {
      return null;
    }
    return ingestImpl({
      title: `${connectorId} workspace snapshot`,
      source: `connector:${connectorId}`,
      ownerCrew: "Wiki Librarian",
      namespaceHint: snap.namespaceHint,
      rawArchivePath: snap.rawPath,
      content: snap.content,
    });
  }

  return {
    bootstrap: (userId?: string) => enqueue(() => bootstrapImpl(userId)),
    ingest: (input) => enqueue(() => ingestImpl(input)),
    enqueueIngest(input) {
      void enqueue(async () => {
        const res = await ingestImpl(input);
        if (!res.skipped && res.updatedPages.length > 0) {
          ingestsSinceLint += 1;
          if (ingestsSinceLint >= 10) {
            ingestsSinceLint = 0;
            await lintImpl();
          }
        }
      });
    },
    enqueueConnectorSync(connectorId, userId) {
      void enqueue(async () => {
        const res = await syncConnectorImpl(connectorId, userId);
        if (res && !res.skipped && res.updatedPages.length > 0) {
          ingestsSinceLint += 1;
          if (ingestsSinceLint >= 10) {
            ingestsSinceLint = 0;
            await lintImpl();
          }
        }
      });
    },
    syncMissingConnectors(userId) {
      const queued: string[] = [];
      for (const id of DEFAULT_CONNECTOR_REGISTRY.ids()) {
        if (
          resolveScopedConnectorSecret(deps.secretVault, id, userId) &&
          !deps.wiki.hasRaw(`onboarding/${id}.md`)
        ) {
          queued.push(id);
          void enqueue(async () => {
            await syncConnectorImpl(id, userId);
          });
        }
      }
      return queued;
    },
    lint: () => enqueue(lintImpl),
  };
}
