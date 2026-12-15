import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  AgentHarnessSpec,
  ArtifactKind,
  Crew,
  HarnessArtifact,
  TraceEvent,
} from "@horizon/core";
import { canonicalHarnessPath } from "@horizon/core";
import type { SandboxBrowserRequest, SandboxFsRequest } from "@horizon/sandbox";
import type { OrgWiki } from "@horizon/wiki";
import { persistAndVerifyCrewScript, persistCrewArtifactFile } from "./daemon-helpers.js";
import { type OrgModelConfig, boundJsonValue, invokeOrgModel } from "./llm-adapter.js";
import { listWorkspaceFiles, writeCrewMemory } from "./runner-helpers.js";
import type { SandboxManager } from "./sandbox-manager.js";
import { runWebFetch, runWebSearch } from "./web-research.js";
import type { WikiLibrarian } from "./wiki-librarian.js";

export interface BuiltInToolContext {
  readonly runId: string;
  readonly crew: Crew;
  readonly slug: string;
  readonly crewDir: string;
  readonly dataDir: string;
  readonly goalHeadline: string;
  readonly isReplay: boolean;
  readonly currentPlan: string;
  readonly currentMemory: string;
  readonly harnessFiles: readonly { readonly path: string; readonly content: string }[];
  readonly specialistSpecs: readonly AgentHarnessSpec[];
  readonly fleetModels: {
    readonly lead: string;
    readonly specialist: string;
    readonly fast: string;
  };
  readonly wiki: OrgWiki;
  readonly wikiCaller: { readonly teamIds: string[] };
  readonly wikiLibrarian?: WikiLibrarian;
  readonly sandboxManager?: SandboxManager;
  readonly orgModel: OrgModelConfig;
  readonly apiKey?: string;
  readonly fetchImpl: typeof fetch;
  readonly allowLiveCli: boolean;
  readonly nowMs: () => number;
  readonly nextSeq: () => number;
  readonly addCostUsd: (usd: number) => void;
  readonly recordEvent: (evt: TraceEvent) => void;
  readonly recordArtifact: (art: HarnessArtifact) => void;
  readonly recordSpecialist: (entry: {
    readonly role: string;
    readonly model: string;
    readonly costUsd: number;
  }) => void;
}

export type BuiltInToolOutcome =
  | { readonly handled: false }
  | {
      readonly handled: true;
      readonly effect: "read" | "write";
      readonly observation: unknown;
      readonly memorySaved?: boolean;
    };

function findSpecialistSpec(
  specs: readonly AgentHarnessSpec[],
  role: string,
): AgentHarnessSpec | undefined {
  const target = role.trim().toLowerCase();
  const targetSlug = target.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return specs.find(
    (s) => s.name.toLowerCase() === target || s.slug === targetSlug || s.slug === target,
  );
}

function buildSandboxFsRequest(args: Record<string, unknown>): SandboxFsRequest | null {
  const op = args.op;
  const reqPath = typeof args.path === "string" ? args.path : undefined;
  if (op === "list") {
    return {
      op: "list",
      ...(reqPath ? { path: reqPath } : {}),
      ...(typeof args.maxDepth === "number" ? { maxDepth: args.maxDepth } : {}),
    };
  }
  if (op === "read") {
    return {
      op: "read",
      path: reqPath ?? "",
      ...(typeof args.startLine === "number" ? { startLine: args.startLine } : {}),
      ...(typeof args.endLine === "number" ? { endLine: args.endLine } : {}),
    };
  }
  if (op === "write") {
    return {
      op: "write",
      path: reqPath ?? "",
      content: typeof args.content === "string" ? args.content : "",
    };
  }
  if (op === "patch") {
    return {
      op: "patch",
      path: reqPath ?? "",
      find: typeof args.find === "string" ? args.find : "",
      replace: typeof args.replace === "string" ? args.replace : "",
      ...(typeof args.replaceAll === "boolean" ? { replaceAll: args.replaceAll } : {}),
    };
  }
  if (op === "search") {
    return {
      op: "search",
      query: typeof args.query === "string" ? args.query : "",
      ...(reqPath ? { path: reqPath } : {}),
      ...(typeof args.caseSensitive === "boolean" ? { caseSensitive: args.caseSensitive } : {}),
    };
  }
  if (op === "delete") {
    return { op: "delete", path: reqPath ?? "" };
  }
  return null;
}

