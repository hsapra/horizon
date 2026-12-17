import {
  type Dirent,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import type { KpiReadingRecord, RunStepStatus } from "@horizon/core";

export const DEFAULT_CHECKPOINT_STEPS = 15;
const COMPACT_RECENT_MESSAGES = 14;
export const MAX_MEMORY_CHARS = 32_000;
export const MAX_ENTITY_MEMORY_CHARS = 12_000;
const DEFAULT_CONTEXT_READ_CHARS = 24_000;
const MAX_DISCOVERED_REPO_SKILLS = 20;
const IGNORED_WORKSPACE_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  ".venv",
  "__pycache__",
  ".next",
  "build",
]);

export type KpiReadingEntry = KpiReadingRecord;

export type RunnerStep =
  | {
      readonly type: "tool_call";
      readonly tool: string;
      readonly args: Record<string, unknown>;
      readonly reason: string;
    }
  | {
      readonly type: "final";
      readonly status: RunStepStatus;
      readonly action: string;
      readonly summary: string;
      readonly blocker?: string;
      readonly waitingOn?: string;
      readonly waitingDependency?: string;
      readonly dueAtMs?: number;
      readonly ownerRole?: string;
      readonly workItemId?: string;
      readonly workItemRevision?: number;
      readonly missingEvidence?: readonly string[];
      readonly evidence?: readonly string[];
      readonly overallProgress?: string;
      readonly nextMilestone?: string;
      readonly planUpdate?: string;
      readonly memoryUpdate?: string;
      readonly nextCheckSeconds: number;
      readonly inboxQuestion?: string;
      readonly kpiReadings?: Readonly<Record<string, KpiReadingEntry>>;
      readonly parseFailed?: boolean;
    };

