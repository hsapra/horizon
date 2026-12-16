import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type BacklogStatus =
  | "discovered"
  | "investigating"
  | "already_covered"
  | "blocked"
  | "implementing"
  | "shipped"
  | "rejected";

export const VALID_BACKLOG_STATUSES: ReadonlySet<BacklogStatus> = new Set([
  "discovered",
  "investigating",
  "already_covered",
  "blocked",
  "implementing",
  "shipped",
  "rejected",
]);

const CLOSED_STATUSES: ReadonlySet<BacklogStatus> = new Set([
  "already_covered",
  "rejected",
  "shipped",
]);

const ACTIVE_REOPEN_STATUSES: ReadonlySet<BacklogStatus> = new Set([
  "discovered",
  "investigating",
  "implementing",
]);

export interface BacklogItem {
  readonly id: string;
  readonly title: string;
  readonly status: BacklogStatus;
  readonly hypothesis?: string;
  readonly observedBehavior?: string;
  readonly existingPriorArt?: string;
  readonly evidence: readonly string[];
  readonly unresolvedQuestions: readonly string[];
  readonly decision?: string;
  readonly decisionReason?: string;
  readonly reopenRequires?: string;
  readonly estimatedImpact?: string;
  readonly measuredOutcome?: string;
  readonly prUrl?: string;
  readonly humanFeedback?: readonly string[];
  readonly updatedAt: string;
  readonly revision: number;
}

export interface UpsertBacklogItemInput {
  readonly id?: string;
  readonly title: string;
  readonly status: BacklogStatus;
  readonly hypothesis?: string;
  readonly observedBehavior?: string;
  readonly existingPriorArt?: string;
  readonly evidence?: readonly string[];
  readonly unresolvedQuestions?: readonly string[];
  readonly decision?: string;
  readonly decisionReason?: string;
  readonly reopenRequires?: string;
  readonly estimatedImpact?: string;
  readonly measuredOutcome?: string;
  readonly prUrl?: string;
  readonly humanFeedback?: readonly string[];
  readonly newEvidence?: string | readonly string[];
  readonly newHypothesis?: string;
}

export type UpsertBacklogOutcome =
  | {
      readonly ok: true;
      readonly created: boolean;
      readonly item: BacklogItem;
      readonly totalItems: number;
    }
  | {
      readonly ok: false;
      readonly error: "invalid_input" | "reopen_requires_new_evidence";
      readonly message: string;
      readonly existingItem?: BacklogItem;
    };

export interface RecordBacklogOutcomeInput {
  readonly id: string;
  readonly status?: BacklogStatus;
  readonly prUrl?: string;
  readonly measuredOutcome?: string;
  readonly humanFeedback?: string | readonly string[];
}

export type OutcomeSignalKind =
  | "inbox_approved"
  | "inbox_edited"
  | "inbox_rejected"
  | "steering_correction"
  | "pr_merged"
  | "pr_review_feedback"
  | "measured_outcome";

export interface OutcomeLogEntry {
  readonly id: string;
  readonly atMs: number;
  readonly timestamp: string;
  readonly kind: OutcomeSignalKind;
  readonly summary: string;
  readonly actor?: string;
  readonly refId?: string;
  readonly entityKey?: string;
  readonly backlogItemId?: string;
  readonly prUrl?: string;
}

function normalizeKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function makeItemId(title: string, existingIds: ReadonlySet<string>): string {
  const base =
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "item";
  let candidate = `bg_${base}`;
  let idx = 2;
  while (existingIds.has(candidate)) {
    candidate = `bg_${base}_${idx}`;
    idx += 1;
  }
  return candidate;
}

function mergeStringList(
  existing: readonly string[] | undefined,
  incoming: readonly string[] | undefined,
  maxItems = 20,
): readonly string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of [...(existing ?? []), ...(incoming ?? [])]) {
    const clean = raw.trim();
    if (!clean) {
      continue;
    }
    const key = clean.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push(clean.slice(0, 400));
    if (out.length >= maxItems) {
      break;
    }
  }
  return out;
}

