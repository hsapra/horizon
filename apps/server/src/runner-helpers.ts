import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

export const DEFAULT_CHECKPOINT_STEPS = 15;
const COMPACT_RECENT_MESSAGES = 14;
const MAX_MEMORY_CHARS = 12_000;
const MAX_ENTITY_MEMORY_CHARS = 6_000;
const IGNORED_WORKSPACE_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  ".venv",
  "__pycache__",
  ".next",
  "build",
]);

export type KpiReadingEntry = {
  readonly value: number;
  readonly display?: string;
  readonly evidence: string;
};

export type RunnerStep =
  | {
      readonly type: "tool_call";
      readonly tool: string;
      readonly args: Record<string, unknown>;
      readonly reason: string;
    }
  | {
      readonly type: "final";
      readonly status: "progressed" | "needs_human_input";
      readonly action: string;
      readonly summary: string;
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

export function readCrewPlan(crewDir: string): string {
  const file = join(crewDir, "PLAN.md");
  return existsSync(file) ? readFileSync(file, "utf8").slice(0, 4_000) : "";
}

export function readCrewMemory(crewDir: string): string {
  const file = join(crewDir, "MEMORY.md");
  return existsSync(file) ? readFileSync(file, "utf8").slice(0, 4_000) : "";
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

export function readEntityMemory(crewDir: string, entityKey: string): string {
  const slug = sanitizeEntityKey(entityKey);
  if (!slug) {
    return "";
  }
  const file = join(crewDir, "entities", `${slug}.md`);
  return existsSync(file) ? readFileSync(file, "utf8").slice(0, 2_400) : "";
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
      const status = parsed.status === "needs_human_input" ? "needs_human_input" : "progressed";
      const rawNext =
        typeof parsed.nextCheckSeconds === "number" && Number.isFinite(parsed.nextCheckSeconds)
          ? parsed.nextCheckSeconds
          : status === "needs_human_input"
            ? 300
            : 90;
      const inboxQuestion =
        typeof parsed.inboxQuestion === "string" && parsed.inboxQuestion.trim()
          ? parsed.inboxQuestion.trim()
          : undefined;
      const kpiReadings: Record<string, KpiReadingEntry> = {};
      if (Array.isArray(parsed.kpiReadings)) {
        for (const item of parsed.kpiReadings) {
          if (!item || typeof item !== "object" || Array.isArray(item)) {
            continue;
          }
          const rec = item as Record<string, unknown>;
          const label = typeof rec.label === "string" ? rec.label.trim() : "";
          const value =
            typeof rec.value === "number" && Number.isFinite(rec.value) ? rec.value : Number.NaN;
          const evidence = typeof rec.evidence === "string" ? rec.evidence.trim() : "";
          const display =
            typeof rec.display === "string" && rec.display.trim() ? rec.display.trim() : undefined;
          if (label && Number.isFinite(value) && evidence) {
            kpiReadings[label] = {
              value,
              evidence: evidence.slice(0, 260),
              ...(display ? { display: display.slice(0, 40) } : {}),
            };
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
        ...(overallProgress ? { overallProgress } : {}),
        ...(nextMilestone ? { nextMilestone } : {}),
        ...(planUpdate ? { planUpdate } : {}),
        ...(memoryUpdate ? { memoryUpdate } : {}),
        nextCheckSeconds: Math.max(5, Math.min(600, Math.round(rawNext))),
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