export function trimClean(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) {
    return clean;
  }
  const cut = clean.slice(0, maxChars);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > maxChars * 0.5 ? cut.slice(0, lastSpace) : cut).replace(/[.,;:\-–]+$/, "")}…`;
}

export function listWorkspaceFiles(baseDir: string, rootDir = baseDir, depth = 0): string[] {
  if (!existsSync(baseDir)) {
    return [];
  }
  const out: string[] = [];
  for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || IGNORED_WORKSPACE_DIRS.has(entry.name)) {
      continue;
    }
    const full = join(baseDir, entry.name);
    const rel = relative(rootDir, full).replace(/\\/g, "/");
    if (entry.isDirectory()) {
      if (rel.startsWith("repos/") && depth >= 1) {
        out.push(`${rel}/`);
      } else if (depth < 3) {
        out.push(...listWorkspaceFiles(full, rootDir, depth + 1));
      } else {
        out.push(`${rel}/`);
      }
    } else {
      out.push(rel);
    }
    if (out.length >= 60) {
      break;
    }
  }
  return out.slice(0, 60);
}

export interface RepoSkillDescriptor {
  readonly name: string;
  readonly description: string;
  readonly path: string;
}

/**
 * Preserves a full text file when within `maxChars`; when it exceeds `maxChars`,
 * retains 40% head + 60% tail so the newest bottom entries (e.g. Next Steps / latest findings)
 * are never silently truncated off, with an explicit pointer to `workspace.readFile`.
 */
export function boundHeadTail(text: string, maxChars: number, fileLabel: string): string {
  if (text.length <= maxChars) {
    return text;
  }
  const safeMax = Math.max(200, maxChars);
  const headChars = Math.floor(safeMax * 0.4);
  const tailChars = Math.floor(safeMax * 0.6);
  const omitted = Math.max(0, text.length - headChars - tailChars);
  const marker = `\n\n<!-- [${omitted} middle chars omitted from ${fileLabel}; inspect full file via workspace.readFile({ path: "${fileLabel}" })] -->\n\n`;
  return `${text.slice(0, headChars)}${marker}${text.slice(-tailChars)}`;
}

export function readCrewPlan(crewDir: string, maxChars = DEFAULT_CONTEXT_READ_CHARS): string {
  const file = join(crewDir, "PLAN.md");
  return existsSync(file) ? boundHeadTail(readFileSync(file, "utf8"), maxChars, "PLAN.md") : "";
}

export function readCrewMemory(crewDir: string, maxChars = DEFAULT_CONTEXT_READ_CHARS): string {
  const file = join(crewDir, "MEMORY.md");
  return existsSync(file) ? boundHeadTail(readFileSync(file, "utf8"), maxChars, "MEMORY.md") : "";
}

function parseSkillFrontmatter(
  raw: string,
  fallbackName: string,
): { readonly name: string; readonly description: string } {
  let name = fallbackName;
  let description = "";
  let body = raw;
  const lines = raw.split(/\r?\n/);
  if (lines[0]?.trim() === "---") {
    const closeIdx = lines.findIndex((line, i) => i > 0 && line.trim() === "---");
    if (closeIdx > 0) {
      body = lines.slice(closeIdx + 1).join("\n");
      for (const line of lines.slice(1, closeIdx)) {
        const idx = line.indexOf(":");
        if (idx <= 0) {
          continue;
        }
        const key = line.slice(0, idx).trim().toLowerCase();
        const rawVal = line.slice(idx + 1).trim();
        const value =
          (rawVal.startsWith('"') && rawVal.endsWith('"')) ||
          (rawVal.startsWith("'") && rawVal.endsWith("'"))
            ? rawVal.slice(1, -1).trim()
            : rawVal;
        if (!value) {
          continue;
        }
        if (key === "name") {
          name = value.slice(0, 80);
        } else if (key === "description") {
          description = value.slice(0, 220);
        }
      }
    }
  }
  if (!description) {
    const firstLine = body
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0 && !l.startsWith("#") && !l.startsWith("---"));
    description = firstLine ? trimClean(firstLine, 180) : `Repository skill (${fallbackName})`;
  }
  return { name, description };
}

/**
 * Automatically discovers domain `SKILL.md` guides stored inside cloned repositories
 * under `repos/<repo>/.agents/skills/<skill>`, `.claude/skills/<skill>`, and
 * `.horizon/skills/<skill>` (bounded to 20 skills) so crews inherit repo-local conventions.
 */
export function discoverRepoSkills(crewDir: string): readonly RepoSkillDescriptor[] {
  const reposDir = join(crewDir, "repos");
  if (!existsSync(reposDir)) {
    return [];
  }
  const skillRoots = [".agents/skills", ".claude/skills", ".horizon/skills"] as const;
  const out: RepoSkillDescriptor[] = [];
  const seenPaths = new Set<string>();
  let repoEntries: Dirent[];
  try {
    repoEntries = readdirSync(reposDir, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const repoEntry of repoEntries) {
    if (!repoEntry.isDirectory() || repoEntry.name.startsWith(".")) {
      continue;
    }
    for (const rootRel of skillRoots) {
      const skillsBase = join(reposDir, repoEntry.name, rootRel);
      if (!existsSync(skillsBase)) {
        continue;
      }
      let skillDirs: Dirent[];
      try {
        skillDirs = readdirSync(skillsBase, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const skillDir of skillDirs) {
        if (!skillDir.isDirectory() || skillDir.name.startsWith(".")) {
          continue;
        }
        const skillFile = join(skillsBase, skillDir.name, "SKILL.md");
        if (!existsSync(skillFile)) {
          continue;
        }
        const relPath = relative(crewDir, skillFile).replace(/\\/g, "/");
        if (seenPaths.has(relPath)) {
          continue;
        }
        seenPaths.add(relPath);
        try {
          const raw = readFileSync(skillFile, "utf8").slice(0, 4_000);
          const meta = parseSkillFrontmatter(raw, skillDir.name);
          out.push({
            name: meta.name,
            description: meta.description,
            path: relPath,
          });
        } catch {
          // Ignore unreadable skill file.
        }
        if (out.length >= MAX_DISCOVERED_REPO_SKILLS) {
          return out;
        }
      }
    }
  }
  return out;
}

export function writeCrewMemory(
  crewDir: string,
  content: string,
  mode: "replace" | "append" = "replace",
): number {
  mkdirSync(crewDir, { recursive: true });
  const file = join(crewDir, "MEMORY.md");
  const trimmed = content.trim();
  let nextText = trimmed;
  if (mode === "append" && existsSync(file)) {
    const existing = readFileSync(file, "utf8").trim();
    nextText = existing ? `${existing}\n\n${trimmed}` : trimmed;
  }
  if (nextText.length > MAX_MEMORY_CHARS) {
    const header =
      "<!-- Earlier scratchpad notes trimmed; distill durable guides into Org LLM Wiki via wiki.write -->\n\n";
    nextText = `${header}${nextText.slice(-(MAX_MEMORY_CHARS - header.length))}`;
  }
  writeFileSync(file, nextText, "utf8");
  return nextText.length;
}

export function sanitizeEntityKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._/-]+/g, "-")
    .replace(/\.{2,}/g, "-")
    .replace(/\/+/g, "__")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 96);
}

/**
 * Derives a stable cross-session logical identity and normalized argument payload for an
 * external write call from structured target fields (no per-vendor branching required).
 */
export function deriveExternalWriteIdentity(
  tool: string,
  args: Record<string, unknown>,
): {
  readonly logicalOpKey: string;
  readonly identityArgs: Record<string, unknown>;
} {
  if (typeof args.logicalOpKey === "string" && args.logicalOpKey.trim()) {
    return { logicalOpKey: args.logicalOpKey.trim(), identityArgs: args };
  }
  const hasRepoBranchTarget =
    typeof args.owner === "string" &&
    typeof args.repo === "string" &&
    (typeof args.head === "string" || typeof args.branch === "string");
  if (hasRepoBranchTarget) {
    const head = String(args.head ?? args.branch ?? "");
    const base = String(args.base ?? "main");
    return {
      logicalOpKey: `repo:${args.owner}/${args.repo}:${head}->${base}`,
      identityArgs: {
        owner: args.owner,
        repo: args.repo,
        head,
        base,
      },
    };
  }
  return {
    logicalOpKey: `write:${tool}`,
    identityArgs: args,
  };
}

export function readEntityMemory(crewDir: string, entityKey: string, maxChars = 4_800): string {
  const slug = sanitizeEntityKey(entityKey);
  if (!slug) {
    return "";
  }
  const file = join(crewDir, "entities", `${slug}.md`);
  return existsSync(file)
    ? boundHeadTail(readFileSync(file, "utf8"), maxChars, `entities/${slug}.md`)
    : "";
}

export function listEntityMemorySummaries(
  crewDir: string,
  maxFiles = 6,
  maxCharsPerFile = 500,
): readonly { readonly key: string; readonly excerpt: string }[] {
  const dir = join(crewDir, "entities");
  if (!existsSync(dir)) {
    return [];
  }
  const out: { readonly key: string; readonly excerpt: string }[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) {
      continue;
    }
    const key = entry.name.slice(0, -3).replaceAll("__", "/");
    const content = readFileSync(join(dir, entry.name), "utf8").trim();
    if (!content) {
      continue;
    }
    out.push({ key, excerpt: content.slice(0, maxCharsPerFile) });
    if (out.length >= maxFiles) {
      break;
    }
  }
  return out;
}

export function appendUserNotice(
  messages: { role: string; content: string }[],
  notice: string,
): void {
  const trimmed = notice.trim();
  if (!trimmed) {
    return;
  }
  const last = messages.at(-1);
  if (last && last.role === "user") {
    last.content = `${last.content}\n\n${trimmed}`;
  } else {
    messages.push({ role: "user", content: trimmed });
  }
}

export function appendEntityMemory(
  crewDir: string,
  entityKey: string,
  entry: string,
): string | null {
  const slug = sanitizeEntityKey(entityKey);
  const trimmed = entry.trim();
  if (!slug || !trimmed) {
    return null;
  }
  const dir = join(crewDir, "entities");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${slug}.md`);
  let nextText = existsSync(file)
    ? `${readFileSync(file, "utf8").trim()}\n\n${trimmed}`
    : `# Entity: ${entityKey.trim()}\n\n${trimmed}`;
  if (nextText.length > MAX_ENTITY_MEMORY_CHARS) {
    const header = `# Entity: ${entityKey.trim()}\n<!-- Earlier entity handoffs trimmed -->\n\n`;
    nextText = `${header}${nextText.slice(-(MAX_ENTITY_MEMORY_CHARS - header.length))}`;
  }
  writeFileSync(file, nextText, "utf8");
  return `entities/${slug}.md`;
}