function toStringList(value: string | readonly string[] | undefined): readonly string[] {
  if (!value) {
    return [];
  }
  if (typeof value === "string") {
    const clean = value.trim();
    return clean ? [clean] : [];
  }
  return value.map((v) => v.trim()).filter(Boolean);
}

export function isValidBacklogStatus(raw: unknown): raw is BacklogStatus {
  return typeof raw === "string" && VALID_BACKLOG_STATUSES.has(raw as BacklogStatus);
}

export function readBacklog(crewDir: string): readonly BacklogItem[] {
  const file = join(crewDir, "BACKLOG.json");
  if (!existsSync(file)) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { items?: unknown }).items)
        ? (parsed as { items: unknown[] }).items
        : [];
    const items: BacklogItem[] = [];
    for (const raw of list) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        continue;
      }
      const r = raw as Record<string, unknown>;
      const id = typeof r.id === "string" && r.id.trim() ? r.id.trim() : "";
      const title = typeof r.title === "string" && r.title.trim() ? r.title.trim() : "";
      const status = isValidBacklogStatus(r.status) ? r.status : "discovered";
      if (!id || !title) {
        continue;
      }
      items.push({
        id,
        title,
        status,
        ...(typeof r.hypothesis === "string" && r.hypothesis.trim()
          ? { hypothesis: r.hypothesis.trim() }
          : {}),
        ...(typeof r.observedBehavior === "string" && r.observedBehavior.trim()
          ? { observedBehavior: r.observedBehavior.trim() }
          : {}),
        ...(typeof r.existingPriorArt === "string" && r.existingPriorArt.trim()
          ? { existingPriorArt: r.existingPriorArt.trim() }
          : {}),
        evidence: Array.isArray(r.evidence)
          ? r.evidence.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
          : [],
        unresolvedQuestions: Array.isArray(r.unresolvedQuestions)
          ? r.unresolvedQuestions.filter(
              (x): x is string => typeof x === "string" && x.trim().length > 0,
            )
          : [],
        ...(typeof r.decision === "string" && r.decision.trim()
          ? { decision: r.decision.trim() }
          : {}),
        ...(typeof r.decisionReason === "string" && r.decisionReason.trim()
          ? { decisionReason: r.decisionReason.trim() }
          : {}),
        ...(typeof r.reopenRequires === "string" && r.reopenRequires.trim()
          ? { reopenRequires: r.reopenRequires.trim() }
          : {}),
        ...(typeof r.estimatedImpact === "string" && r.estimatedImpact.trim()
          ? { estimatedImpact: r.estimatedImpact.trim() }
          : {}),
        ...(typeof r.measuredOutcome === "string" && r.measuredOutcome.trim()
          ? { measuredOutcome: r.measuredOutcome.trim() }
          : {}),
        ...(typeof r.prUrl === "string" && r.prUrl.trim() ? { prUrl: r.prUrl.trim() } : {}),
        ...(Array.isArray(r.humanFeedback) && r.humanFeedback.length > 0
          ? {
              humanFeedback: r.humanFeedback.filter(
                (x): x is string => typeof x === "string" && x.trim().length > 0,
              ),
            }
          : {}),
        updatedAt:
          typeof r.updatedAt === "string" && r.updatedAt.trim()
            ? r.updatedAt.trim()
            : new Date(0).toISOString(),
        revision: typeof r.revision === "number" && Number.isFinite(r.revision) ? r.revision : 1,
      });
    }
    return items;
  } catch {
    return [];
  }
}