export async function executeBuiltInTool(
  ctx: BuiltInToolContext,
  step: { readonly tool: string; readonly args: Record<string, unknown>; readonly reason: string },
): Promise<BuiltInToolOutcome> {
  const { tool, args } = step;

  // --- Sandbox workstation tools (live only; replay routes via replayTransport) ---
  if (!ctx.isReplay && ctx.sandboxManager) {
    if (tool === "sandbox.status") {
      return {
        handled: true,
        effect: "read",
        observation: boundJsonValue(await ctx.sandboxManager.status(ctx.crew), 4_000),
      };
    }
    if (tool === "sandbox.repoSync") {
      const owner = typeof args.owner === "string" ? args.owner : "";
      const repo = typeof args.repo === "string" ? args.repo : "";
      const branch = typeof args.branch === "string" ? args.branch : undefined;
      const dir = typeof args.dir === "string" ? args.dir : undefined;
      return {
        handled: true,
        effect: "read",
        observation: boundJsonValue(
          await ctx.sandboxManager.repoSync(ctx.crew, {
            owner,
            repo,
            ...(branch ? { branch } : {}),
            ...(dir ? { dir } : {}),
          }),
          4_000,
        ),
      };
    }
    if (tool === "sandbox.fs") {
      const op = args.op;
      const effect: "read" | "write" =
        op === "write" || op === "patch" || op === "delete" ? "write" : "read";
      const fsReq = buildSandboxFsRequest(args);
      if (!fsReq) {
        return {
          handled: true,
          effect,
          observation: {
            error: "Unsupported sandbox.fs op (use list, read, write, patch, search, or delete)",
          },
        };
      }
      try {
        const observation = boundJsonValue(await ctx.sandboxManager.fs(ctx.crew, fsReq), 10_000);
        const reqPath = typeof args.path === "string" ? args.path.toLowerCase() : "";
        const memorySaved =
          (op === "write" || op === "patch") &&
          (reqPath === "memory.md" ||
            reqPath.endsWith("/memory.md") ||
            reqPath.startsWith("notes/"));
        return {
          handled: true,
          effect,
          observation,
          ...(memorySaved ? { memorySaved: true } : {}),
        };
      } catch (err) {
        return {
          handled: true,
          effect,
          observation: { error: err instanceof Error ? err.message : String(err) },
        };
      }
    }
    if (tool === "sandbox.exec") {
      const command = typeof args.command === "string" ? args.command.trim() : "";
      if (!command) {
        return {
          handled: true,
          effect: "read",
          observation: { error: "sandbox.exec requires a non-empty command" },
        };
      }
      try {
        const observation = boundJsonValue(
          await ctx.sandboxManager.exec(ctx.crew, {
            command,
            ...(typeof args.cwd === "string" ? { cwd: args.cwd } : {}),
            ...(typeof args.timeoutSec === "number" ? { timeoutSec: args.timeoutSec } : {}),
          }),
          9_000,
        );
        return { handled: true, effect: "read", observation };
      } catch (err) {
        return {
          handled: true,
          effect: "read",
          observation: { error: err instanceof Error ? err.message : String(err) },
        };
      }
    }
    if (tool === "sandbox.browser") {
      const url = typeof args.url === "string" ? args.url.trim() : "";
      if (!url) {
        return {
          handled: true,
          effect: "read",
          observation: { error: "sandbox.browser requires a url" },
        };
      }
      const req: SandboxBrowserRequest = {
        url,
        ...(typeof args.startCommand === "string" ? { startCommand: args.startCommand } : {}),
        ...(typeof args.cwd === "string" ? { cwd: args.cwd } : {}),
        ...(typeof args.port === "number" ? { port: args.port } : {}),
        ...(typeof args.waitMs === "number" ? { waitMs: args.waitMs } : {}),
        ...(typeof args.screenshotName === "string" ? { screenshotName: args.screenshotName } : {}),
        ...(Array.isArray(args.steps)
          ? { steps: args.steps as SandboxBrowserRequest["steps"] }
          : {}),
      };
      try {
        return {
          handled: true,
          effect: "read",
          observation: boundJsonValue(await ctx.sandboxManager.browser(ctx.crew, req), 8_000),
        };
      } catch (err) {
        return {
          handled: true,
          effect: "read",
          observation: { error: err instanceof Error ? err.message : String(err) },
        };
      }
    }
    if (tool === "sandbox.runCode") {
      const codePath = typeof args.path === "string" ? args.path.trim() : "";
      if (!codePath) {
        return {
          handled: true,
          effect: "read",
          observation: { error: "sandbox.runCode requires a path" },
        };
      }
      try {
        const observation = boundJsonValue(
          await ctx.sandboxManager.runCode(ctx.crew, {
            path: codePath,
            ...(Array.isArray(args.args)
              ? { args: args.args.filter((a): a is string => typeof a === "string") }
              : {}),
            ...(args.input && typeof args.input === "object" && !Array.isArray(args.input)
              ? { input: args.input as Record<string, unknown> }
              : {}),
            ...(typeof args.timeoutSec === "number" ? { timeoutSec: args.timeoutSec } : {}),
          }),
          8_000,
        );
        return { handled: true, effect: "read", observation };
      } catch (err) {
        return {
          handled: true,
          effect: "read",
          observation: { error: err instanceof Error ? err.message : String(err) },
        };
      }
    }
  }

  // --- Host-proxied read-only web research ---
  if (!ctx.isReplay && tool === "web.search") {
    const query = typeof args.query === "string" ? args.query : "";
    const maxResults = typeof args.maxResults === "number" ? args.maxResults : undefined;
    return {
      handled: true,
      effect: "read",
      observation: boundJsonValue(await runWebSearch(query, ctx.fetchImpl, maxResults), 6_000),
    };
  }
  if (!ctx.isReplay && tool === "web.fetch") {
    const url = typeof args.url === "string" ? args.url : "";
    const maxChars = typeof args.maxChars === "number" ? args.maxChars : undefined;
    return {
      handled: true,
      effect: "read",
      observation: boundJsonValue(await runWebFetch(url, ctx.fetchImpl, maxChars), 8_000),
    };
  }

  // --- Parallel specialist fleet delegation ---
  if (tool === "fleet.delegate") {
    const rawList = Array.isArray(args.specialists) ? args.specialists : [];
    const specs = rawList
      .flatMap((entry) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          return [];
        }
        const rec = entry as Record<string, unknown>;
        const role = typeof rec.role === "string" && rec.role.trim() ? rec.role.trim() : "";
        const task = typeof rec.task === "string" && rec.task.trim() ? rec.task.trim() : "";
        const matchedSpec = role ? findSpecialistSpec(ctx.specialistSpecs, role) : undefined;
        const tier: "lead" | "specialist" | "fast" =
          rec.tier === "lead" || rec.tier === "fast" || rec.tier === "specialist"
            ? rec.tier
            : (matchedSpec?.tier ?? "specialist");
        return role && task
          ? [
              {
                role: (matchedSpec?.name ?? role).slice(0, 48),
                tier,
                task: task.slice(0, 1_800),
                ...(matchedSpec ? { agentSpec: matchedSpec } : {}),
              },
            ]
          : [];
      })
      .slice(0, 4);

    if (specs.length === 0) {
      return { handled: true, effect: "read", observation: { error: "specialists_required" } };
    }
    const results = await Promise.all(
      specs.map(async (spec) => {
        const specModel = ctx.fleetModels[spec.tier];
        const specStart = ctx.nowMs();
        const specSystemPrompt = spec.agentSpec?.prompt
          ? [
              `You are "${spec.agentSpec.name}" (${spec.agentSpec.role}), a specialized agent inside a Horizon crew fleet.`,
              spec.agentSpec.prompt.slice(0, 2_400),
              "Return concrete, high-signal deliverables (exact code, diffs, findings, or action items) — no filler.",
            ].join("\n\n")
          : "You are a specialist sub-agent inside a Horizon crew fleet. Return concrete, high-signal engineering/domain deliverables (exact code, diffs, findings, or action items) in plain text or JSON — no filler.";
        const specPrompt = [
          `Crew: ${ctx.crew.name}`,
          `Overall goal: ${ctx.goalHeadline}`,
          `Guardrails: ${(ctx.crew.guardrails ?? []).join(" | ") || "Standard policy"}`,
          ...(ctx.currentPlan ? [`Current PLAN.md:\n${ctx.currentPlan.slice(0, 900)}`] : []),
          ...(ctx.currentMemory ? [`Current MEMORY.md:\n${ctx.currentMemory.slice(0, 900)}`] : []),
          `Your specialist role: ${spec.role}`,
          `Assigned task:\n${spec.task}`,
        ].join("\n\n");
        const res = await invokeOrgModel(
          ctx.orgModel,
          {
            model: specModel,
            estimatedMaxCostUsd: 0.06,
            messages: [
              { role: "system", content: specSystemPrompt },
              { role: "user", content: specPrompt },
            ],
          },
          {
            fetchImpl: ctx.fetchImpl,
            allowLiveCli: ctx.allowLiveCli,
            ...(ctx.apiKey ? { apiKey: ctx.apiKey } : {}),
            modelOverride: specModel,
          },
        );
        const specEnd = ctx.nowMs();
        ctx.addCostUsd(res.actualCostUsd);
        ctx.recordSpecialist({ role: spec.role, model: specModel, costUsd: res.actualCostUsd });
        ctx.recordEvent({
          seq: ctx.nextSeq(),
          atMs: specStart,
          kind: "llm_turn",
          model: `${specModel} · ${spec.role}`,
          durationMs: Math.max(0, specEnd - specStart),
          inputTokens: res.inputTokens,
          outputTokens: res.outputTokens,
          costUsd: res.actualCostUsd,
          promptPreview: spec.task.slice(0, 1_000),
          responsePreview: res.content.slice(0, 1_800),
        });
        return { role: spec.role, model: specModel, output: res.content.slice(0, 1_600) };
      }),
    );
    return {
      handled: true,
      effect: "read",
      observation: boundJsonValue({ delegatedCount: results.length, results }),
    };
  }

  // --- Org LLM Wiki tools ---
  if (tool === "wiki.list") {
    const pages = ctx.wiki
      .listPages(ctx.wikiCaller)
      .slice(0, 30)
      .map((p) => ({ path: p.path, title: p.title, visibility: p.visibility, snippet: p.snippet }));
    return {
      handled: true,
      effect: "read",
      observation: boundJsonValue({ count: pages.length, pages }),
    };
  }
  if (tool === "wiki.search") {
    const query = typeof args.query === "string" ? args.query : "";
    const hits = ctx.wiki
      .search(query, ctx.wikiCaller)
      .slice(0, 8)
      .map((h) => ({ path: h.path, title: h.title, snippet: h.snippet }));
    return { handled: true, effect: "read", observation: boundJsonValue({ query, hits }) };
  }
  if (tool === "wiki.read") {
    const reqPath = typeof args.path === "string" ? args.path.trim() : "";
    try {
      const page = reqPath ? ctx.wiki.readPage(reqPath, ctx.wikiCaller) : null;
      return {
        handled: true,
        effect: "read",
        observation: page
          ? boundJsonValue(
              {
                path: page.path,
                title: page.title,
                visibility: page.visibility,
                updatedAt: page.updatedAt,
                summary: page.summary,
                tags: page.tags,
                sources: page.sources,
                links: page.links,
                backlinks: page.backlinks,
                body: page.body,
              },
              30,
              6_000,
            )
          : { error: "not_found_or_forbidden", path: reqPath },
      };
    } catch (err) {
      return {
        handled: true,
        effect: "read",
        observation: { error: err instanceof Error ? err.message : String(err) },
      };
    }
  }
  if (tool === "wiki.write") {
    const reqPath = typeof args.path === "string" ? args.path.trim() : "";
    const title = typeof args.title === "string" ? args.title.trim() : "";
    const body = typeof args.body === "string" ? args.body.trim() : "";
    const reason = typeof args.reason === "string" ? args.reason.trim() : step.reason;
    const scope = args.scope === "team" ? "team" : "org";
    const primaryTeam = ctx.crew.access.sharedTeams[0];
    const visibility =
      scope === "team" && primaryTeam ? (`team:${primaryTeam}` as const) : "org-shared";
    if (!reqPath || !title || !body) {
      return {
        handled: true,
        effect: "write",
        observation: { error: "wiki.write requires path, title, and body" },
      };
    }
    if (ctx.isReplay) {
      return {
        handled: true,
        effect: "write",
        observation: { saved: true, path: reqPath, replaySimulated: true },
      };
    }
    try {
      const saved = ctx.wiki.writePage(reqPath, {
        title,
        visibility,
        ownerCrew: ctx.crew.name,
        body,
        reason,
      });
      return {
        handled: true,
        effect: "write",
        observation: { saved: true, path: saved.path, title: saved.title, visibility },
      };
    } catch (err) {
      return {
        handled: true,
        effect: "write",
        observation: { error: err instanceof Error ? err.message : String(err) },
      };
    }
  }
  if (tool === "wiki.ingest") {
    const title = typeof args.title === "string" ? args.title.trim() : "";
    const content = typeof args.content === "string" ? args.content.trim() : "";
    const source =
      typeof args.source === "string" && args.source.trim() ? args.source.trim() : ctx.crew.name;
    const namespaceHint =
      typeof args.namespaceHint === "string" && args.namespaceHint.trim()
        ? args.namespaceHint.trim()
        : undefined;
    if (!title || !content) {
      return {
        handled: true,
        effect: "write",
        observation: { error: "wiki.ingest requires title and content" },
      };
    }
    if (ctx.isReplay || !ctx.wikiLibrarian) {
      return {
        handled: true,
        effect: "write",
        observation: { queued: true, title, replaySimulated: ctx.isReplay },
      };
    }
    const result = await ctx.wikiLibrarian.ingest({
      title,
      source,
      content,
      ownerCrew: ctx.crew.name,
      ...(namespaceHint ? { namespaceHint } : {}),
    });
    return { handled: true, effect: "write", observation: boundJsonValue(result, 4_000) };
  }

  // --- Persistent workspace plan, memory, and harness files ---
  if (tool === "crew.updatePlan") {
    const planText = typeof args.plan === "string" ? args.plan.trim() : "";
    if (!ctx.isReplay && planText) {
      mkdirSync(ctx.crewDir, { recursive: true });
      writeFileSync(join(ctx.crewDir, "PLAN.md"), planText, "utf8");
    }
    return {
      handled: true,
      effect: "write",
      observation: { saved: Boolean(planText), path: "PLAN.md" },
    };
  }
  if (tool === "crew.updateMemory") {
    const content = typeof args.content === "string" ? args.content.trim() : "";
    const modeArg = args.mode === "append" ? "append" : "replace";
    if (!content) {
      return {
        handled: true,
        effect: "write",
        observation: { saved: false, error: "crew.updateMemory requires non-empty content" },
      };
    }
    const chars = ctx.isReplay ? content.length : writeCrewMemory(ctx.crewDir, content, modeArg);
    return {
      handled: true,
      effect: "write",
      observation: { saved: true, path: "MEMORY.md", mode: modeArg, chars },
      memorySaved: true,
    };
  }
  if (tool === "workspace.listFiles") {
    return {
      handled: true,
      effect: "read",
      observation: {
        files: ctx.isReplay ? ctx.harnessFiles.map((f) => f.path) : listWorkspaceFiles(ctx.crewDir),
      },
    };
  }
  if (tool === "workspace.readFile") {
    const reqPath = typeof args.path === "string" ? args.path : "";
    const safeRel = reqPath.replace(/\\/g, "/").replace(/^\/+/, "");
    if (ctx.isReplay) {
      const hit = ctx.harnessFiles.find((f) => f.path === safeRel);
      return {
        handled: true,
        effect: "read",
        observation: hit
          ? { path: hit.path, content: hit.content.slice(0, 2_000) }
          : { error: "not_found" },
      };
    }
    if (safeRel && !safeRel.includes("..")) {
      const full = join(ctx.crewDir, safeRel);
      return {
        handled: true,
        effect: "read",
        observation: existsSync(full)
          ? { path: safeRel, content: readFileSync(full, "utf8").slice(0, 2_000) }
          : { error: "not_found" },
      };
    }
    return { handled: true, effect: "read", observation: { error: "invalid_path" } };
  }
  if (tool === "workspace.writeFile" || tool === "crew.writeScript") {
    const rawPath =
      typeof args.path === "string"
        ? args.path
        : typeof args.filename === "string"
          ? args.filename
          : "scripts/tool.py";
    const content =
      typeof args.content === "string"
        ? args.content
        : typeof args.code === "string"
          ? args.code
          : "";
    const summary = typeof args.summary === "string" ? args.summary : step.reason;
    const artifactKind: Exclude<ArtifactKind, "trace"> = rawPath.startsWith("agents/")
      ? "agent"
      : rawPath.startsWith("routines/")
        ? "routine"
        : rawPath.startsWith("evals/")
          ? "eval"
          : rawPath.startsWith("skills/") || rawPath.endsWith(".md")
            ? "skill"
            : "script";
    const canonical = canonicalHarnessPath(artifactKind, rawPath);
    let ranInSandbox = false;
    let stdout = "";
    if (!ctx.isReplay) {
      if (
        (canonical.startsWith("scripts/") || canonical.startsWith("evals/")) &&
        canonical.endsWith(".py")
      ) {
        const res = await persistAndVerifyCrewScript(
          ctx.dataDir,
          ctx.slug,
          canonical,
          content,
          ctx.allowLiveCli,
        );
        ranInSandbox = res.ranInSandbox;
        stdout = res.stdout;
      } else {
        persistCrewArtifactFile(ctx.dataDir, ctx.slug, canonical, content);
      }
    }
    ctx.recordArtifact({
      id: `${ctx.crew.id}/art_${canonical.replace(/[^a-z0-9]+/gi, "_")}`,
      crewId: ctx.crew.id,
      kind: artifactKind,
      path: canonical,
      authoredBy: "crew",
      updatedAt: "just now",
      runsLast7d: ranInSandbox ? 1 : 0,
      tokenCostUsd: 0,
      summary,
      content,
      sessionId: ctx.runId,
    });
    return {
      handled: true,
      effect: "write",
      observation: { path: canonical, ranInSandbox, stdout },
    };
  }

  return { handled: false };
}