export function extractNextStepFromPlan(planText: string): string | undefined {
  if (!planText.trim()) {
    return undefined;
  }
  for (const raw of planText.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("- [ ] ") || line.startsWith("* [ ] ")) {
      return trimClean(line.slice(6), 110);
    }
  }
  return undefined;
}

export function describeWriteTarget(tool: string, args: Record<string, unknown>): string {
  const repo = typeof args.repo === "string" ? args.repo : "";
  const issue =
    typeof args.issueNumber === "number" || typeof args.issueNumber === "string"
      ? `#${args.issueNumber}`
      : "";
  const channel = typeof args.channel === "string" ? `#${args.channel}` : "";
  if (repo) {
    return issue ? `${repo} ${issue}` : repo;
  }
  return channel || tool;
}

/**
 * Extracts the first balanced JSON object from raw LLM text (fenced or plain),
 * so trailing prose or accidental second tool objects never break parsing.
 */
export function extractFirstJsonObject(raw: string): string | null {
  const fenceStart = raw.indexOf("```");
  let candidate = raw;
  if (fenceStart >= 0) {
    const firstNewline = raw.indexOf("\n", fenceStart + 3);
    const fenceEnd = firstNewline >= 0 ? raw.indexOf("```", firstNewline + 1) : -1;
    if (firstNewline >= 0 && fenceEnd > firstNewline) {
      candidate = raw.slice(firstNewline + 1, fenceEnd);
    }
  }
  const start = candidate.indexOf("{");
  if (start === -1) {
    return null;
  }
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < candidate.length; i += 1) {
    const ch = candidate[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return candidate.slice(start, i + 1);
      }
    }
  }
  return null;
}