export function renderBacklogMarkdown(items: readonly BacklogItem[]): string {
  if (items.length === 0) {
    return "# Structured Work Backlog\n\nNo backlog items recorded yet.\n";
  }
  const active = items.filter((i) => !CLOSED_STATUSES.has(i.status));
  const closed = items.filter((i) => CLOSED_STATUSES.has(i.status));
  const formatItem = (item: BacklogItem): string => {
    const lines = [`### [${item.status}] ${item.title} (\`${item.id}\`, rev ${item.revision})`];
    if (item.hypothesis) {
      lines.push(`- **Hypothesis:** ${item.hypothesis}`);
    }
    if (item.observedBehavior) {
      lines.push(`- **Observed behavior:** ${item.observedBehavior}`);
    }
    if (item.existingPriorArt) {
      lines.push(`- **Existing prior art:** ${item.existingPriorArt}`);
    }
    if (item.estimatedImpact) {
      lines.push(`- **Estimated impact:** ${item.estimatedImpact}`);
    }
    if (item.decision || item.decisionReason) {
      lines.push(
        `- **Decision:** ${[item.decision, item.decisionReason].filter(Boolean).join(" — ")}`,
      );
    }
    if (item.reopenRequires) {
      lines.push(`- **Reopen requires:** ${item.reopenRequires}`);
    }
    if (item.prUrl) {
      lines.push(`- **PR / Deliverable:** ${item.prUrl}`);
    }
    if (item.measuredOutcome) {
      lines.push(`- **Measured outcome:** ${item.measuredOutcome}`);
    }
    if (item.evidence.length > 0) {
      lines.push(`- **Evidence:** ${item.evidence.join(" | ")}`);
    }
    if (item.unresolvedQuestions.length > 0) {
      lines.push(`- **Unresolved questions:** ${item.unresolvedQuestions.join(" | ")}`);
    }
    if (item.humanFeedback && item.humanFeedback.length > 0) {
      lines.push(`- **Human feedback:** ${item.humanFeedback.join(" | ")}`);
    }
    lines.push(`- **Updated:** ${item.updatedAt}`);
    return lines.join("\n");
  };

  return [
    "# Structured Work Backlog",
    "",
    `Total items: ${items.length} (${active.length} active, ${closed.length} closed/settled)`,
    "",
    ...(active.length > 0 ? ["## Active Work", "", ...active.map(formatItem), ""] : []),
    ...(closed.length > 0
      ? [
          "## Settled / Closed (Do NOT reopen without genuinely new evidence or hypothesis)",
          "",
          ...closed.map(formatItem),
          "",
        ]
      : []),
  ].join("\n");
}

export function writeBacklog(crewDir: string, items: readonly BacklogItem[]): void {
  mkdirSync(crewDir, { recursive: true });
  writeFileSync(join(crewDir, "BACKLOG.json"), JSON.stringify({ items }, null, 2), "utf8");
  writeFileSync(join(crewDir, "BACKLOG.md"), renderBacklogMarkdown(items), "utf8");
}

export function upsertBacklogItem(
  crewDir: string,
  input: UpsertBacklogItemInput,
  nowMs = Date.now(),
): UpsertBacklogOutcome {
  const title = input.title.trim();
  if (!title) {
    return {
      ok: false,
      error: "invalid_input",
      message: "backlog.upsert requires a non-empty title",
    };
  }
  if (!isValidBacklogStatus(input.status)) {
    return {
      ok: false,
      error: "invalid_input",
      message: `Invalid backlog status "${String(input.status)}"`,
    };
  }

  const existingItems = [...readBacklog(crewDir)];
  const existingIds = new Set(existingItems.map((i) => i.id));
  const targetNormTitle = normalizeKey(title);
  const matchIdx = existingItems.findIndex(
    (item) =>
      (input.id && item.id === input.id.trim()) || normalizeKey(item.title) === targetNormTitle,
  );
  const existing = matchIdx >= 0 ? existingItems[matchIdx] : undefined;

  // Enforced Anti-Reopen Gate: closed items cannot return to active work without genuinely
  // new evidence or a substantively different hypothesis.
  if (
    existing &&
    CLOSED_STATUSES.has(existing.status) &&
    ACTIVE_REOPEN_STATUSES.has(input.status)
  ) {
    const newEvidenceList = toStringList(input.newEvidence);
    const existingEvidenceNorm = new Set(existing.evidence.map(normalizeKey));
    const hasFreshEvidence = newEvidenceList.some(
      (ev) => ev.length > 0 && !existingEvidenceNorm.has(normalizeKey(ev)),
    );
    const candidateHyp = (input.newHypothesis ?? "").trim();
    const existingHypNorm = normalizeKey(existing.hypothesis ?? "");
    const hasDifferentHypothesis =
      candidateHyp.length > 0 && normalizeKey(candidateHyp) !== existingHypNorm;

    if (!hasFreshEvidence && !hasDifferentHypothesis) {
      const requirementNote = existing.reopenRequires
        ? ` Reopen condition: ${existing.reopenRequires}.`
        : "";
      return {
        ok: false,
        error: "reopen_requires_new_evidence",
        message: `Cannot reopen "${existing.title}" (${existing.id}) from "${existing.status}" to "${input.status}" without non-empty newEvidence or a substantively different newHypothesis.${requirementNote}`,
        existingItem: existing,
      };
    }
  }

  const stamp = new Date(nowMs).toISOString();
  const newEvList = toStringList(input.newEvidence);
  const mergedEvidence = mergeStringList(existing?.evidence, [
    ...(input.evidence ?? []),
    ...newEvList,
  ]);
  const mergedQuestions =
    input.unresolvedQuestions !== undefined
      ? mergeStringList([], input.unresolvedQuestions)
      : (existing?.unresolvedQuestions ?? []);
  const mergedFeedback = mergeStringList(existing?.humanFeedback, input.humanFeedback);
  const nextHypothesis =
    input.newHypothesis?.trim() || input.hypothesis?.trim() || existing?.hypothesis;
  const nextObserved = input.observedBehavior?.trim() || existing?.observedBehavior;
  const nextPriorArt = input.existingPriorArt?.trim() || existing?.existingPriorArt;
  const nextDecision = input.decision?.trim() || existing?.decision;
  const nextDecisionReason = input.decisionReason?.trim() || existing?.decisionReason;
  const nextReopenRequires = input.reopenRequires?.trim() || existing?.reopenRequires;
  const nextImpact = input.estimatedImpact?.trim() || existing?.estimatedImpact;
  const nextMeasured = input.measuredOutcome?.trim() || existing?.measuredOutcome;
  const nextPrUrl = input.prUrl?.trim() || existing?.prUrl;

  const nextItem: BacklogItem = {
    id: existing?.id ?? (input.id?.trim() || makeItemId(title, existingIds)),
    title: existing ? title || existing.title : title,
    status: input.status,
    ...(nextHypothesis ? { hypothesis: nextHypothesis.slice(0, 600) } : {}),
    ...(nextObserved ? { observedBehavior: nextObserved.slice(0, 600) } : {}),
    ...(nextPriorArt ? { existingPriorArt: nextPriorArt.slice(0, 800) } : {}),
    evidence: mergedEvidence,
    unresolvedQuestions: mergedQuestions,
    ...(nextDecision ? { decision: nextDecision.slice(0, 300) } : {}),
    ...(nextDecisionReason ? { decisionReason: nextDecisionReason.slice(0, 600) } : {}),
    ...(nextReopenRequires ? { reopenRequires: nextReopenRequires.slice(0, 400) } : {}),
    ...(nextImpact ? { estimatedImpact: nextImpact.slice(0, 300) } : {}),
    ...(nextMeasured ? { measuredOutcome: nextMeasured.slice(0, 500) } : {}),
    ...(nextPrUrl ? { prUrl: nextPrUrl.slice(0, 300) } : {}),
    ...(mergedFeedback.length > 0 ? { humanFeedback: mergedFeedback } : {}),
    updatedAt: stamp,
    revision: (existing?.revision ?? 0) + 1,
  };

  if (matchIdx >= 0) {
    existingItems[matchIdx] = nextItem;
  } else {
    existingItems.unshift(nextItem);
  }
  const bounded = existingItems.slice(0, 120);
  writeBacklog(crewDir, bounded);
  return {
    ok: true,
    created: !existing,
    item: nextItem,
    totalItems: bounded.length,
  };
}