/**
 * Keeps long continuous runs fast and within context bounds by compacting middle turns
 * once history exceeds the active window while preserving system prompt, goal/memory
 * context, and the latest full tool exchanges.
 */
export function buildModelMessages(
  messages: readonly { readonly role: string; readonly content: string }[],
): { role: string; content: string }[] {
  if (messages.length <= COMPACT_RECENT_MESSAGES + 2) {
    return messages.map((m) => ({ role: m.role, content: m.content }));
  }
  const head = messages.slice(0, 2);
  const middle = messages.slice(2, messages.length - COMPACT_RECENT_MESSAGES);
  const tail = messages.slice(-COMPACT_RECENT_MESSAGES);
  const digestLines = middle.map(
    (msg) => `- ${msg.role}: ${msg.content.replace(/\s+/g, " ").trim().slice(0, 200)}`,
  );
  return [
    ...head.map((m) => ({ role: m.role, content: m.content })),
    {
      role: "user",
      content: [
        `[Compacted summary of ${middle.length} earlier messages in this run — full workspace files, PLAN.md, MEMORY.md, and Org LLM Wiki remain persistent on disk:]`,
        digestLines.join("\n").slice(0, 3_600),
      ].join("\n"),
    },
    ...tail.map((m) => ({ role: m.role, content: m.content })),
  ];
}

export function parseRunnerStep(raw: string): RunnerStep {
  const jsonText = extractFirstJsonObject(raw);
  if (jsonText) {
    try {
      const parsed = JSON.parse(jsonText) as Record<string, unknown>;
      if (parsed.type === "tool_call" && typeof parsed.tool === "string" && parsed.tool.trim()) {
        const args =
          parsed.args && typeof parsed.args === "object" && !Array.isArray(parsed.args)
            ? (parsed.args as Record<string, unknown>)
            : {};
        return {
          type: "tool_call",
          tool: parsed.tool.trim(),
          args,
          reason:
            typeof parsed.reason === "string" && parsed.reason.trim()
              ? parsed.reason.trim()
              : `Invoke ${parsed.tool.trim()}`,
        };
      }
      if (parsed.type !== "final") {
        return {
          type: "final",
          status: "progressed",
          action: "advance_goal",
          summary: "Completed crew cycle.",
          nextCheckSeconds: 120,
          parseFailed: true,
        };
      }
      const status: RunStepStatus =
        parsed.status === "needs_human_input" ||
        parsed.status === "blocked" ||
        parsed.status === "waiting" ||
        parsed.status === "progressed"
          ? parsed.status
          : "progressed";
      const rawNext =
        typeof parsed.nextCheckSeconds === "number" && Number.isFinite(parsed.nextCheckSeconds)
          ? parsed.nextCheckSeconds
          : status === "needs_human_input" || status === "blocked" || status === "waiting"
            ? 300
            : 90;
      const blocker =
        typeof parsed.blocker === "string" && parsed.blocker.trim()
          ? parsed.blocker.trim().slice(0, 400)
          : typeof parsed.blockedReason === "string" && parsed.blockedReason.trim()
            ? parsed.blockedReason.trim().slice(0, 400)
            : undefined;
      const waitingOn =
        typeof parsed.waitingOn === "string" && parsed.waitingOn.trim()
          ? parsed.waitingOn.trim().slice(0, 300)
          : undefined;
      const waitingDependency =
        typeof parsed.waitingDependency === "string" && parsed.waitingDependency.trim()
          ? parsed.waitingDependency.trim().slice(0, 300)
          : typeof parsed.dependency === "string" && parsed.dependency.trim()
            ? parsed.dependency.trim().slice(0, 300)
            : waitingOn;
      const dueAtMs =
        typeof parsed.dueAtMs === "number" && Number.isFinite(parsed.dueAtMs) && parsed.dueAtMs > 0
          ? Math.round(parsed.dueAtMs)
          : undefined;
      const ownerRole =
        typeof parsed.ownerRole === "string" && parsed.ownerRole.trim()
          ? parsed.ownerRole.trim().slice(0, 80)
          : undefined;
      const workItemId =
        typeof parsed.workItemId === "string" && parsed.workItemId.trim()
          ? parsed.workItemId.trim().slice(0, 120)
          : undefined;
      const workItemRevision =
        typeof parsed.workItemRevision === "number" &&
        Number.isFinite(parsed.workItemRevision) &&
        parsed.workItemRevision >= 1
          ? Math.round(parsed.workItemRevision)
          : typeof parsed.revision === "number" &&
              Number.isFinite(parsed.revision) &&
              parsed.revision >= 1
            ? Math.round(parsed.revision)
            : undefined;
      const parseStrList = (rawList: unknown): readonly string[] | undefined => {
        if (typeof rawList === "string" && rawList.trim()) {
          return [rawList.trim().slice(0, 400)];
        }
        if (Array.isArray(rawList)) {
          const items = rawList
            .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
            .map((x) => x.trim().slice(0, 400))
            .slice(0, 20);
          return items.length > 0 ? items : undefined;
        }
        return undefined;
      };
      const missingEvidence = parseStrList(parsed.missingEvidence);
      const evidence = parseStrList(parsed.evidence);
      const inboxQuestion =
        typeof parsed.inboxQuestion === "string" && parsed.inboxQuestion.trim()
          ? parsed.inboxQuestion.trim()
          : undefined;
      const parseReadingObject = (rec: Record<string, unknown>): KpiReadingEntry | null => {
        const value =
          typeof rec.value === "number" && Number.isFinite(rec.value) ? rec.value : Number.NaN;
        const ev = typeof rec.evidence === "string" ? rec.evidence.trim() : "";
        if (!Number.isFinite(value) || !ev) {
          return null;
        }
        const display =
          typeof rec.display === "string" && rec.display.trim() ? rec.display.trim() : undefined;
        const unit = typeof rec.unit === "string" && rec.unit.trim() ? rec.unit.trim() : undefined;
        const measuredAtMs =
          typeof rec.measuredAtMs === "number" && Number.isFinite(rec.measuredAtMs)
            ? Math.round(rec.measuredAtMs)
            : undefined;
        const sampleSize =
          typeof rec.sampleSize === "number" &&
          Number.isFinite(rec.sampleSize) &&
          rec.sampleSize >= 0
            ? Math.round(rec.sampleSize)
            : undefined;
        const populationSize =
          typeof rec.populationSize === "number" &&
          Number.isFinite(rec.populationSize) &&
          rec.populationSize >= 0
            ? Math.round(rec.populationSize)
            : undefined;
        const coverage =
          typeof rec.coverage === "number" && Number.isFinite(rec.coverage)
            ? rec.coverage
            : undefined;
        const source =
          typeof rec.source === "string" && rec.source.trim() ? rec.source.trim() : undefined;
        const sourceRevision =
          typeof rec.sourceRevision === "string" && rec.sourceRevision.trim()
            ? rec.sourceRevision.trim()
            : undefined;
        let guardrailReadings: Record<string, number> | undefined;
        if (
          rec.guardrailReadings &&
          typeof rec.guardrailReadings === "object" &&
          !Array.isArray(rec.guardrailReadings)
        ) {
          const gr: Record<string, number> = {};
          for (const [gk, gv] of Object.entries(rec.guardrailReadings as Record<string, unknown>)) {
            if (typeof gv === "number" && Number.isFinite(gv)) {
              gr[gk] = gv;
            }
          }
          if (Object.keys(gr).length > 0) {
            guardrailReadings = gr;
          }
        }
        return {
          value,
          evidence: ev.slice(0, 260),
          ...(display ? { display: display.slice(0, 40) } : {}),
          ...(unit ? { unit: unit.slice(0, 32) } : {}),
          ...(measuredAtMs !== undefined ? { measuredAtMs } : {}),
          ...(sampleSize !== undefined ? { sampleSize } : {}),
          ...(populationSize !== undefined ? { populationSize } : {}),
          ...(coverage !== undefined ? { coverage } : {}),
          ...(source ? { source: source.slice(0, 120) } : {}),
          ...(sourceRevision ? { sourceRevision: sourceRevision.slice(0, 120) } : {}),
          ...(guardrailReadings ? { guardrailReadings } : {}),
        };
      };
      const kpiReadings: Record<string, KpiReadingEntry> = {};
      if (Array.isArray(parsed.kpiReadings)) {
        for (const item of parsed.kpiReadings) {
          if (!item || typeof item !== "object" || Array.isArray(item)) {
            continue;
          }
          const rec = item as Record<string, unknown>;
          const key =
            typeof rec.metricId === "string" && rec.metricId.trim()
              ? rec.metricId.trim()
              : typeof rec.id === "string" && rec.id.trim()
                ? rec.id.trim()
                : typeof rec.label === "string"
                  ? rec.label.trim()
                  : "";
          const entry = parseReadingObject(rec);
          if (key && entry) {
            kpiReadings[key] = entry;
          }
        }
      } else if (
        parsed.kpiReadings &&
        typeof parsed.kpiReadings === "object" &&
        !Array.isArray(parsed.kpiReadings)
      ) {
        for (const [rawKey, rawVal] of Object.entries(
          parsed.kpiReadings as Record<string, unknown>,
        )) {
          const key = rawKey.trim();
          if (!key || !rawVal || typeof rawVal !== "object" || Array.isArray(rawVal)) {
            continue;
          }
          const entry = parseReadingObject(rawVal as Record<string, unknown>);
          if (entry) {
            kpiReadings[key] = entry;
          }
        }
      }
      const overallProgress =
        typeof parsed.overallProgress === "string" && parsed.overallProgress.trim()
          ? trimClean(parsed.overallProgress, 240)
          : undefined;
      const nextMilestone =
        typeof parsed.nextMilestone === "string" && parsed.nextMilestone.trim()
          ? trimClean(parsed.nextMilestone, 110)
          : undefined;
      const planUpdate =
        typeof parsed.planUpdate === "string" && parsed.planUpdate.trim()
          ? parsed.planUpdate.trim()
          : undefined;
      const memoryUpdate =
        typeof parsed.memoryUpdate === "string" && parsed.memoryUpdate.trim()
          ? parsed.memoryUpdate.trim()
          : undefined;
      return {
        type: "final",
        status,
        action:
          typeof parsed.action === "string" && parsed.action.trim()
            ? parsed.action.trim()
            : "advance_goal",
        summary:
          typeof parsed.summary === "string" && parsed.summary.trim()
            ? parsed.summary.trim()
            : "Completed crew cycle.",
        ...(blocker ? { blocker } : {}),
        ...(waitingOn ? { waitingOn } : {}),
        ...(waitingDependency ? { waitingDependency } : {}),
        ...(dueAtMs !== undefined ? { dueAtMs } : {}),
        ...(ownerRole ? { ownerRole } : {}),
        ...(workItemId ? { workItemId } : {}),
        ...(workItemRevision !== undefined ? { workItemRevision } : {}),
        ...(missingEvidence ? { missingEvidence } : {}),
        ...(evidence ? { evidence } : {}),
        ...(overallProgress ? { overallProgress } : {}),
        ...(nextMilestone ? { nextMilestone } : {}),
        ...(planUpdate ? { planUpdate } : {}),
        ...(memoryUpdate ? { memoryUpdate } : {}),
        nextCheckSeconds: Math.max(5, Math.min(86_400, Math.round(rawNext))),
        ...(inboxQuestion ? { inboxQuestion } : {}),
        ...(Object.keys(kpiReadings).length > 0 ? { kpiReadings } : {}),
      };
    } catch {
      // fall through
    }
  }
  return {
    type: "final",
    status: "progressed",
    action: "advance_goal",
    summary: raw.trim().slice(0, 160) || "Completed crew cycle.",
    nextCheckSeconds: 120,
    parseFailed: true,
  };
}