export function recordBacklogOutcome(
  crewDir: string,
  input: RecordBacklogOutcomeInput,
  nowMs = Date.now(),
):
  | { readonly ok: true; readonly item: BacklogItem }
  | { readonly ok: false; readonly error: string } {
  const key = input.id.trim();
  if (!key) {
    return { ok: false, error: "backlog.recordOutcome requires an id" };
  }
  const items = [...readBacklog(crewDir)];
  const normKey = normalizeKey(key);
  const idx = items.findIndex((i) => i.id === key || normalizeKey(i.title) === normKey);
  const existing = idx >= 0 ? items[idx] : undefined;
  if (!existing) {
    return { ok: false, error: `Backlog item not found: ${key}` };
  }
  const nextStatus =
    input.status && isValidBacklogStatus(input.status) ? input.status : existing.status;
  const feedbackIncoming = toStringList(input.humanFeedback);
  const mergedFeedback = mergeStringList(existing.humanFeedback, feedbackIncoming);
  const nextPrUrl = input.prUrl?.trim() || existing.prUrl;
  const nextMeasured = input.measuredOutcome?.trim() || existing.measuredOutcome;
  const updated: BacklogItem = {
    ...existing,
    status: nextStatus,
    ...(nextPrUrl ? { prUrl: nextPrUrl.slice(0, 300) } : {}),
    ...(nextMeasured ? { measuredOutcome: nextMeasured.slice(0, 500) } : {}),
    ...(mergedFeedback.length > 0 ? { humanFeedback: mergedFeedback } : {}),
    updatedAt: new Date(nowMs).toISOString(),
    revision: existing.revision + 1,
  };
  items[idx] = updated;
  writeBacklog(crewDir, items);
  return { ok: true, item: updated };
}

/**
 * Matches a human feedback note (e.g. from Inbox resolution or PR review) against an existing
 * backlog item by ID, PR URL, or significant title keyword overlap and appends it cleanly.
 */
export function attachFeedbackToMatchingBacklogItem(
  crewDir: string,
  matchHint: string,
  feedback: string,
  nowMs = Date.now(),
  extra?: { readonly status?: BacklogStatus; readonly prUrl?: string },
): boolean {
  const items = [...readBacklog(crewDir)];
  if (items.length === 0) {
    return false;
  }
  const hintLower = matchHint.toLowerCase();
  const hintWords = normalizeKey(matchHint)
    .split(" ")
    .filter((w) => w.length >= 4);

  let bestIdx = -1;
  let bestScore = 0;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (!item) {
      continue;
    }
    if (hintLower.includes(item.id.toLowerCase())) {
      bestIdx = i;
      bestScore = 100;
      break;
    }
    if (item.prUrl && hintLower.includes(item.prUrl.toLowerCase())) {
      bestIdx = i;
      bestScore = 90;
      break;
    }
    const titleWords = normalizeKey(item.title)
      .split(" ")
      .filter((w) => w.length >= 4);
    const overlap = titleWords.filter((w) => hintWords.includes(w)).length;
    if (overlap >= 2 && overlap > bestScore) {
      bestScore = overlap;
      bestIdx = i;
    }
  }
  if (bestIdx < 0) {
    return false;
  }
  const target = items[bestIdx];
  if (!target) {
    return false;
  }
  const res = recordBacklogOutcome(
    crewDir,
    {
      id: target.id,
      ...(extra?.status ? { status: extra.status } : {}),
      ...(extra?.prUrl ? { prUrl: extra.prUrl } : {}),
      humanFeedback: feedback,
    },
    nowMs,
  );
  return res.ok;
}

export function formatBacklogDigest(items: readonly BacklogItem[], maxChars = 4_000): string {
  if (items.length === 0) {
    return "No structured backlog items yet (record discoveries, prior-art audits, and decisions with backlog.upsert).";
  }
  const active = items.filter((i) => !CLOSED_STATUSES.has(i.status));
  const closed = items.filter((i) => CLOSED_STATUSES.has(i.status));
  const lines: string[] = [];
  if (active.length > 0) {
    lines.push("Active items:");
    for (const item of active.slice(0, 14)) {
      const priorArt = item.existingPriorArt
        ? ` | priorArt: ${item.existingPriorArt.slice(0, 120)}`
        : "";
      const impact = item.estimatedImpact ? ` | impact: ${item.estimatedImpact.slice(0, 80)}` : "";
      lines.push(`- [${item.status}] ${item.id}: ${item.title}${priorArt}${impact}`);
    }
  }
  if (closed.length > 0) {
    lines.push(
      "Closed / settled items (anti-reopen gate active — do NOT reinvestigate without genuinely new evidence):",
    );
    for (const item of closed.slice(0, 14)) {
      const why = item.decisionReason ?? item.existingPriorArt ?? item.measuredOutcome ?? "";
      const reopen = item.reopenRequires
        ? ` | reopenRequires: ${item.reopenRequires.slice(0, 90)}`
        : "";
      lines.push(
        `- [${item.status}] ${item.id}: ${item.title}${why ? ` — ${why.slice(0, 140)}` : ""}${reopen}`,
      );
    }
  }
  const joined = lines.join("\n");
  return joined.length <= maxChars
    ? joined
    : `${joined.slice(0, maxChars - 24)}\n... (use backlog.list)`;
}

export function recordOutcomeEntry(
  crewDir: string,
  entry: Omit<OutcomeLogEntry, "id" | "timestamp"> & {
    readonly id?: string;
    readonly timestamp?: string;
  },
): OutcomeLogEntry {
  mkdirSync(crewDir, { recursive: true });
  const full: OutcomeLogEntry = {
    id: entry.id ?? `out_${entry.atMs}_${Math.random().toString(36).slice(2, 7)}`,
    atMs: entry.atMs,
    timestamp: entry.timestamp ?? new Date(entry.atMs).toISOString(),
    kind: entry.kind,
    summary: entry.summary.trim().slice(0, 500),
    ...(entry.actor ? { actor: entry.actor.trim().slice(0, 80) } : {}),
    ...(entry.refId ? { refId: entry.refId.trim().slice(0, 120) } : {}),
    ...(entry.entityKey ? { entityKey: entry.entityKey.trim().slice(0, 120) } : {}),
    ...(entry.backlogItemId ? { backlogItemId: entry.backlogItemId.trim().slice(0, 80) } : {}),
    ...(entry.prUrl ? { prUrl: entry.prUrl.trim().slice(0, 300) } : {}),
  };
  appendFileSync(join(crewDir, "OUTCOMES.jsonl"), `${JSON.stringify(full)}\n`, "utf8");
  return full;
}

export function readOutcomeLog(crewDir: string, limit = 50): readonly OutcomeLogEntry[] {
  const file = join(crewDir, "OUTCOMES.jsonl");
  if (!existsSync(file)) {
    return [];
  }
  const raw = readFileSync(file, "utf8");
  const parsed: OutcomeLogEntry[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) {
      continue;
    }
    try {
      const obj = JSON.parse(line) as OutcomeLogEntry;
      if (obj && typeof obj.kind === "string" && typeof obj.summary === "string") {
        parsed.push(obj);
      }
    } catch {
      // Skip malformed line.
    }
  }
  return parsed.slice(-Math.max(1, limit));
}
